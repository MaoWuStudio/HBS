// SPDX-License-Identifier: MPL-2.0
import { useMemo } from 'react'
import type { PendingAttachment } from '@/app/workbenchStoreTypes'
import { isChatWebReferenceSource } from '@shared/chat/chatReferenceSource'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { openDocumentReferenceSource } from '@/features/documents/documentReferenceNavigation'
import { resolveSafeChatImagePreview } from '@/features/chat/attachments/chatImagePreview'
import { WorkbenchFilePreviewDialog, type WorkbenchFilePreviewItem } from '@/features/chat/attachments/WorkbenchFilePreviewDialog'
import { WorkbenchMediaLightbox, type WorkbenchMediaLightboxItem } from '@/features/chat/attachments/WorkbenchMediaLightbox'
import { isPastedTextAttachment } from './composerPastedText'
import { chatQuoteSourceLabel } from '@/features/chat/message-list/messageQuotePresentation'
import { PrototypeAttachmentReadback } from '@/frontends/default/content/PrototypeAttachmentReadback'
import { PrototypeCodeBlock } from '@/frontends/default/content/PrototypeCodeBlock'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'
import type { PrototypeComposerImageEditor } from './prototypeComposerImageEditor'

export type ComposerPreviewTarget =
  | { kind: 'attachment'; attachmentId: string }
  | { kind: 'quote'; quoteId: string }

const VIDEO_MEDIA_EXT_RE = /\.(?:mp4|webm|mov|qt|m4v|mkv|ogv|avi|wmv|flv|mpg|mpeg|3gp|3g2|asf|rm|rmvb|m2ts|vob)$/iu
const AUDIO_MEDIA_EXT_RE = /\.(?:mp3|wav|m4a|aac|ogg|oga|flac|opus|weba|aif|aiff|caf|wma|amr|ape|mka|ra)$/iu

function classifyMediaAttachment(attachment: PendingAttachment): 'image' | 'video' | 'audio' | null {
  if (attachment.type === 'image') return 'image'
  const mime = (attachment.mimeType ?? '').trim().toLowerCase().split(';')[0]!.trim()
  if (mime.startsWith('video/') || VIDEO_MEDIA_EXT_RE.test(attachment.name)) return 'video'
  if (mime.startsWith('audio/') || AUDIO_MEDIA_EXT_RE.test(attachment.name)) return 'audio'
  return null
}

function inlineMediaDataUrl(attachment: PendingAttachment, kind: 'image' | 'video' | 'audio'): string | undefined {
  if (kind === 'image') return resolveSafeChatImagePreview(attachment)
  if (attachment.storedFile || !attachment.content) return undefined
  const fallbackMime = kind === 'video' ? 'video/mp4' : 'audio/mpeg'
  const mime = (attachment.mimeType || fallbackMime).split(';')[0]!.trim() || fallbackMime
  return `data:${mime};base64,${attachment.content}`
}

export function PrototypeComposerAttachmentPreview({
  target,
  draft,
  imageEditor,
  workspacePath,
  onClose,
}: {
  target: ComposerPreviewTarget
  draft: PrototypeComposerDraft
  imageEditor: PrototypeComposerImageEditor
  workspacePath: string | null
  onClose: () => void
}) {
  const uiText = usePrototypeText()

  const activeAttachment = target.kind === 'attachment'
    ? draft.attachments.find((item) => item.id === target.attachmentId)
    : undefined
  const activeQuote = target.kind === 'quote'
    ? draft.quotes.find((item) => item.id === target.quoteId)
    : undefined

  const activeMediaKind = activeAttachment ? classifyMediaAttachment(activeAttachment) : null

  const lightboxItems = useMemo<WorkbenchMediaLightboxItem[]>(() => {
    if (!activeAttachment || !activeMediaKind) return []
    const candidates = draft.attachments.filter((att) => classifyMediaAttachment(att) !== null)
    return candidates.map((att) => {
      const kind = classifyMediaAttachment(att) ?? 'image'
      const src = inlineMediaDataUrl(att, kind)
      const storedSource = att.storedFile
        ? { draftStoredFile: att.storedFile, name: att.name, ...(att.mimeType ? { mimeType: att.mimeType } : {}) }
        : undefined
      return {
        id: att.id,
        kind,
        name: att.name,
        src,
        storedSource,
        mimeType: att.mimeType,
        byteLength: att.size,
        annotated: kind === 'image' && imageEditor.annotated(att.id),
        workspaceSource: att.source,
        onAnnotate: kind === 'image' ? (tool) => imageEditor.open(att.id, tool) : undefined,
        onRemove: () => draft.removeAttachment(att.id),
      }
    })
  }, [activeAttachment, activeMediaKind, draft, imageEditor])

  const editorBridge = useMemo(
    () => ({
      draft,
      getSession: imageEditor.getSessionFor,
      commitSession: imageEditor.commitFor,
    }),
    [draft, imageEditor.commitFor, imageEditor.getSessionFor],
  )

  const filePreviewItems = useMemo<WorkbenchFilePreviewItem[]>(() => {
    if (!activeAttachment || activeMediaKind) return []
    const candidates = draft.attachments.filter((att) => !classifyMediaAttachment(att))
    return candidates.map((att) => {
      const previewSource = att.storedFile
        ? {
            draftStoredFile: att.storedFile,
            name: att.name,
            ...(att.mimeType ? { mimeType: att.mimeType } : {}),
          }
        : att.content !== undefined
          ? {
              draftInlineContent: att.content,
              name: att.name,
              ...(att.mimeType ? { mimeType: att.mimeType } : {}),
            }
          : undefined
      return {
        id: att.id,
        name: att.name,
        byteLength: att.size,
        attachment: {
          type: att.type,
          name: att.name,
          content: att.content,
          storedFile: att.storedFile,
          mimeType: att.mimeType,
          source: att.source,
          preview: att.preview,
        },
        previewSource,
        workspaceSource: att.source,
        onOpenWorkspaceSource: att.source
          ? () => {
              const ws = att.source!
              onClose()
              useWorkbenchStore.getState().openWorkbenchSurface('files', {
                path: ws.relativePath,
                workspacePath: ws.workspacePath,
                startLine: ws.startLine,
                endLine: ws.endLine,
              })
            }
          : undefined,
        onExpandPastedText: isPastedTextAttachment(att)
          ? () => draft.expandPastedTextAttachment(att.id)
          : undefined,
        onRemove: () => draft.removeAttachment(att.id),
      }
    })
  }, [activeAttachment, activeMediaKind, draft, onClose])

  if (target.kind === 'attachment') {
    if (!activeAttachment) return null
    if (activeMediaKind) {
      const initialIndex = Math.max(0, lightboxItems.findIndex((item) => item.id === activeAttachment.id))
      return (
        <WorkbenchMediaLightbox
          items={lightboxItems}
          initialIndex={initialIndex}
          screenLabel={uiText('待发媒体预览')}
          editorBridge={editorBridge}
          onClose={onClose}
        />
      )
    }

    const initialFileIndex = Math.max(0, filePreviewItems.findIndex((item) => item.id === activeAttachment.id))
    return (
      <WorkbenchFilePreviewDialog
        items={filePreviewItems}
        initialIndex={initialFileIndex}
        screenLabel={uiText('待发文件预览')}
        onClose={onClose}
      />
    )
  }

  if (!activeQuote) return null
  const quoteSource = activeQuote.source
  const sourceLabel = chatQuoteSourceLabel(activeQuote) || activeQuote.sourceLabel || uiText('选区')
  const jumpToQuoteSource = () => {
    const state = useWorkbenchStore.getState()
    onClose()
    if (quoteSource && isChatWebReferenceSource(quoteSource)) {
      void openPreferredBrowserLink({ url: quoteSource.url, sessionId: draft.sessionId ?? undefined, annotationId: activeQuote.annotation?.id })
    } else if (quoteSource?.document) {
      void openDocumentReferenceSource(quoteSource)
    } else if (quoteSource) {
      state.openWorkbenchSurface('files', {
        path: quoteSource.relativePath,
        workspacePath: quoteSource.workspacePath,
        startLine: quoteSource.startLine,
        endLine: quoteSource.endLine,
        annotationId: activeQuote.annotation?.id,
      })
    } else if (activeQuote.sourceMessageId) {
      document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(activeQuote.sourceMessageId)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  }

  return (
    <PrototypeAttachmentReadback title={sourceLabel} onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {(quoteSource || activeQuote.sourceMessageId) && (
          <div>
            <button
              type="button"
              onClick={jumpToQuoteSource}
              style={{ padding: '4px 10px', borderRadius: 7, border: '1px solid var(--border-subtle)', background: 'var(--surface-2)', color: 'var(--accent)', fontSize: 12, cursor: 'pointer' }}
            >
              {uiText('定位来源 · {{source}}', { source: sourceLabel })}
            </button>
          </div>
        )}
        {activeQuote.annotation?.note && (
          <div style={{ padding: '8px 12px', borderRadius: 8, background: 'var(--surface-2)', fontSize: 12.5, lineHeight: 1.6, color: 'var(--text-primary)', whiteSpace: 'pre-wrap' }}>
            {uiText('批注说明：')}{activeQuote.annotation.note}
          </div>
        )}
        <PrototypeCodeBlock
          language={quoteSource && !isChatWebReferenceSource(quoteSource) ? quoteSource.relativePath : 'txt'}
          text={activeQuote.text}
          workspaceRoot={workspacePath ?? undefined}
          preferenceScope={draft.sessionId ?? undefined}
        />
      </div>
    </PrototypeAttachmentReadback>
  )
}
