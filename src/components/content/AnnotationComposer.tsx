// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { Paperclip, X } from 'lucide-react'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import { CHAT_USER_TURN_ATTACHMENT_MAX_COUNT } from '@shared/chat/chatUserTurnAttachmentLimits'
import { RUNTIME_PROMPT_IMAGE_MAX_BYTES, RUNTIME_PROMPT_IMAGE_MAX_COUNT, RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES, RUNTIME_PROMPT_IMAGE_MEDIA_TYPES } from '@shared/runtime/context/runtimePromptImage'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './Annotation.css'

export interface AnnotationAttachmentPreview { id: string; name: string; type: 'image' | 'file'; byteLength: number; preview?: string }
export interface AnnotationComposerInput { note: string; attachments: ChatUserTurnDraftAttachment[]; files?: File[]; signal?: AbortSignal; removeAttachmentIds: string[] }

/** Shared unsent comment draft. Reading a dropped file never submits or persists it. */
export function AnnotationComposer({ quote = '', initialNote = '', existingAttachments = [], saving = false, error = null, saveLabel, allowEmpty = false, localAttachments = false, onSave, onCancel }: {
  quote?: string
  initialNote?: string
  existingAttachments?: readonly AnnotationAttachmentPreview[]
  saving?: boolean
  error?: string | null
  saveLabel?: string
  allowEmpty?: boolean
  localAttachments?: boolean
  onSave: (input: AnnotationComposerInput) => void | Promise<void>
  onCancel: () => void
}) {
  const uiText = usePrototypeText()
  const resolvedSaveLabel = saveLabel ?? uiText('保存批注')
  const [note, setNote] = useState(initialNote)
  const [attachments, setAttachments] = useState<Array<{ id: string; value: ChatUserTurnDraftAttachment; byteLength: number; preview?: string }>>([])
  const [originals, setOriginals] = useState<{ id: string; file: File; preview?: string }[]>([])
  const [removed, setRemoved] = useState<string[]>([])
  const [reading, setReading] = useState(0)
  const [readError, setReadError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const pending = useRef(new Map<FileReader, { byteLength: number; image: boolean }>())
  const activeCaptures = useRef(0)
  const saveController = useRef<AbortController | undefined>(undefined)
  const originalPreviews = useRef(new Map<string, string>())
  const mounted = useRef(true)
  const currentAttachments = useRef(attachments)
  currentAttachments.current = attachments
  useEffect(() => {
    mounted.current = true
    textarea.current?.focus()
    const previews = originalPreviews.current
    return () => {
      mounted.current = false
      saveController.current?.abort()
      for (const reader of pending.current.keys()) reader.abort()
      pending.current.clear()
      activeCaptures.current = 0
      for (const preview of previews.values()) URL.revokeObjectURL(preview)
      previews.clear()
    }
  }, [])
  const addFiles = (files: readonly File[]) => {
    if (localAttachments) {
      setReadError(null)
      const added = files.map(file => {
        const id = crypto.randomUUID()
        const preview = file.type.startsWith('image/') && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : undefined
        if (preview) originalPreviews.current.set(id, preview)
        return { id, file, preview }
      })
      setOriginals(current => [...current, ...added])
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
    const captureLocal = (file: File, fallbackToInline: boolean) => {
      if (typeof capture !== 'function') {
        if (fallbackToInline) readInline(file, false)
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
        if (fallbackToInline) readInline(file, false)
        else setReadError(uiText('附件超出当前上传大小：{{name}}', { name: file.name }))
      }).catch(() => {
        activeCaptures.current = Math.max(0, activeCaptures.current - 1)
        syncReading()
        if (!mounted.current) return
        if (fallbackToInline) readInline(file, false)
        else setReadError(uiText('无法读取附件：{{name}}', { name: file.name }))
      })
    }
    const retained = existingAttachments.filter((attachment) => !removed.includes(attachment.id))
    let count = retained.length + currentAttachments.current.length + pending.current.size + activeCaptures.current
    let imageCount = retained.filter((attachment) => attachment.type === 'image').length + currentAttachments.current.filter((attachment) => attachment.value.type === 'image').length
    let imageBytes = retained.reduce((total, attachment) => total + (attachment.type === 'image' ? attachment.byteLength : 0), 0) + currentAttachments.current.reduce((total, attachment) => total + (attachment.value.type === 'image' ? attachment.byteLength : 0), 0)
    for (const value of pending.current.values()) { if (value.image) { imageCount += 1; imageBytes += value.byteLength } }
    setReadError(null)
    for (const file of files) {
      if (count >= CHAT_USER_TURN_ATTACHMENT_MAX_COUNT) { setReadError(uiText('附件超出当前单次上传数量或总大小。')); continue }
      const image = file.type.startsWith('image/')
      if (image) {
        const supportedImage = (RUNTIME_PROMPT_IMAGE_MEDIA_TYPES as readonly string[]).includes(file.type)
        const fitsPromptImage = supportedImage && file.size <= RUNTIME_PROMPT_IMAGE_MAX_BYTES && imageCount < RUNTIME_PROMPT_IMAGE_MAX_COUNT && imageBytes + file.size <= RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES
        if (fitsPromptImage) {
          count += 1; imageCount += 1; imageBytes += file.size
          readInline(file, true)
          continue
        }
        if (typeof capture === 'function') {
          count += 1
          captureLocal(file, false)
          continue
        }
        if (!supportedImage) setReadError(uiText('暂不支持图片格式：{{name}}', { name: file.name }))
        else if (file.size > RUNTIME_PROMPT_IMAGE_MAX_BYTES) setReadError(uiText('附件超出当前上传大小：{{name}}', { name: file.name }))
        else setReadError(uiText('附件超出当前单次上传数量或总大小。'))
        continue
      }
      count += 1
      captureLocal(file, true)
    }
    syncReading()
  }
  const save = async () => {
    if (saving || submitting || saveController.current || reading || empty) return
    setSubmitting(true); setReadError(null)
    const controller = originals.length ? new AbortController() : undefined
    saveController.current = controller
    try { await onSave({ note, attachments: attachments.map((attachment) => attachment.value), ...(controller ? { files: originals.map(item => item.file), signal: controller.signal } : {}), removeAttachmentIds: removed }) }
    catch (failure) { if (mounted.current) setReadError(failure instanceof Error ? failure.message : uiText('批注未能保存，请重试。')) }
    finally { saveController.current = undefined; if (mounted.current) setSubmitting(false) }
  }
  const empty = !allowEmpty && !note.trim() && !attachments.length && !originals.length && existingAttachments.every(attachment => removed.includes(attachment.id))
  return <form className="annotation-composer" onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={(event) => {
    if (event.key === 'Escape') { event.stopPropagation(); onCancel() }
    if (event.key === 'Enter' && !event.shiftKey && event.target === textarea.current && !event.nativeEvent.isComposing) { event.preventDefault(); void save() }
  }} onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() }} onDrop={(event) => {
    const files = Array.from(event.dataTransfer.files)
    if (files.length) { event.preventDefault(); event.stopPropagation(); addFiles(files) }
  }}>
    {quote && <blockquote className="annotation-quote">{quote}</blockquote>}
    <textarea ref={textarea} aria-label={uiText('批注内容')} placeholder={uiText('写下你的批注…')} value={note} onChange={(event) => setNote(event.target.value)} onPaste={(event) => {
      const files = Array.from(event.clipboardData.files)
      if (!files.length) return
      event.preventDefault(); event.stopPropagation(); addFiles(files)
      const text = event.clipboardData.getData('text/plain')
      const start = event.currentTarget.selectionStart
      const end = event.currentTarget.selectionEnd
      if (text) setNote((current) => current.slice(0, start) + text + current.slice(end))
    }} disabled={saving || submitting} />
    <div className="annotation-attachment-list">
      {existingAttachments.filter((attachment) => !removed.includes(attachment.id)).map((attachment) => <div className="annotation-attachment" key={attachment.id}>{attachment.preview ? <img src={attachment.preview} alt={attachment.name} /> : <FileTypeIcon path={attachment.name} />}<span>{attachment.name}</span><button type="button" aria-label={uiText('移除 {{name}}', { name: attachment.name })} onClick={() => setRemoved((ids) => [...ids, attachment.id])}><X size={12} /></button></div>)}
      {attachments.map((attachment) => <div className="annotation-attachment" key={attachment.id}>{attachment.preview ? <img src={attachment.preview} alt={attachment.value.name} /> : <FileTypeIcon path={attachment.value.name} />}<span>{attachment.value.name}</span><button type="button" aria-label={uiText('移除 {{name}}', { name: attachment.value.name })} onClick={() => { const next = currentAttachments.current.filter((item) => item.id !== attachment.id); currentAttachments.current = next; setAttachments(next) }}><X size={12} /></button></div>)}
      {originals.map(({ id, file, preview }) => <div className="annotation-attachment" key={id}>{preview ? <img src={preview} alt={file.name} /> : <FileTypeIcon path={file.name} />}<span>{file.name || uiText('粘贴附件')}</span><button type="button" aria-label={uiText('移除 {{name}}', { name: file.name || uiText('粘贴附件') })} onClick={() => {
        if (preview) { URL.revokeObjectURL(preview); originalPreviews.current.delete(id) }
        setOriginals(current => current.filter(item => item.id !== id))
      }}><X size={12} /></button></div>)}
    </div>
    {(readError || error) && <p className="annotation-error" role="alert">{readError ?? error}</p>}
    <footer><input ref={picker} type="file" multiple hidden onChange={(event) => { addFiles(Array.from(event.target.files ?? [])); event.target.value = '' }} /><button type="button" className="annotation-icon-button" aria-label={uiText('附加图片或文件')} data-hbs-tooltip={uiText('附加图片或文件')} onClick={() => picker.current?.click()} disabled={saving || submitting}><Paperclip size={15} /></button><span>{reading ? uiText('正在读取 {{count}} 个附件…', { count: reading }) : uiText('Enter 保存 · Shift+Enter 换行')}</span><button type="button" onClick={onCancel}>{uiText('取消')}</button><button type="submit" disabled={saving || submitting || reading > 0 || empty}>{saving || submitting ? uiText('保存中…') : resolvedSaveLabel}</button></footer>
  </form>
}
