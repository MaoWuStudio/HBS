// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { HarnessContentPart } from '@hongbaoshu/harness-core'
import { createChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import type { ReviewAttachment, ReviewMedia } from '@shared/agents/predictionFacts'
import { resolveMediaReadRoute } from '@shared/tools/mediaRead'
import { previewDirectModelRoute } from '@shared/providers/directModelProtocol'
import { resolveProviderPromptImageSupport } from '../providers/capabilities/provider-vision-capability'
import { readOnlyIssuer } from '../tools/permissions/read-only-issuance'
import { getSessionMetadata } from '../persistence/database/app-database'
import { isHbsHarnessCoreSessionProfile } from '../persistence/database/hbs-harness-core-session-profile'
import { readSessionAttachments, readSessionImageAttachmentBytes, type HbsSessionAttachmentEntry } from '../persistence/database/session-file-attachments'
import { createDecodedProviderImageSidecar, projectRuntimeImagePart, takeProviderImageSidecarRuntimePromptImage } from '../providers/assets/provider-image-sidecar'
import { openChatStoredFile } from '../persistence/chat-stored-file'
import { projectHbsHarnessMediaRead } from '../harness/tool-bindings/media-read-tool'
import { decodeLocalMedia } from '../workspace/media/media-read-source'
import type { AppConfig } from '../config/config-store'
import type { ProviderConfig } from '../ai/types'

const issuer = readOnlyIssuer()
type Visible = readonly { role: string; id: string }[]

function candidates(sessionId: string, messages: Visible) {
  const metadata = getSessionMetadata(sessionId)
  if (!isHbsHarnessCoreSessionProfile(metadata) || metadata?.workspaceSlot || metadata?.extensionAssistantApp) return []
  const allowed = new Set(messages.filter(item => item.role === 'user').map(item => item.id))
  return readSessionAttachments(sessionId).filter(item => allowed.has(item.messageId))
}

function describe(entry: HbsSessionAttachmentEntry): ReviewAttachment | undefined {
  const source = entry.kind === 'image' ? entry.image : entry.file
  const kind = entry.kind === 'image' ? 'image' : source.mimeType?.split('/')[0]
  if (kind !== 'image' && kind !== 'audio' && kind !== 'video') return
  if (entry.kind === 'file' && (!entry.file.storedFile || kind === 'image')) return
  const hash = entry.kind === 'image' ? entry.image.sha256 : entry.file.storedFile?.sha256
  const version = createHash('sha256').update(JSON.stringify([entry.messageId, entry.attachmentId, hash, source.mimeType])).digest('hex')
  return { id: entry.attachmentId, kind, version, name: source.name }
}

export function predictionAttachments(sessionId: string, messages: Visible) {
  return candidates(sessionId, messages).flatMap(entry => describe(entry) ?? [])
}

export function permittedMediaTransfer(kind: ReviewAttachment['kind'], request: ReviewMedia, route?: string) {
  if (kind === 'image' && request.whole && request.start === undefined) return '原图'
  if (kind !== 'image' && route === 'google') {
    if (request.whole) return '完整原文件'
    if (request.start !== undefined && request.end !== undefined) return '本机截取片段'
  }
  throw new Error('当前预测渠道不支持此媒体范围。未发送附件。')
}

export async function readReviewMedia(input: {
  sessionId: string; messages: Visible; media: ReviewMedia; signal: AbortSignal
  provider: ProviderConfig; config: AppConfig; assertCurrent(): void
}) {
  const { sessionId, messages, media, signal, provider } = input
  const find = () => candidates(sessionId, messages).find(entry => entry.attachmentId === media.id && describe(entry)?.version === media.version)
  input.assertCurrent()
  const entry = find()
  if (!entry) throw new Error('附件已变更或不在本次可见对话内。')
  const lease = Object.freeze({ sessionId, media })
  issuer.issue(lease)
  const check = () => {
    signal.throwIfAborted()
    input.assertCurrent()
    if (!issuer.current(lease, signal, () => !!find())) throw new Error('prediction_stale')
  }
  try {
    const selected = describe(entry)!
    const path = createChatAttachmentReadAddress(media.id)
    const transport = previewDirectModelRoute(provider.provider, provider.model, input.config.providers[provider.provider])
    const route = transport && resolveMediaReadRoute({ ...transport, baseUrl: provider.baseUrl, protocolAdapterId: provider.protocolAdapterId })
    const transfer = permittedMediaTransfer(selected.kind, media, route)
    let part: HarnessContentPart | undefined
    if (entry.kind === 'image') {
      const support = resolveProviderPromptImageSupport({ enabled: true, provider: provider.provider, model: provider.model,
        endpoint: provider.baseUrl, capabilityOverride: provider.visionCapabilityOverride, mediaTypesOverride: provider.visionMediaTypesOverride })
      const original = readSessionImageAttachmentBytes(sessionId, path)
      if (original.messageId !== entry.messageId) throw new Error('prediction_stale')
      const sidecar = await createDecodedProviderImageSidecar(original.bytes)
      try {
        const image = takeProviderImageSidecarRuntimePromptImage(sidecar)
        if (!image || !support.mediaTypes?.includes(image.mediaType) || entry.image.sha256 && image.sha256 !== entry.image.sha256)
          throw new Error('图片格式或版本不适用于当前渠道。')
        part = projectRuntimeImagePart(image)
      } finally { sidecar.dispose() }
    } else if (route === 'google' && entry.file.storedFile) {
      const { storedFile, name, mimeType } = entry.file
      const result = await projectHbsHarnessMediaRead({ route, storedFile, signal, name, path, mimeType,
        args: { path, ...(media.start !== undefined && { start_sec: media.start, end_sec: media.end! }) } })
      check()
      if (media.whole) {
        part = result.content?.find(item => item.type === 'file')
      } else {
        // The native slice contract transmits the original. Replace it with an independent, local clip.
        const original = await openChatStoredFile(storedFile)
        try {
          const video = selected.kind === 'video'
          const clip = await decodeLocalMedia('ffmpeg', ['-i', original.absolutePath, '-ss', String(media.start),
            '-t', String(media.end! - media.start!), '-map_metadata', '-1', '-sn', '-dn',
            ...video ? ['-map','0:v:0','-map','0:a:0?', '-c:v','libvpx-vp9','-c:a','libopus','-f','webm']
              : ['-map','0:a:0','-ac','1','-ar','16000','-f','wav'], 'pipe:1'], signal)
          await original.verify()
          part = { type: 'file', name: video ? 'clip.webm' : 'clip.wav',
            source: { type: 'base64', mediaType: video ? 'video/webm' : 'audio/wav', data: clip.toString('base64') } }
        } finally { await original.handle.close() }
      }
    }
    check()
    if (!part) throw new Error('无法验证本次媒体读取，未发送附件。')
    return { part, transfer, version: media.version }
  } finally { issuer.revoke(lease) }
}
