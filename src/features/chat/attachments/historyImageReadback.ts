// SPDX-License-Identifier: MPL-2.0
import { createContext, useContext, useEffect, useState } from 'react'
import type { SessionImagePreview } from '@shared/chat/rendererMessagePage'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import type { ChatAttachment } from '@shared/chat/workbenchMessageProtocol'

export interface ToolCallImageOwnerEntry {
  readonly messageId: string
  readonly imageCallOrdinal: number
  readonly hasMultipleRevisionsForTarget?: boolean
  readonly liveUnpersisted?: boolean
}

export const ToolCallImageOwnerContext = createContext<ReadonlyMap<string, ToolCallImageOwnerEntry> | null>(null)

export function useToolCallImageOwners(): ReadonlyMap<string, ToolCallImageOwnerEntry> | null {
  return useContext(ToolCallImageOwnerContext)
}

export type CachedAssistantToolImagePreview = Pick<SessionImagePreview, 'src' | 'thumbnailSrc' | 'byteLength' | 'mimeType' | 'width' | 'height'>
export type HistoryImageAttachment = ChatAttachment & { historyPreview?: CachedAssistantToolImagePreview }

export function historyImageCrossOrigin(src: string | undefined): 'anonymous' | undefined {
  if (src && /\/session-image-(?:thumbnail|original)$/u.test(src) && parseWorkbenchMediaUrl(src)) return 'anonymous'
  return undefined
}

const edits = new Map<string, Promise<ChatAttachment[]>>()
// Only descriptors and capability URLs live here. Full attachment bytes are edit-only.
const previews = new BoundedLruMap<string, SessionImagePreview[]>(2048)
const pending = new Map<string, { version?: string; request: Promise<SessionImagePreview[]> }>()
let previewBridge: Window['workbench'] | undefined

function ensurePreviewBridge() {
  const bridge = typeof window !== 'undefined' ? window.workbench : undefined
  if (previewBridge !== bridge) {
    edits.clear()
    previews.clear()
    pending.clear()
    previewBridge = bridge
  }
  return bridge
}

function readPreviews(sessionId: string, messageId: string, expected?: { version: string; matches: (items: SessionImagePreview[]) => boolean }) {
  const bridge = ensurePreviewBridge()
  const key = messageReadbackKey(sessionId, messageId)
  const existing = pending.get(key)
  if (existing && (!expected || existing.version === expected.version)) return existing.request
  const cached = previews.get(key)
  if (cached && (!expected || expected.matches(cached))) return Promise.resolve(cached)
  if (!bridge?.readHistoryImagePreviews) return Promise.reject(new Error('历史图片读取不可用'))
  const request = bridge.readHistoryImagePreviews({ sessionId, messageId }).then(items => {
    if (bridge === previewBridge && pending.get(key)?.request === request) {
      // A live tool message may acquire its first durable attachment after this read.
      previews.delete(key)
      if (items.length) previews.set(key, items)
    }
    return items
  }).finally(() => { if (pending.get(key)?.request === request) pending.delete(key) })
  pending.set(key, { version: expected?.version, request })
  return request
}

function readbackKey(sessionId: string, messageId: string, attachments?: readonly ChatAttachment[]) {
  if (!sessionId || !attachments?.some(item => item.imageReadbackDigest)) return undefined
  return JSON.stringify([sessionId, messageId, attachments.map(item => [item.type, item.name, item.imageReadbackDigest])])
}

function messageReadbackKey(sessionId: string, messageId: string): string {
  return JSON.stringify([sessionId, messageId])
}

function toolCallReadbackKey(sessionId: string, toolCallId: string): string {
  return JSON.stringify([sessionId, 'tool-call', toolCallId])
}

function readToolCallPreviews(sessionId: string, messageId: string, toolCallId: string) {
  const bridge = ensurePreviewBridge()
  const key = toolCallReadbackKey(sessionId, toolCallId)
  const existing = pending.get(key)
  if (existing) return existing.request
  const cached = previews.get(key)
  if (cached) return Promise.resolve(cached)
  if (!bridge?.readHistoryImagePreviews) return Promise.reject(new Error('历史图片读取不可用'))
  const request = bridge.readHistoryImagePreviews({ sessionId, messageId, toolCallId }).then(items => {
    if (bridge === previewBridge && pending.get(key)?.request === request) {
      previews.delete(key)
      if (items.length) previews.set(key, items)
    }
    return items
  }).finally(() => { if (pending.get(key)?.request === request) pending.delete(key) })
  pending.set(key, { request })
  return request
}

interface ToolImageRequest {
  readonly sessionId?: string | undefined
  readonly messageId?: string | undefined
  readonly toolCallId?: string | undefined
  readonly liveUnpersisted?: boolean | undefined
  readonly expectedRevision?: string | undefined
  readonly expectedByteLength?: number | undefined
  readonly fallbackIndex?: number | undefined
}

function selectMatchingImage(items: readonly SessionImagePreview[], request: ToolImageRequest) {
  const digest = request.expectedRevision?.trim().toLowerCase()
  const exact = digest && items.find(item => item.digest === digest)
  if (exact) return exact
  const indexed = request.fallbackIndex === undefined ? undefined : items[request.fallbackIndex]
  if (request.expectedByteLength && indexed?.byteLength !== request.expectedByteLength) {
    const bySize = items.find(item => item.byteLength === request.expectedByteLength)
    if (bySize) return bySize
  }
  return indexed ?? (request.fallbackIndex === undefined && request.expectedByteLength === undefined && items.length === 1 ? items[0] : undefined)
}

export function getCachedAssistantToolImagePreview(input: ToolImageRequest): CachedAssistantToolImagePreview | undefined {
  ensurePreviewBridge()
  if (!input.sessionId || !input.messageId) return undefined
  if (!input.liveUnpersisted) {
    const items = previews.get(messageReadbackKey(input.sessionId, input.messageId))
    const matched = items && selectMatchingImage(items, input)
    if (matched) return matched
  }
  if (input.toolCallId) {
    const toolItems = previews.get(toolCallReadbackKey(input.sessionId, input.toolCallId))
    if (toolItems) return selectMatchingImage(toolItems, { ...input, fallbackIndex: 0 })
  }
  return undefined
}

export async function readAssistantToolImagePreview(input: ToolImageRequest): Promise<CachedAssistantToolImagePreview | null> {
  if (!input.sessionId || !input.messageId) return null
  try {
    if (!input.liveUnpersisted) {
      const items = await readPreviews(input.sessionId, input.messageId)
      const matched = selectMatchingImage(items, input)
      if (matched) return matched
    }
    if (input.toolCallId) {
      const toolItems = await readToolCallPreviews(input.sessionId, input.messageId, input.toolCallId)
      return selectMatchingImage(toolItems, { ...input, fallbackIndex: 0 }) ?? null
    }
    return null
  } catch { return null }
}

export async function readToolCallHistoryImagePreviews(input: {
  readonly sessionId?: string | undefined
  readonly messageId?: string | undefined
  readonly toolCallId?: string | undefined
}): Promise<SessionImagePreview[]> {
  if (!input.sessionId || !input.messageId || !input.toolCallId) return []
  try {
    return await readToolCallPreviews(input.sessionId, input.messageId, input.toolCallId)
  } catch { return [] }
}

export function resetHistoryImageReadbackCacheForTests(): void {
  edits.clear()
  pending.clear()
  previews.clear()
}

function readOriginalsForEdit(sessionId: string, messageId: string, key: string) {
  const loader = ensurePreviewBridge()?.loadMessagePage
  const existing = edits.get(key)
  if (existing) return existing
  if (!loader) return Promise.reject(new Error('历史图片读取不可用'))
  const read = loader({ sessionId, aroundMessageId: messageId, limit: 1, includeAssistantImageContent: true }).then(page => {
    const items = page.messages.find(item => item.id === messageId)?.attachments
    if (!items) throw new Error('历史图片读取失败')
    return items
  }).finally(() => { if (edits.get(key) === read) edits.delete(key) })
  edits.set(key, read)
  return read
}

export async function readHistoryAttachmentsForEdit(sessionId: string, messageId: string, attachments?: ChatAttachment[]) {
  const key = readbackKey(sessionId, messageId, attachments)
  if (!key || !attachments) return attachments
  const complete = await readOriginalsForEdit(sessionId, messageId, key)
  if (complete.length !== attachments.length || attachments.some((item, index) =>
    item.name !== complete[index]?.name || item.type !== complete[index]?.type || item.imageReadbackDigest && !complete[index]?.content)) {
    throw new Error('无法恢复此消息的原始附件')
  }
  for (const [index, item] of attachments.entries()) {
    if (!item.imageReadbackDigest) continue
    const digest = await crypto.subtle.digest('SHA-256', Uint8Array.fromBase64(complete[index]!.content!))
    if (new Uint8Array(digest).toHex() !== item.imageReadbackDigest) throw new Error('此消息的图片已更改，请重新打开编辑')
  }
  return attachments.map((item, index) => item.imageReadbackDigest ? { ...item, content: complete[index]!.content } : item)
}

export function useHistoryImageAttachments(sessionId: string, messageId: string, attachments?: ChatAttachment[]): HistoryImageAttachment[] | undefined {
  const key = readbackKey(sessionId, messageId, attachments)
  const bridge = ensurePreviewBridge()
  const [loaded, setLoaded] = useState<{ key: string; bridge: typeof bridge; items: SessionImagePreview[] }>()
  useEffect(() => {
    if (!key || !attachments) return
    let current = true
    // A message can be rewritten under the same ID. Authorize the exact descriptors of this version.
    void readPreviews(sessionId, messageId, { version: key, matches: items =>
      attachments.every((item, index) => !item.imageReadbackDigest || items.some(image =>
        image.index === index && image.digest === item.imageReadbackDigest && image.name === item.name)) }).then(items => {
      if (current) setLoaded(previous => previous?.key === key && previous.bridge === bridge && previous.items === items ? previous : { key, bridge, items })
    }).catch(() => { /* Keep the attachment descriptors visible if readback fails. */ })
    return () => { current = false }
  }, [sessionId, messageId, key, attachments, bridge])
  if (!key || !attachments) return attachments
  const images = loaded?.key === key && loaded.bridge === bridge ? loaded.items : previews.get(messageReadbackKey(sessionId, messageId))
  if (!images) return attachments
  return attachments.map((item, index) => {
    const preview = images.find(image => image.index === index && image.digest === item.imageReadbackDigest && image.name === item.name)
    return preview ? { ...item, historyPreview: preview } : item
  })
}
