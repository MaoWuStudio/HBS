// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessContentPart,
  HarnessFilePart,
  HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { parseHbsStoredFileContentUrl } from '@shared/providers/googleMultimodalFiles'
import { readChatAttachmentBytes } from '../../persistence/chat-stored-file'
import { readSessionFileAttachment } from '../../persistence/database/session-file-attachments'

const PDF_MEDIA_TYPE = 'application/pdf'

type UrlHarnessFilePart = HarnessFilePart & Readonly<{
  source: Extract<HarnessFilePart['source'], { type: 'url' }>
}>

function isHostBackedPdfFilePart(part: HarnessContentPart): part is UrlHarnessFilePart {
  if (part.type !== 'file') return false
  if (part.source.mediaType.trim().toLowerCase() !== PDF_MEDIA_TYPE) return false
  if (part.source.type !== 'url') return false
  const url = part.source.url.trim()
  return Boolean(parseHbsStoredFileContentUrl(url) || isChatAttachmentReadAddress(url))
}

async function resolvePdfFilePart(
  part: Readonly<HarnessFilePart>,
  sessionId: string,
  signal: AbortSignal,
): Promise<HarnessContentPart> {
  if (part.source.type !== 'url') return part
  const url = part.source.url.trim()
  try {
    signal.throwIfAborted()
    const storedRef = parseHbsStoredFileContentUrl(url)
    let bytes: Buffer | undefined
    if (storedRef) {
      bytes = await readChatAttachmentBytes({ content: '', storedFile: storedRef })
    } else if (isChatAttachmentReadAddress(url)) {
      const attachment = readSessionFileAttachment(sessionId, url)
      if (!attachment) return part
      bytes = await readChatAttachmentBytes(attachment)
    } else {
      return part
    }
    signal.throwIfAborted()
    if (!bytes || bytes.byteLength === 0) return part
    return Object.freeze({
      ...part,
      source: Object.freeze({
        type: 'base64' as const,
        mediaType: PDF_MEDIA_TYPE,
        data: bytes.toString('base64'),
      }),
    })
  } catch (error) {
    if (signal.aborted) throw error
    // Preserve the portable part so synchronous projection falls back gracefully.
    return part
  }
}

/**
 * Resolve host-backed PDF attachments (`hongbaoshu://` or session attachment
 * read addresses) to base64 before synchronous Messages or Responses projection.
 * Only user, tool, and external context parts are eligible (API 2026-10-21
 * forbids document blocks in assistant turns).
 */
export async function resolveHarnessRequestPdfFiles(
  request: Readonly<HarnessModelRequest>,
  signal: AbortSignal,
): Promise<HarnessModelRequest> {
  const hasHostPdf = (parts: readonly HarnessContentPart[]) => parts.some(isHostBackedPdfFilePart)
  const needsMessageResolution = request.messages.some(
    message => message.role !== 'assistant' && message.role !== 'system' && hasHostPdf(message.content),
  )
  const needsContextResolution = request.context.some(entry => hasHostPdf(entry.content))
  if (!needsMessageResolution && !needsContextResolution) return request

  const resolveParts = async (parts: readonly HarnessContentPart[]) => {
    let changed = false
    const next: HarnessContentPart[] = []
    for (const part of parts) {
      if (!isHostBackedPdfFilePart(part)) {
        next.push(part)
        continue
      }
      const resolved = await resolvePdfFilePart(part, request.sessionId, signal)
      if (resolved !== part) changed = true
      next.push(resolved)
    }
    return changed ? Object.freeze(next) : parts
  }

  let changed = false
  const messages = needsMessageResolution
    ? await Promise.all(request.messages.map(async (message) => {
        if (message.role === 'assistant' || message.role === 'system' || !hasHostPdf(message.content)) {
          return message
        }
        const content = await resolveParts(message.content)
        if (content !== message.content) changed = true
        return content === message.content ? message : Object.freeze({ ...message, content })
      }))
    : request.messages

  const context = needsContextResolution
    ? await Promise.all(request.context.map(async (entry) => {
        if (!hasHostPdf(entry.content)) return entry
        const content = await resolveParts(entry.content)
        if (content !== entry.content) changed = true
        return content === entry.content ? entry : Object.freeze({ ...entry, content })
      }))
    : request.context

  if (!changed) return request
  return Object.freeze({
    ...request,
    messages: Object.freeze(messages),
    context: Object.freeze(context),
  })
}

/**
 * Overlay pre-resolved host-backed PDF parts onto a resized-image candidate
 * without repeating disk I/O or discarding the candidate's resized images.
 */
export function applyResolvedPdfFiles(
  candidate: Readonly<HarnessModelRequest>,
  original: Readonly<HarnessModelRequest>,
  resolved: Readonly<HarnessModelRequest>,
): HarnessModelRequest {
  if (resolved === original) return candidate
  if (candidate === original) return resolved
  const byPart = new Map<HarnessContentPart, HarnessContentPart>()
  const byUrl = new Map<string, string>()
  const collect = (
    origParts: readonly HarnessContentPart[],
    resParts: readonly HarnessContentPart[],
  ) => {
    const len = Math.min(origParts.length, resParts.length)
    for (let i = 0; i < len; i += 1) {
      const origPart = origParts[i]!
      const resPart = resParts[i]!
      if (
        origPart !== resPart
        && isHostBackedPdfFilePart(origPart)
        && resPart.type === 'file'
        && resPart.source.type === 'base64'
      ) {
        byPart.set(origPart, resPart)
        byUrl.set(origPart.source.url.trim(), resPart.source.data)
      }
    }
  }
  for (let i = 0; i < Math.min(original.messages.length, resolved.messages.length); i += 1) {
    const origMessage = original.messages[i]!
    const resMessage = resolved.messages[i]!
    if (origMessage.content !== resMessage.content) {
      collect(origMessage.content, resMessage.content)
    }
  }
  for (let i = 0; i < Math.min(original.context.length, resolved.context.length); i += 1) {
    const origEntry = original.context[i]!
    const resEntry = resolved.context[i]!
    if (origEntry.content !== resEntry.content) {
      collect(origEntry.content, resEntry.content)
    }
  }
  if (byPart.size === 0) return candidate
  const applyParts = (parts: readonly HarnessContentPart[]) => {
    let changed = false
    const next = parts.map((part) => {
      const direct = byPart.get(part)
      if (direct) {
        changed = true
        return direct
      }
      if (isHostBackedPdfFilePart(part)) {
        const data = byUrl.get(part.source.url.trim())
        if (data) {
          changed = true
          return Object.freeze({
            ...part,
            source: Object.freeze({
              type: 'base64' as const,
              mediaType: PDF_MEDIA_TYPE,
              data,
            }),
          })
        }
      }
      return part
    })
    return changed ? Object.freeze(next) : parts
  }
  let changed = false
  const messages = candidate.messages.map((message) => {
    if (message.role === 'assistant' || message.role === 'system') return message
    const content = applyParts(message.content)
    if (content === message.content) return message
    changed = true
    return Object.freeze({ ...message, content })
  })
  const context = candidate.context.map((entry) => {
    const content = applyParts(entry.content)
    if (content === entry.content) return entry
    changed = true
    return Object.freeze({ ...entry, content })
  })
  if (!changed) return candidate
  return Object.freeze({
    ...candidate,
    messages: Object.freeze(messages),
    context: Object.freeze(context),
  })
}
