// SPDX-License-Identifier: MPL-2.0
import { projectChatWebReferenceUrl } from '@shared/chat/chatReferenceSource'
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import type { ChatAttachment } from '@shared/chat/workbenchMessageProtocol'
import { historyImageCrossOrigin } from '../attachments/historyImageReadback'

export const HBS_COMPOSER_REFERENCE_MIME = 'application/x-hbs-composer-reference'
export const HBS_FILESYSTEM_PATHS_MIME = 'application/x-hbs-filesystem-paths'
export const LEGACY_FILE_EXPLORER_PATHS_MIME = 'application/x-hongbaoshu-file-paths'

export type ComposerDropReferenceItem =
  | { kind: 'workspace-entry'; workspacePath: string; relativePath: string; isFolder?: boolean }
  | { kind: 'attachment'; attachment: ChatAttachment }
  | { kind: 'history-image'; attachment: ChatAttachment; originalSrc: string }
  | { kind: 'quote'; quote: ChatUserTurnDraftQuote }
  | { kind: 'web'; url: string; title?: string; text?: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export async function readComposerHistoryImage(item: Extract<ComposerDropReferenceItem, { kind: 'history-image' }>): Promise<ChatAttachment> {
  if (!historyImageCrossOrigin(item.originalSrc) || !item.originalSrc.endsWith('/session-image-original')) throw new Error('历史图片读取不可用')
  const response = await fetch(item.originalSrc, { credentials: 'omit', redirect: 'error' })
  if (!response.ok) throw new Error('历史图片读取不可用')
  const bytes = new Uint8Array(await response.arrayBuffer())
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  if (new Uint8Array(digest).toHex() !== item.attachment.imageReadbackDigest) throw new Error('此消息的图片已更改，请重新打开')
  return { ...item.attachment, content: bytes.toBase64() }
}

export function hasComposerDropPayload(
  dataTransfer: DataTransfer | null | undefined,
  options: { allowUriList?: boolean } = {},
): boolean {
  if (!dataTransfer) return false
  if ((dataTransfer.files?.length ?? 0) > 0) return true
  const types = Array.from(dataTransfer.types ?? [])
  if (
    types.includes('Files')
    || types.includes(HBS_COMPOSER_REFERENCE_MIME)
    || types.includes(LEGACY_FILE_EXPLORER_PATHS_MIME)
  ) {
    return true
  }
  if (options.allowUriList !== false && types.includes('text/uri-list')) {
    return true
  }
  return false
}

export function writeComposerDropReferences(
  dataTransfer: DataTransfer,
  items: readonly ComposerDropReferenceItem[],
): void {
  if (!items.length) return
  dataTransfer.setData(HBS_COMPOSER_REFERENCE_MIME, JSON.stringify({ version: 1, items }))
}

function parseReferenceItem(candidate: unknown): ComposerDropReferenceItem | null {
  if (!isRecord(candidate) || typeof candidate.kind !== 'string') return null
  if (candidate.kind === 'history-image' && isRecord(candidate.attachment)) {
    const att = candidate.attachment
    if (att.type !== 'image' || typeof att.name !== 'string' || typeof att.imageReadbackDigest !== 'string'
      || !/^[a-f0-9]{64}$/u.test(att.imageReadbackDigest) || typeof candidate.originalSrc !== 'string'
      || !historyImageCrossOrigin(candidate.originalSrc) || !candidate.originalSrc.endsWith('/session-image-original')) return null
    return { kind: 'history-image', attachment: att as unknown as ChatAttachment, originalSrc: candidate.originalSrc }
  }
  if (candidate.kind === 'workspace-entry') {
    if (typeof candidate.workspacePath !== 'string' || !candidate.workspacePath.trim()) return null
    if (typeof candidate.relativePath !== 'string' || !candidate.relativePath.trim()) return null
    return {
      kind: 'workspace-entry',
      workspacePath: candidate.workspacePath,
      relativePath: candidate.relativePath.replace(/\\/gu, '/'),
      ...(typeof candidate.isFolder === 'boolean' ? { isFolder: candidate.isFolder } : {}),
    }
  }
  if (candidate.kind === 'web') {
    const url = projectChatWebReferenceUrl(candidate.url)
    if (!url) return null
    return {
      kind: 'web',
      url,
      ...(typeof candidate.title === 'string' && candidate.title.trim() ? { title: candidate.title.trim() } : {}),
      ...(typeof candidate.text === 'string' && candidate.text.trim() ? { text: candidate.text } : {}),
    }
  }
  if (candidate.kind === 'attachment' && isRecord(candidate.attachment)) {
    const att = candidate.attachment
    if ((att.type !== 'image' && att.type !== 'file') || typeof att.name !== 'string') return null
    return { kind: 'attachment', attachment: att as unknown as ChatAttachment }
  }
  if (candidate.kind === 'quote' && isRecord(candidate.quote)) {
    const quote = candidate.quote
    if (typeof quote.text !== 'string' || (quote.scope !== 'message' && quote.scope !== 'selection')) return null
    if (quote.sourceRole !== 'user' && quote.sourceRole !== 'assistant' && quote.sourceRole !== 'system') return null
    return { kind: 'quote', quote: quote as unknown as ChatUserTurnDraftQuote }
  }
  return null
}

export function readComposerDropReferences(
  dataTransfer: DataTransfer | null | undefined,
): ComposerDropReferenceItem[] {
  if (!dataTransfer) return []
  const raw = dataTransfer.getData(HBS_COMPOSER_REFERENCE_MIME)
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw)
      const list = isRecord(parsed) && Array.isArray(parsed.items) ? parsed.items : Array.isArray(parsed) ? parsed : []
      const items = list.map(parseReferenceItem).filter((item): item is ComposerDropReferenceItem => item !== null)
      if (items.length) return items
    } catch {
      // Fall through to legacy payload formats.
    }
  }
  const legacyRaw = dataTransfer.getData(LEGACY_FILE_EXPLORER_PATHS_MIME)
  if (legacyRaw) {
    try {
      const parsed: unknown = JSON.parse(legacyRaw)
      if (isRecord(parsed) && typeof parsed.workspaceKey === 'string' && parsed.workspaceKey.trim() && Array.isArray(parsed.paths)) {
        const workspacePath = parsed.workspaceKey
        return parsed.paths
          .filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim()))
          .map((relativePath) => ({
            kind: 'workspace-entry' as const,
            workspacePath,
            relativePath: relativePath.replace(/\\/gu, '/'),
          }))
      }
    } catch {
      // Ignore malformed payload.
    }
  }
  return []
}

export function readExternalDroppedUrls(
  dataTransfer: DataTransfer | null | undefined,
): Array<{ url: string }> {
  if (!dataTransfer) return []
  const uriList = dataTransfer.getData('text/uri-list')
  if (!uriList) return []
  const seen = new Set<string>()
  const urls: Array<{ url: string }> = []
  for (const line of uriList.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const normalized = projectChatWebReferenceUrl(trimmed)
    if (!normalized || !/^https?:\/\//iu.test(normalized) || seen.has(normalized)) continue
    seen.add(normalized)
    urls.push({ url: normalized })
  }
  return urls
}
