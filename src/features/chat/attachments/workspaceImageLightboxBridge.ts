// SPDX-License-Identifier: MPL-2.0
import type { ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ChatAttachment } from '@shared/chat/workbenchMessageProtocol'
import {
  buildImageCanvasAssetKey,
  openImageCanvasSurface,
} from '@/features/image-canvas/imageCanvasState'
import { insertComposerReference, type ComposerInsertionTarget } from '../composer/composerInsertion'
import type { ImageAnnotationTool } from './imageAnnotationOps'
import type { WorkbenchMediaLightboxItem } from './WorkbenchMediaLightbox'

function parseDataUrlPayload(dataUrl: string | undefined): { mimeType: string; base64: string } | null {
  if (!dataUrl || !dataUrl.startsWith('data:')) return null
  const comma = dataUrl.indexOf(',')
  if (comma <= 5) return null
  const header = dataUrl.slice(5, comma)
  if (!/;base64$/iu.test(header)) return null
  const mimeType = header.replace(/;base64$/iu, '').trim() || 'image/png'
  const base64 = dataUrl.slice(comma + 1).trim()
  if (!base64) return null
  return { mimeType, base64 }
}

async function resolveWorkspaceImageAttachment(input: {
  readonly artifact: ChatDeliveredArtifact
  readonly source: ChatAttachmentSource | null
  readonly previewUrl?: string | undefined
}): Promise<ChatAttachment | null> {
  if (input.source && typeof window !== 'undefined' && typeof window.workbench?.captureChatFileAttachment === 'function') {
    try {
      return await window.workbench.captureChatFileAttachment(input.source, undefined, true)
    } catch {
      // Fall back to inline data URL payload when available.
    }
  }
  const inline = parseDataUrlPayload(input.previewUrl)
  if (!inline) return null
  return {
    type: 'image',
    name: input.artifact.name,
    mimeType: inline.mimeType,
    content: inline.base64,
    ...(input.source ? { source: input.source } : {}),
  }
}

export function buildWorkspaceImageLightboxItem(input: {
  readonly id: string
  readonly artifact: ChatDeliveredArtifact
  readonly source: ChatAttachmentSource | null
  readonly previewUrl?: string | undefined
  readonly callId?: string | undefined
  readonly canvasAssetKey?: string | undefined
  readonly onOpenInCanvas?: (() => void) | undefined
  readonly composerTarget?: ComposerInsertionTarget | undefined
  readonly onNotifyError?: ((message: string) => void) | undefined
  readonly onPreviewError?: (() => void) | undefined
}): WorkbenchMediaLightboxItem {
  const canSendToComposer = Boolean(
    (input.source && typeof window !== 'undefined' && typeof window.workbench?.captureChatFileAttachment === 'function')
    || (input.previewUrl && input.previewUrl.startsWith('data:')),
  )
  const resolvedCanvasKey =
    input.canvasAssetKey
    ?? buildImageCanvasAssetKey(
      input.artifact.workspacePath ?? input.source?.workspacePath,
      input.artifact.path,
      input.callId ?? input.artifact.id,
    )

  const dispatchToComposer = async (openEditorTool?: ImageAnnotationTool, enterEdit = false) => {
    const attachment = await resolveWorkspaceImageAttachment({
      artifact: input.artifact,
      source: input.source,
      previewUrl: input.previewUrl,
    })
    if (!attachment) {
      input.onNotifyError?.(`无法载入图片附件：${input.artifact.name}`)
      return
    }
    insertComposerReference(
      {
        kind: 'attachment',
        attachment,
        ...(enterEdit ? { openImageEditor: { tool: openEditorTool } } : {}),
      },
      input.composerTarget,
    )
  }

  return {
    id: input.id,
    kind: 'image',
    imageRevision: input.artifact.revision,
    name: input.artifact.name,
    src: input.previewUrl,
    byteLength: input.artifact.byteLength,
    ...(input.source ? { workspaceSource: input.source } : {}),
    ...(input.onPreviewError ? { onPreviewError: input.onPreviewError } : {}),
    onOpenInCanvas:
      input.onOpenInCanvas
      ?? (() => {
        openImageCanvasSurface({
          sessionId: input.composerTarget?.sessionId,
          focusAssetKey: resolvedCanvasKey,
          viewMode: 'board',
        })
      }),
    ...(canSendToComposer
      ? {
          onQuoteToComposer: () => {
            void dispatchToComposer(undefined, false)
          },
          onAnnotate: (tool?: ImageAnnotationTool) => {
            void dispatchToComposer(tool, true)
          },
        }
      : {}),
  }
}
