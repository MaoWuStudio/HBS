// SPDX-License-Identifier: MPL-2.0
import type { HbsAssistantMessage } from '@hongbaoshu/frontend-api/plugin'
import type { RendererHistoryMessage } from '@shared/chat/rendererMessagePage'
import { collectChatDeliveredArtifacts } from '@shared/chat/chatArtifactDelivery'
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'

export function projectAttachments(message: Pick<RendererHistoryMessage, 'role' | 'attachments' | 'toolCalls'>) {
  const attachments: NonNullable<HbsAssistantMessage['attachments']> = (message.role === 'user' ? message.attachments ?? [] : []).map(file => ({
    type: file.type, name: file.name, mimeType: file.mimeType || inferPreviewMimeTypeFromPath(file.name),
    size: file.storedFile?.byteLength ?? (file.content ? Buffer.byteLength(file.content, 'base64') : undefined),
  }))
  for (const item of collectChatDeliveredArtifacts(message.toolCalls ?? [])) {
    attachments.push({ type: item.kind === 'image' ? 'image' : 'file', name: item.name,
      artifactId: item.id, mimeType: item.mimeType ?? inferPreviewMimeTypeFromPath(item.path), size: item.byteLength,
      kind: item.kind === 'image' || item.kind === 'video' || item.kind === 'audio' ? item.kind : 'file',
      durationSec: item.durationSec, markers: item.markers, hasPoster: Boolean(item.posterPath) })
  }
  return attachments
}

export function projectSecretaryBody(message: RendererHistoryMessage, spokenOnly: boolean, hasUi: boolean, call: boolean) {
  const attachments = projectAttachments(message)
  const text = spokenOnly && !attachments.length && !hasUi ? '' : message.content
  if (message.role === 'assistant' && !text.trim() && !attachments.length && !hasUi && !call) return null
  return { text, attachments }
}
