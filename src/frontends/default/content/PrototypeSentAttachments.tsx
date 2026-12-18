// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type SyntheticEvent } from 'react'
import { TimelineImage } from '@/features/chat/attachments/TimelineImage'
import { readComposerHistoryImage, writeComposerDropReferences, type ComposerDropReferenceItem } from '@/features/chat/composer/composerDropPayload'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import { createPortal } from 'react-dom'
import type { ChatAttachment, ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { isChatWebReferenceSource } from '@shared/chat/chatReferenceSource'
import { openDocumentReferenceSource } from '@/features/documents/documentReferenceNavigation'
import { readMessageQuotes, chatQuoteSourceLabel } from '@/features/chat/message-list/messageQuotePresentation'
import { imagePinRowText, isImagePinQuote } from '@/features/chat/attachments/imagePinQuotes'
import { editRevisionNoteText, isEditRevisionNoteQuote } from '@/features/chat/activity/chatTurnWriteEffects'
import { historyImageCrossOrigin, useHistoryImageAttachments, type HistoryImageAttachment } from '@/features/chat/attachments/historyImageReadback'
import { resolveSafeChatImagePreview } from '@/features/chat/attachments/chatImagePreview'
import {
  classifyAudioVideoKind,
  formatCompactAttachmentBytes,
  normalizeMediaMimeType,
  splitAttachmentFileName,
} from '@/features/chat/attachments/mediaClassification'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import type { ImageAnnotationTool } from '@/features/chat/attachments/imageAnnotationOps'
import type { WorkbenchMediaLightboxItem } from '@/features/chat/attachments/WorkbenchMediaLightbox'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useFileIconMode } from '@/features/content/fileIconPreferences'
import { useWorkbenchStore } from '@/store'
import { SentAttachmentsTemplate, type SentAttachmentsTemplateValues } from '../templates/SentAttachmentsTemplate'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { PrototypeFileIcon } from './PrototypeFileIcon'
import { PrototypeCodeBlock } from './PrototypeCodeBlock'
import { sentMediaDelivery, SentMediaDeliveries, type SentMediaContext } from './SentMediaDeliveries'
import { openSceneReference } from '@/features/chat/attachments/sceneReference'
import { openStoredMediaLocation } from '@/features/chat/attachments/storedMediaDelivery'
import { replayDelivery } from '@/features/chat/attachments/deliveryPlayback'
import { usePrototypeMessageJump } from '../chat/PrototypeMessageNavigation'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { ChatAttachmentFilePreview } from '@/features/chat/components/ChatAttachmentFilePreview'
import { decodePreviewableAttachmentText, WorkbenchFilePreviewDialog, type WorkbenchFilePreviewItem } from '@/features/chat/attachments/WorkbenchFilePreviewDialog'

const PrototypeAttachmentReadback = lazy(() => import('./PrototypeAttachmentReadback').then((module) => ({ default: module.PrototypeAttachmentReadback })))
const WorkbenchMediaLightbox = lazy(() => import('@/features/chat/attachments/WorkbenchMediaLightbox').then((module) => ({ default: module.WorkbenchMediaLightbox })))
const LazyMarkdownContent = lazy(() => import('@/components/content/MarkdownContent').then((module) => ({ default: module.MarkdownContent })))

const ICON = {
  file: ['m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 0 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48', ''],
  annotation: ['M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z', 'm15 5 4 4'],
  image: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'm3 16 5-5 4 4 3-3 6 6M9 9h.01'],
  audio: ['M3 10v4M7 6v12M12 3v18M17 7v10M21 10v4', ''],
  // W18 改动说明：回拨箭头
  rev: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11'],
}
type Anchor = { left: number; top: number; bottom: number; overlayZIndex: number; trigger?: HTMLElement }
type Entry = { id: string; label: string; kind: keyof typeof ICON; attachment?: ChatAttachment; quotes?: ChatUserTurnDraftQuote[] }
type Readback = { title: string; quotes?: ChatUserTurnDraftQuote[]; attachments: ChatAttachment[] }
type LightboxState = { items: readonly WorkbenchMediaLightboxItem[]; initialIndex: number; overlayZIndex: number }
type FileDialogState = { items: readonly WorkbenchFilePreviewItem[]; initialIndex: number; overlayZIndex: number }

const anchorOf = (event: SyntheticEvent<HTMLElement>): Anchor => {
  const rect = event.currentTarget.getBoundingClientRect(), dialog = event.currentTarget.closest('[role="dialog"], dialog')
  return { left: rect.left, top: rect.top, bottom: rect.bottom, overlayZIndex: Math.max(120, dialog ? (Number(getComputedStyle(dialog).zIndex) || 129) + 1 : 120), trigger: event.currentTarget }
}

function imageSrc(attachment: HistoryImageAttachment): string | undefined {
  const original = attachment.historyPreview?.src
  return historyImageCrossOrigin(original) ? original : resolveSafeChatImagePreview(attachment)
}

type AttachmentReference = Extract<ComposerDropReferenceItem, { kind: 'attachment' | 'history-image' }>

function attachmentReference({ historyPreview, ...attachment }: HistoryImageAttachment): AttachmentReference | undefined {
  if (historyPreview && attachment.imageReadbackDigest && !attachment.content) {
    return { kind: 'history-image', attachment, originalSrc: historyPreview.src }
  }
  if (attachment.content !== undefined || attachment.storedFile) return { kind: 'attachment', attachment }
  return undefined
}

function attachmentByteLength(attachment: HistoryImageAttachment): number | undefined {
  if (attachment.historyPreview) return attachment.historyPreview.byteLength
  if (attachment.storedFile?.byteLength !== undefined) return attachment.storedFile.byteLength
  if (!attachment.content) return undefined
  const pad = attachment.content.endsWith('==') ? 2 : attachment.content.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(attachment.content.length * 3 / 4) - pad)
}

function isMarkdownReadbackAttachment(attachment: ChatAttachment): boolean {
  const mime = normalizeMediaMimeType(attachment.mimeType)
  return /\.(?:md|markdown|mdx)$/iu.test(attachment.name) || mime === 'text/markdown'
}

function safeReadbackMarkdownUrlTransform(url: string, key: string): string {
  if (key === 'src') {
    return /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,/iu.test(url) ? url : ''
  }
  if (/^(?:javascript|vbscript|data|file):/iu.test(url.trim())) return ''
  return url
}

function inlineVideoDataUrl(attachment: ChatAttachment): string | undefined {
  if (attachment.storedFile || !attachment.content) return undefined
  const mime = normalizeMediaMimeType(attachment.mimeType) || 'video/mp4'
  return `data:${mime.startsWith('video/') ? mime : 'video/mp4'};base64,${attachment.content}`
}

/** The sent-attachment DC state and render values, driven by the committed user-turn envelope. */
export function PrototypeSentAttachments({ message, sessionId, workspaceRoot, deliveryContext }: { message: ChatMessage; sessionId: string; workspaceRoot?: string; deliveryContext?: SentMediaContext }) {
  const uiText = usePrototypeText()
  const [open, setOpen] = useMessagePresentationState<Record<string, boolean>>('attachment-quotes', {})
  const [prev, setPrev] = useState<LightboxState | null>(null)
  const [filePrev, setFilePrev] = useState<FileDialogState | null>(null)
  const [more, setMore] = useState<{ anchor: Anchor; images: boolean } | null>(null)
  const [readback, setReadback] = useState<Readback | null>(null)
  const [storedVideoUrls, setStoredVideoUrls] = useState<Record<number, string>>({})
  const annotationLabel = (values: readonly ChatUserTurnDraftQuote[]) => uiText(values.length === 1 ? '1 条批注 · {{source}}' : '{{count}} 条批注 · {{source}}', { count: values.length, source: chatQuoteSourceLabel(values[0]) || uiText('选区') })
  const readbackTitle = readback?.quotes ? annotationLabel(readback.quotes) : readback?.title ?? ''
  const previousFocus = useRef<HTMLElement | null>(null)
  const { tip, notify } = usePrototypeUi()
  const jump = usePrototypeMessageJump()
  const mode = useFileIconMode()
  const attachments = useHistoryImageAttachments(sessionId, message.id, message.attachments) ?? []
  const quotes = readMessageQuotes(message.meta)
  const annotationIds = new Set(quotes.flatMap((quote) => quote.annotation?.id ? [quote.annotation.id] : []))
  const deliveries = attachments.flatMap((attachment, index) => {
    const item = sentMediaDelivery(attachment, sessionId, message.id, index)
    return item ? [item] : []
  })
  const ordinary = attachments.filter(attachment => !attachment.storedFile?.mediaDelivery)
  const associated = (selected: readonly ChatUserTurnDraftQuote[]) => ordinary.filter((attachment) => selected.some((quote) => quote.annotation?.id && attachment.annotationIds?.includes(quote.annotation.id)))
  const unlinked = ordinary.filter((attachment) => !attachment.annotationIds?.some((id) => annotationIds.has(id)))
  const images = unlinked.filter(attachment => attachment.type === 'image' && imageSrc(attachment))
  const visualMedia = unlinked.filter((attachment) => (
    images.includes(attachment)
    || Boolean(classifyAudioVideoKind(attachment) === 'video' && (attachment.storedFile || attachment.content))
  ))
  const storedVideoIndicesKey = visualMedia
    .slice(0, 4)
    .flatMap((attachment) => {
      if (attachment.type === 'image' || !attachment.storedFile || attachment.content) return []
      const idx = attachments.indexOf(attachment)
      return idx >= 0 ? [idx] : []
    })
    .join(',')
  useEffect(() => {
    const load = window.workbench?.readChatStoredAttachmentPreview
    if (!load || !storedVideoIndicesKey) return
    let active = true
    const indices = storedVideoIndicesKey.split(',').map((raw) => Number(raw)).filter((n) => Number.isInteger(n) && n >= 0)
    for (const attachmentIndex of indices) {
      void load({ sessionId, messageId: message.id, attachmentIndex }).then((preview) => {
        if (!active || preview.kind !== 'video' || !parseWorkbenchMediaUrl(preview.url)) return
        setStoredVideoUrls((prev) => (prev[attachmentIndex] === preview.url ? prev : { ...prev, [attachmentIndex]: preview.url }))
      }).catch(() => { /* Keep video placeholder glyph when preview URL cannot be loaded. */ })
    }
    return () => { active = false }
  }, [message.id, sessionId, storedVideoIndicesKey])
  const fileEntries: Entry[] = unlinked.filter((attachment) => !visualMedia.includes(attachment)).map((attachment, index) => ({ id: `file:${index}`, label: attachment.name, kind: 'file', attachment }))
  const groups = new Map<string, ChatUserTurnDraftQuote[]>()
  for (const quote of quotes) {
    // §V2 图片 host 的钉评论走引文块、不占芯片：图上是烧进去的编号，这里是每条的文字
    if (!quote.annotation || isImagePinQuote(quote) || isEditRevisionNoteQuote(quote)) continue
    const source = quote.source
    const key = source ? isChatWebReferenceSource(source) ? `web:${source.url}` : `file:${source.workspacePath}:${source.relativePath}` : `message:${quote.sourceMessageId ?? ''}:${chatQuoteSourceLabel(quote) ?? ''}`
    groups.set(key, [...groups.get(key) ?? [], quote])
  }
  const revEntries: Entry[] = quotes.flatMap((quote, index) => isEditRevisionNoteQuote(quote) ? [{ id: `rev:${index}`, label: uiText('改动说明'), kind: 'rev' as const, quotes: [quote] }] : [])
  const entries: Entry[] = [...fileEntries, ...[...groups].map(([id, values]) => ({ id, label: annotationLabel(values), kind: 'annotation' as const, quotes: values })), ...revEntries]
  const closeReadback = useCallback(() => { setReadback(null); setPrev(null); setFilePrev(null); setMore(null); previousFocus.current?.focus() }, [])
  useNativeSurfaceOverlay(Boolean(readback))
  useNativeSurfaceOverlay(Boolean(more), () => Array.from(document.querySelectorAll('[data-screen-label="已发附件全列表"]')))
  useEffect(() => {
    if (!more) return
    const outside = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) { setMore(null); return }
      if (event.target.closest('[data-screen-label="已发附件全列表"]')) return
      if (more.anchor.trigger?.contains(event.target)) return
      setMore(null)
    }
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('[data-screen-label="已发附件全列表"]')) return
      setMore(null)
    }
    const key = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setMore(null) } }
    document.addEventListener('mousedown', outside, true)
    document.addEventListener('keydown', key, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', outside, true)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [more])
  const showReadback = (value: Readback) => { previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setMore(null); setPrev(null); setFilePrev(null); setReadback(value) }
  const buildFilePreviewItems = (list: readonly ChatAttachment[]): WorkbenchFilePreviewItem[] => list.map((att, idx) => {
    const attIndex = attachments.indexOf(att)
    return {
      id: `${message.id}:file:${attIndex >= 0 ? attIndex : idx}`,
      name: att.name,
      attachment: att,
      previewSource: attIndex >= 0 ? { sessionId, messageId: message.id, attachmentIndex: attIndex } : undefined,
      byteLength: attachmentByteLength(att),
      statusBadge: uiText('发送时原文'),
      workspaceSource: att.source,
      onQuoteToComposer: quoteAttachmentToComposer(att),
    }
  })
  const openFilePreview = (list: readonly ChatAttachment[], target: ChatAttachment, event: SyntheticEvent<HTMLElement>) => {
    const anchor = anchorOf(event)
    const candidates = list.length ? list : [target]
    const items = buildFilePreviewItems(candidates)
    const idx = Math.max(0, candidates.indexOf(target))
    setMore(null)
    setPrev(null)
    setFilePrev({ items, initialIndex: idx, overlayZIndex: Math.max(readback ? 130 : 120, anchor.overlayZIndex) })
  }
  const insertAttachment = (reference: AttachmentReference, editor?: { tool?: ImageAnnotationTool }) => {
    const target = { scope: sessionId === useWorkbenchStore.getState().currentSessionId ? 'main' as const : 'side' as const, sessionId }
    const insert = (attachment: ChatAttachment) => insertComposerReference({ kind: 'attachment', attachment, openImageEditor: editor }, target)
    if (reference.kind === 'attachment') insert(reference.attachment)
    else void readComposerHistoryImage(reference).then(insert).catch(error => notify(String(error), 'error'))
  }
  const quoteAttachmentToComposer = (attachment: HistoryImageAttachment) => {
    const reference = attachmentReference(attachment)
    return reference ? () => insertAttachment(reference) : undefined
  }
  const annotateAttachmentToComposer = (attachment: HistoryImageAttachment) => {
    const reference = attachmentReference(attachment)
    return reference ? (tool?: ImageAnnotationTool) => insertAttachment(reference, { tool }) : undefined
  }
  const buildMediaLightboxItems = (list: readonly ChatAttachment[]): WorkbenchMediaLightboxItem[] => list.flatMap((att, idx): WorkbenchMediaLightboxItem[] => {
    const attIndex = attachments.indexOf(att)
    if (att.type === 'image') {
      return [{
        id: `${message.id}:img:${attIndex >= 0 ? attIndex : idx}`,
        kind: 'image',
        name: att.name,
        src: imageSrc(att),
        storedSource: att.storedFile && attIndex >= 0 ? { sessionId, messageId: message.id, attachmentIndex: attIndex } : undefined,
        mimeType: att.mimeType,
        byteLength: attachmentByteLength(att),
        workspaceSource: att.source,
        onQuoteToComposer: quoteAttachmentToComposer(att),
        onAnnotate: annotateAttachmentToComposer(att),
      }]
    }
    const mediaKind = classifyAudioVideoKind(att)
    if (!mediaKind || (!att.storedFile && !att.content)) return []
    const fallbackMime = mediaKind === 'video' ? 'video/mp4' : 'audio/mpeg'
    const inlineSrc = !att.storedFile && att.content
      ? `data:${normalizeMediaMimeType(att.mimeType) || fallbackMime};base64,${att.content}`
      : (mediaKind === 'video' && attIndex >= 0 ? storedVideoUrls[attIndex] : undefined)
    return [{
      id: `${message.id}:media:${attIndex >= 0 ? attIndex : idx}`,
      kind: mediaKind,
      name: att.name,
      src: inlineSrc,
      storedSource: att.storedFile && attIndex >= 0 ? { sessionId, messageId: message.id, attachmentIndex: attIndex } : undefined,
      mimeType: att.mimeType,
      byteLength: attachmentByteLength(att),
      workspaceSource: att.source,
      onQuoteToComposer: quoteAttachmentToComposer(att),
    }]
  })
  const openMediaPreview = (list: readonly ChatAttachment[], target: ChatAttachment, event: SyntheticEvent<HTMLElement>) => {
    const anchor = anchorOf(event)
    const playable = list.filter((att) => att.type === 'image' || Boolean(classifyAudioVideoKind(att) && (att.storedFile || att.content)))
    const candidates = playable.includes(target) ? playable : [target]
    const items = buildMediaLightboxItems(candidates)
    const idx = Math.max(0, candidates.indexOf(target))
    setMore(null)
    setPrev({ items, initialIndex: idx, overlayZIndex: Math.max(readback ? 130 : 120, anchor.overlayZIndex) })
  }
  const openQuoteSource = (quote: ChatUserTurnDraftQuote) => {
    const source = quote.source
    const state = useWorkbenchStore.getState()
    closeReadback()
    if (source && isChatWebReferenceSource(source)) {
      void openPreferredBrowserLink({ url: source.url, sessionId, annotationId: quote.annotation?.id }).catch((failure) => notify(String(failure), 'error'))
    } else if (source?.scene && openSceneReference(source, { sessionId, scope: deliveryContext?.scope ?? (state.currentSessionId === sessionId ? 'main' : 'side') })) {
      return
    } else if (source?.media) {
      void replayDelivery(source, source.media, sessionId).then(valid => {
        if (!valid) notify(uiText('预览已失效。请重新打开文件核对当前版本。'), 'info')
      })
    } else if (source?.document) { void openDocumentReferenceSource(source) }
    else if (source) state.openWorkbenchSurface('files', { path: source.relativePath, workspacePath: source.workspacePath, startLine: source.startLine, endLine: source.endLine, annotationId: quote.annotation?.id })
    else if (quote.sourceMessageId) {
      if (quote.media) {
        openStoredMediaLocation(sessionId, quote.sourceMessageId, quote.sourceLabel ?? '', quote.media,
          deliveryContext?.scope ?? (state.currentSessionId === sessionId ? 'main' : 'side'), deliveryContext?.readOnly)
        return
      }
      if (jump) { jump(quote.sourceMessageId); return }
      const target = [...document.querySelectorAll<HTMLElement>('[data-message-id]')].find((element) => element.dataset.messageId === quote.sourceMessageId && element.closest('[data-session-id]')?.getAttribute('data-session-id') === sessionId)
        ?? [...document.querySelectorAll<HTMLElement>('[data-message-id]')].find((element) => element.dataset.messageId === quote.sourceMessageId)
      if (target) target.scrollIntoView({ block: 'center', behavior: 'smooth' })
      else if (state.currentSessionId === sessionId) state.setChatMessageFocus({ messageId: quote.sourceMessageId, source: 'chat', label: quote.sourceLabel })
      else notify(uiText('来自 {{source}}；该消息当前未载入。', { source: chatQuoteSourceLabel(quote) || uiText('先前的消息') }), 'info')
    }
  }
  const readbackImages = readback?.attachments.filter((attachment) => (
    (attachment.type === 'image' && Boolean(imageSrc(attachment)))
    || Boolean(classifyAudioVideoKind(attachment) === 'video' && (attachment.storedFile || attachment.content))
  )) ?? []
  const allVisualMedia = readback ? readbackImages : visualMedia
  const readbackMedia = readback?.attachments.filter((attachment) => (
    (attachment.type === 'image' && Boolean(imageSrc(attachment)))
    || Boolean(classifyAudioVideoKind(attachment) && (attachment.storedFile || attachment.content))
  )) ?? []
  const allMedia = readback
    ? readbackMedia
    : ordinary.filter((attachment) => (
        (attachment.type === 'image' && Boolean(imageSrc(attachment)))
        || Boolean(classifyAudioVideoKind(attachment) && (attachment.storedFile || attachment.content))
      ))
  const dialogFileCandidates = fileEntries
    .map((item) => item.attachment!)
    .filter((att) => !(att.source && !att.storedFile && att.content === undefined) && !classifyAudioVideoKind(att))
  const clickEntry = (entry: Entry, event: SyntheticEvent<HTMLElement>) => {
    setMore(null)
    // 改动说明：点开就地看模型收到的原文，再点收起
    if (entry.kind === 'rev') { setOpen((previous) => ({ ...previous, [entry.id]: !previous[entry.id] })); return }
    if (entry.kind === 'image' && entry.attachment) { openMediaPreview(allMedia, entry.attachment, event); return }
    if (entry.attachment?.source && !entry.attachment.storedFile && entry.attachment.content === undefined) { const source = entry.attachment.source; useWorkbenchStore.getState().openWorkbenchSurface('files', { path: source.relativePath, workspacePath: source.workspacePath, startLine: source.startLine, endLine: source.endLine }); return }
    const mediaKind = entry.attachment ? classifyAudioVideoKind(entry.attachment) : null
    if (mediaKind && entry.attachment && (entry.attachment.storedFile || entry.attachment.content)) {
      openMediaPreview(allMedia, entry.attachment, event)
      return
    }
    if (entry.kind === 'file' && entry.attachment) {
      openFilePreview(dialogFileCandidates, entry.attachment, event)
      return
    }
    showReadback({ title: entry.label, quotes: entry.quotes, attachments: entry.attachment ? [entry.attachment] : associated(entry.quotes ?? []) })
  }
  const entryDragItems = (entry: Entry): ComposerDropReferenceItem[] => {
    const reference = entry.attachment && attachmentReference(entry.attachment)
    if (reference) return [reference]
    if (entry.attachment?.source) {
      return [{ kind: 'workspace-entry', workspacePath: entry.attachment.source.workspacePath, relativePath: entry.attachment.source.relativePath }]
    }
    if (entry.quotes?.length && entry.kind !== 'rev') {
      return entry.quotes.map((quote) => ({ kind: 'quote' as const, quote }))
    }
    return []
  }
  const chipOf = (entry: Entry) => {
    const tooltip = tip(entry.kind === 'rev' ? uiText(open[entry.id] ? '收起原文' : '模型收到的原文 · 点开查看')
      : entry.attachment?.source ? `${entry.attachment.source.workspacePath}/${entry.attachment.source.relativePath}` : entry.label)
    const dragItems = entryDragItems(entry)
    const displayLabel = entry.kind === 'file' ? (entry.label.split(/[\\/]/u).pop() ?? entry.label) : entry.label
    const parsedName = entry.kind === 'file' ? splitAttachmentFileName(displayLabel) : null
    const sizeText = entry.attachment ? formatCompactAttachmentBytes(attachmentByteLength(entry.attachment)) : ''
    const isAudioChip = Boolean(
      entry.kind === 'file'
      && entry.attachment
      && classifyAudioVideoKind(entry.attachment) === 'audio'
      && (entry.attachment.storedFile || entry.attachment.content),
    )
    const isPureRef = Boolean(entry.attachment?.source && entry.attachment.content === undefined && !entry.attachment.storedFile)
    const meta = isAudioChip
      ? [uiText('音频'), parsedName?.extBadge, sizeText].filter(Boolean).join(' · ')
      : entry.kind === 'file'
        ? [parsedName?.extBadge || (isPureRef ? uiText('工作区引用') : uiText('文件')), sizeText].filter(Boolean).join(' · ')
        : entry.kind === 'annotation'
          ? uiText('批注引用')
          : entry.kind === 'rev'
            ? uiText(open[entry.id] ? '点击收起' : '点击查看原文')
            : sizeText
    return {
      cid: entry.id,
      isAudio: isAudioChip,
      draggable: dragItems.length > 0,
      dragStart: dragItems.length > 0 ? (event: DragEvent<HTMLElement>) => { event.dataTransfer.effectAllowed = 'copy'; writeComposerDropReferences(event.dataTransfer, dragItems); event.dataTransfer.setData('text/plain', entry.label) } : undefined,
      label: displayLabel,
      stem: parsedName ? parsedName.stem : displayLabel,
      ext: parsedName?.ext || undefined,
      meta: meta || undefined,
      accentIco: entry.kind === 'annotation' || isAudioChip,
      hasFileIco: entry.kind === 'file' && !isAudioChip,
      noFileIco: entry.kind !== 'file' || isAudioChip,
      fpath: entry.attachment?.name,
      p1: isAudioChip ? ICON.audio[0] : ICON[entry.kind][0],
      p2: isAudioChip ? ICON.audio[1] : ICON[entry.kind][1],
      click: (event: SyntheticEvent<HTMLElement>) => clickEntry(entry, event),
      tipEnter: entry.kind === 'file' || entry.kind === 'rev' ? tooltip.enter : undefined,
      tipLeave: tooltip.leave,
    }
  }
  // §W3 钉评论自己带的附件挂在引文块行下面（只一层：附件上没有「编辑」入口）；最多 3 个，多的写 +N；点开走图片预览 / 发送时原文
  const quoteOf = (quote: ChatUserTurnDraftQuote, index: number, expanded = false, atts: readonly ChatAttachment[] = []) => {
    const id = `quote:${index}`
    const toggle = () => setOpen((previous) => ({ ...previous, [id]: !previous[id] }))
    return { cid: id, text: quote.text, hasNote: Boolean(quote.annotation), note: quote.annotation?.note, from: chatQuoteSourceLabel(quote) || uiText('先前的消息'), hasFrom: Boolean(quote.source || quote.sourceLabel || quote.sourceMessageId), disp: expanded || open[id] ? 'block' : '-webkit-box', expanded: expanded || Boolean(open[id]), toggle: expanded ? undefined : toggle,
      keydown: (event: KeyboardEvent<HTMLElement>) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); if (!expanded) toggle() } },
      openSource: quote.source || quote.sourceMessageId ? (event: SyntheticEvent<HTMLElement>) => { event.stopPropagation(); openQuoteSource(quote) } : undefined,
      hasAtts: atts.length > 0, hasAttMore: atts.length > 3, attMore: `+${atts.length - 3}`,
      atts: atts.slice(0, 3).map((attachment, position) => ({ aria: uiText('附件 {{n}} · {{name}}', { n: position + 1, name: attachment.name }), isImg: attachment.type === 'image', isFile: attachment.type !== 'image',
        click: (event: SyntheticEvent<HTMLElement>) => {
          event.stopPropagation()
          if (attachment.type === 'image' && imageSrc(attachment)) {
            openMediaPreview(atts.filter((item) => item.type === 'image' && imageSrc(item)), attachment, event)
          } else {
            openFilePreview(atts.filter((item) => !(item.type === 'image' && imageSrc(item))), attachment, event)
          }
        } })) }
  }
  const previewImages = (list: readonly HistoryImageAttachment[], compactWithChips = false) => list.slice(0, 4).map((attachment, index) => {
    const reference = attachmentReference(attachment)
    const thumbnail = attachment.historyPreview?.thumbnailSrc
    const previewUrl = historyImageCrossOrigin(thumbnail) ? thumbnail : resolveSafeChatImagePreview(attachment)
    const isVideo = attachment.type !== 'image' && classifyAudioVideoKind(attachment) === 'video'
    const attIndex = attachments.indexOf(attachment)
    const videoSrc = isVideo
      ? (inlineVideoDataUrl(attachment) ?? (attIndex >= 0 ? storedVideoUrls[attIndex] : undefined))
      : undefined
    return {
      name: attachment.name,
      previewUrl: isVideo ? undefined : previewUrl,
      crossOrigin: historyImageCrossOrigin(previewUrl),
      isVideo,
      videoSrc,
      mediaBadge: isVideo ? (splitAttachmentFileName(attachment.name).extBadge || 'VIDEO') : undefined,
      indexBadge: list.length > 1 ? index + 1 : undefined,
      draggable: Boolean(reference),
      dragStart: reference ? (event: DragEvent<HTMLElement>) => { event.dataTransfer.effectAllowed = 'copy'; writeComposerDropReferences(event.dataTransfer, [reference]); event.dataTransfer.setData('text/plain', attachment.name) } : undefined,
      aria: isVideo ? uiText('预览视频 {{name}}', { name: attachment.name }) : uiText('预览图片 {{name}}', { name: attachment.name }),
      w: compactWithChips ? '44px' : '96px',
      h: compactWithChips ? '44px' : '76px',
      hasMore: index === 3 && list.length > 4,
      more: `+${list.length - 4}`,
      click: (event: SyntheticEvent<HTMLElement>) => {
        if (index === 3 && list.length > 4) {
          setMore((current) => current?.images && current.anchor.trigger === event.currentTarget ? null : { anchor: anchorOf(event), images: true })
        } else {
          openMediaPreview(allMedia.includes(attachment) ? allMedia : list, attachment, event)
        }
      },
    }
  })
  const imageSlot = (items: readonly ChatAttachment[]) => ({ index, src, name, crossOrigin }: { index: number; src: string; name?: string; crossOrigin?: 'anonymous' }) =>
    <TimelineImage owner={items[index]!} src={src} crossOrigin={crossOrigin} alt={name ?? ''} draggable={false} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
  const moreEntries = more?.images ? allVisualMedia.map((attachment, index): Entry => ({ id: `image:${index}`, label: attachment.name, kind: 'image', attachment })) : entries
  const W = window.innerWidth || 1280, H = window.innerHeight || 800
  const moreHeight = Math.min(H - 16, moreEntries.length * 28 + 12)
  const moreTop = more ? Math.max(8, Math.min(more.anchor.bottom + 6, H - moreHeight - 8)) : 0
  const popovers: SentAttachmentsTemplateValues = {
    overlayZIndex: Math.max(readback ? 130 : 120, more?.anchor.overlayZIndex ?? 120),
    prevOn: false,
    moreOn: Boolean(more), moreLeft: more ? Math.round(Math.min(Math.max(8, more.anchor.left), Math.max(8, W - 292))) : 0, moreTop, allChips: moreEntries.map(chipOf),
  }
  if (!attachments.length && !quotes.length) return null
  return <><SentAttachmentsTemplate values={{ mode, hasImgs: visualMedia.length > 0, imgs: previewImages(visualMedia, entries.length > 0), hasChips: entries.length > 0, chips: entries.slice(0, 3).map(chipOf), hasChipMore: entries.length > 3, chipMore: `+${entries.length - 3}`, chipMoreOpen: (event) => { setPrev(null); setFilePrev(null); setMore((current) => current && !current.images && current.anchor.trigger === event.currentTarget ? null : { anchor: anchorOf(event), images: false }) },
    revOpen: revEntries.filter((entry) => open[entry.id]).map((entry) => ({ cid: entry.id, text: editRevisionNoteText(entry.quotes![0]) })), quotes: quotes.flatMap((quote, index) => !quote.annotation ? [quoteOf(quote, index)] : isImagePinQuote(quote) ? [quoteOf({ sourceRole: quote.sourceRole, scope: quote.scope, text: imagePinRowText(quote) }, index, false, associated([quote]))] : []) }} slots={{ FileIcon: (props) => <PrototypeFileIcon {...props} />, Image: imageSlot(visualMedia) }} />
    {deliveries.length > 0 && <SentMediaDeliveries key={JSON.stringify(deliveries.map(item => item.key))} deliveries={deliveries}
      {...(deliveryContext ?? { scope: sessionId === useWorkbenchStore.getState().currentSessionId ? 'main' : 'side', visible: true, readOnly: false, pending: false })} />}
    {createPortal(<>
      {more && <SentAttachmentsTemplate values={popovers} />}
      {readback && <Suspense fallback={null}><PrototypeAttachmentReadback title={readbackTitle} onClose={closeReadback}>
        <SentAttachmentsTemplate values={{ mode, hasImgs: readbackImages.length > 0, imgs: previewImages(readbackImages), quotes: readback.quotes?.map((quote, index) => quoteOf(quote, index, true)) }} slots={{ Image: imageSlot(readbackImages) }} />
        {readback.attachments.filter((attachment) => !readbackImages.includes(attachment)).map((attachment, index) => {
          const decodedText = decodePreviewableAttachmentText(attachment)
          return (
            <ChatAttachmentFilePreview key={index} attachment={attachment} source={{ sessionId, messageId: message.id, attachmentIndex: attachments.indexOf(attachment) }} onOpenWorkspaceSource={attachment.source ? () => {
              const ws = attachment.source!
              closeReadback()
              useWorkbenchStore.getState().openWorkbenchSurface('files', { path: ws.relativePath, workspacePath: ws.workspacePath, startLine: ws.startLine, endLine: ws.endLine })
            } : undefined}>
              {decodedText === null ? (
                <p role="status">{attachment.content === undefined ? uiText('此历史附件没有保存原始内容。') : uiText('此类型没有文本预览。')}</p>
              ) : isMarkdownReadbackAttachment(attachment) ? (
                <Suspense fallback={<PrototypeCodeBlock language={attachment.name} text={decodedText} workspaceRoot={workspaceRoot} preferenceScope={sessionId} />}>
                  <LazyMarkdownContent text={decodedText} filePreview urlTransform={safeReadbackMarkdownUrlTransform} />
                </Suspense>
              ) : (
                <PrototypeCodeBlock language={attachment.name} text={decodedText} workspaceRoot={workspaceRoot} preferenceScope={sessionId} />
              )}
            </ChatAttachmentFilePreview>
          )
        })}
      </PrototypeAttachmentReadback></Suspense>}
      {prev && <Suspense fallback={null}><WorkbenchMediaLightbox items={prev.items} initialIndex={prev.initialIndex} screenLabel={uiText('已发图片预览')} overlayZIndex={prev.overlayZIndex} onClose={() => setPrev(null)} /></Suspense>}
      {filePrev && <Suspense fallback={null}><WorkbenchFilePreviewDialog items={filePrev.items} initialIndex={filePrev.initialIndex} screenLabel={uiText('已发文件预览')} overlayZIndex={filePrev.overlayZIndex} onClose={() => setFilePrev(null)} /></Suspense>}
    </>, document.body)}
  </>
}
