// SPDX-License-Identifier: MPL-2.0
import type { PendingAttachment } from '@/app/workbenchStoreTypes'
import type { ChatComposerAttachmentExportItem } from '@shared/workspace/chatStoredAttachmentPreview'
import type { ComposerQuote } from '../history/useChatHistoryRewindDraft'
import { resolveSafeChatImagePreview } from '../attachments/chatImagePreview'
import { decodePastedTextAttachment, isPastedTextAttachment } from './composerPastedText'

export type ComposerActionableItem =
  | { readonly kind: 'attachment'; readonly attachment: PendingAttachment }
  | { readonly kind: 'quote'; readonly quote: ComposerQuote }

export interface StoredComposerClipboardBundle {
  readonly token: string
  readonly attachments: readonly Omit<PendingAttachment, 'id'>[]
  readonly quotes: readonly Omit<ComposerQuote, 'id' | 'createdAt'>[]
}

const MAX_STASHED_BUNDLES = 8
const clipboardStash = new Map<string, StoredComposerClipboardBundle>()

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
}

export function writeComposerClipboardBundle(items: readonly ComposerActionableItem[]): StoredComposerClipboardBundle {
  const token = crypto.randomUUID()
  const attachments: Omit<PendingAttachment, 'id'>[] = []
  const quotes: Omit<ComposerQuote, 'id' | 'createdAt'>[] = []
  for (const item of items) {
    if (item.kind === 'attachment') {
      const { id: _id, ...rest } = item.attachment
      attachments.push({
        ...rest,
        ...(rest.annotationIds ? { annotationIds: [...rest.annotationIds] } : {}),
      })
    } else {
      const { id: _id, createdAt: _createdAt, ...rest } = item.quote
      quotes.push({ ...rest })
    }
  }
  const bundle: StoredComposerClipboardBundle = Object.freeze({
    token,
    attachments: Object.freeze(attachments),
    quotes: Object.freeze(quotes),
  })
  clipboardStash.set(token, bundle)
  while (clipboardStash.size > MAX_STASHED_BUNDLES) {
    const oldest = clipboardStash.keys().next().value
    if (oldest !== undefined) clipboardStash.delete(oldest)
    else break
  }
  return bundle
}

export function readComposerClipboardBundleFromHtml(html: string | null | undefined): StoredComposerClipboardBundle | null {
  if (!html || !html.includes('data-hbs-clipboard-bundle=')) return null
  const match = /data-hbs-clipboard-bundle="([0-9a-fA-F-]{36})"/u.exec(html)
  if (!match?.[1]) return null
  return clipboardStash.get(match[1]) ?? null
}

export function clearComposerClipboardBundlesForTest(): void {
  clipboardStash.clear()
}

function decodeInlineText(attachment: PendingAttachment): string | null {
  if (isPastedTextAttachment(attachment)) {
    return decodePastedTextAttachment(attachment)
  }
  if (
    attachment.content === undefined
    || attachment.storedFile
    || (
      !/^(?:text\/|application\/(?:json|javascript|xml)|image\/svg\+xml)/iu.test(attachment.mimeType ?? '')
      && !/\.(?:txt|md|json|[cm]?[jt]sx?|py|rs|go|css|html|csv|ya?ml|toml|xml|svg|sh|ps1|sql|log)$/iu.test(attachment.name)
    )
  ) {
    return null
  }
  try {
    const bytes = Uint8Array.fromBase64(attachment.content)
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function base64ToPngOrMimeBlob(base64: string, mimeType: string): Blob {
  const bytes = Uint8Array.fromBase64(base64)
  return new Blob([bytes], { type: mimeType || 'application/octet-stream' })
}

async function convertImageSrcToPngBlob(src: string): Promise<Blob | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null
  return await new Promise<Blob | null>((resolve) => {
    const img = new Image()
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth || 1
        canvas.height = img.naturalHeight || 1
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          resolve(null)
          return
        }
        ctx.drawImage(img, 0, 0)
        canvas.toBlob((blob) => resolve(blob), 'image/png')
      } catch {
        resolve(null)
      }
    }
    img.onerror = () => resolve(null)
    img.src = src
  })
}

export async function copyComposerItemsToClipboard(
  items: readonly ComposerActionableItem[],
  deps: {
    readonly addToast: (toast: { type: 'success' | 'info' | 'warning' | 'error'; message: string }) => void
    readonly uiText: (key: string, params?: Record<string, string | number>) => string
  },
): Promise<boolean> {
  if (items.length === 0) return false
  const bundle = writeComposerClipboardBundle(items)
  const textSegments: string[] = []
  const htmlSegments: string[] = []
  let firstImageAttachment: PendingAttachment | undefined

  for (const item of items) {
    if (item.kind === 'quote') {
      const snippet = item.quote.annotation?.note
        ? `${item.quote.text}\n${item.quote.annotation.note}`
        : item.quote.text
      textSegments.push(snippet)
      htmlSegments.push(`<pre>${escapeHtml(snippet)}</pre>`)
      continue
    }
    const att = item.attachment
    if (att.type === 'image') {
      if (!firstImageAttachment) firstImageAttachment = att
      const previewUrl = resolveSafeChatImagePreview(att)
      if (previewUrl) {
        htmlSegments.push(`<img src="${escapeHtml(previewUrl)}" alt="${escapeHtml(att.name)}" />`)
      } else {
        htmlSegments.push(`<span>${escapeHtml(att.name)}</span>`)
      }
      if (items.length > 1) textSegments.push(att.name)
      continue
    }
    const inlineText = decodeInlineText(att)
    if (inlineText !== null) {
      textSegments.push(items.length > 1 ? `// ${att.name}\n${inlineText}` : inlineText)
      htmlSegments.push(`<pre data-filename="${escapeHtml(att.name)}">${escapeHtml(inlineText)}</pre>`)
    } else {
      textSegments.push(att.name)
      htmlSegments.push(`<span>${escapeHtml(att.name)}</span>`)
    }
  }

  const combinedText = textSegments.join('\n\n')
  const combinedHtml = `<div data-hbs-clipboard-bundle="${bundle.token}">${htmlSegments.join('')}</div>`

  try {
    if (typeof window !== 'undefined' && typeof window.workbench?.copyChatAttachmentsToClipboard === 'function') {
      await window.workbench.copyChatAttachmentsToClipboard({
        ...(combinedText ? { text: combinedText } : {}),
        html: combinedHtml,
        ...(firstImageAttachment?.storedFile
          ? { imageStoredFile: firstImageAttachment.storedFile }
          : firstImageAttachment?.content
            ? { imageBase64: firstImageAttachment.content }
            : {}),
      })
    } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
      if (firstImageAttachment && typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
        const previewSrc = resolveSafeChatImagePreview(firstImageAttachment)
        const pngBlob = firstImageAttachment.mimeType === 'image/png' && firstImageAttachment.content
          ? base64ToPngOrMimeBlob(firstImageAttachment.content, 'image/png')
          : previewSrc
            ? await convertImageSrcToPngBlob(previewSrc)
            : null
        const clipboardRecord: Record<string, Blob> = {
          'text/html': new Blob([combinedHtml], { type: 'text/html' }),
        }
        if (combinedText) {
          clipboardRecord['text/plain'] = new Blob([combinedText], { type: 'text/plain' })
        }
        if (pngBlob) {
          clipboardRecord['image/png'] = pngBlob
        }
        await navigator.clipboard.write([new ClipboardItem(clipboardRecord)])
      } else if (typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([combinedHtml], { type: 'text/html' }),
            'text/plain': new Blob([combinedText || items.map((entry) => entry.kind === 'attachment' ? entry.attachment.name : entry.quote.text).join('\n')], { type: 'text/plain' }),
          }),
        ])
      } else if (typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(combinedText || items.map((entry) => entry.kind === 'attachment' ? entry.attachment.name : entry.quote.text).join('\n'))
      }
    }

    const message = items.length === 1
      ? (items[0]!.kind === 'attachment' && items[0]!.attachment.type === 'image'
          ? deps.uiText('已复制图片')
          : deps.uiText('已复制附件'))
      : deps.uiText('已复制 {{count}} 项附件', { count: items.length })
    deps.addToast({ type: 'success', message })
    return true
  } catch (error) {
    deps.addToast({
      type: 'warning',
      message: error instanceof Error ? error.message : deps.uiText('无法复制到剪贴板'),
    })
    return false
  }
}

function sanitizeQuoteFileName(quote: ComposerQuote, index: number): string {
  const firstLine = (quote.sourceLabel || quote.text.split(/\r?\n/u)[0] || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
    .trim()
    .slice(0, 32)
    .replace(/[. ]+$/u, '')
  return `${firstLine || `selection-${index + 1}`}.txt`
}

export async function saveComposerItemsToDisk(
  items: readonly ComposerActionableItem[],
  deps: {
    readonly addToast: (toast: { type: 'success' | 'info' | 'warning' | 'error'; message: string }) => void
    readonly uiText: (key: string, params?: Record<string, string | number>) => string
  },
): Promise<boolean> {
  const exportItems: ChatComposerAttachmentExportItem[] = []
  items.forEach((item, index) => {
    if (item.kind === 'quote') {
      const body = item.quote.annotation?.note
        ? `${item.quote.text}\n\n---\n${item.quote.annotation.note}`
        : item.quote.text
      exportItems.push({ kind: 'text', name: sanitizeQuoteFileName(item.quote, index), textContent: body })
      return
    }
    const att = item.attachment
    if (att.storedFile) {
      exportItems.push({ kind: 'stored', name: att.name, storedFile: att.storedFile })
    } else if (isPastedTextAttachment(att)) {
      exportItems.push({ kind: 'text', name: att.name, textContent: decodePastedTextAttachment(att) ?? '' })
    } else if (att.content !== undefined) {
      exportItems.push({ kind: 'base64', name: att.name, base64Content: att.content })
    }
  })

  if (exportItems.length === 0) return false

  try {
    if (typeof window !== 'undefined' && typeof window.workbench?.exportChatAttachments === 'function') {
      const saved = await window.workbench.exportChatAttachments(exportItems)
      if (!saved) return false
      deps.addToast({
        type: 'success',
        message: saved.savedCount === 1
          ? deps.uiText('已保存附件')
          : deps.uiText('已保存 {{count}} 项附件', { count: saved.savedCount }),
      })
      return true
    }

    if (typeof document !== 'undefined') {
      for (const item of exportItems) {
        if (item.kind === 'stored') continue
        const blob = item.kind === 'text'
          ? new Blob([item.textContent], { type: 'text/plain;charset=utf-8' })
          : base64ToPngOrMimeBlob(item.base64Content, 'application/octet-stream')
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = item.name
        document.body.append(link)
        link.click()
        link.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      return true
    }
    return false
  } catch (error) {
    deps.addToast({
      type: 'error',
      message: error instanceof Error ? error.message : deps.uiText('保存附件失败'),
    })
    return false
  }
}

export function moveArrayItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex === toIndex
    || fromIndex < 0
    || toIndex < 0
    || fromIndex >= items.length
    || toIndex >= items.length
  ) {
    return [...items]
  }
  const next = [...items]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved!)
  return next
}

/**
 * Replaces the relative order of a subset of items (e.g. all visible images or
 * all visible files) within `allItems` while keeping non-subset items (such as
 * annotation-bound pin attachments) in their exact positions.
 */
export function reorderSubsetByIds<T extends { readonly id: string }>(
  allItems: readonly T[],
  orderedSubsetIds: readonly string[],
): T[] {
  if (orderedSubsetIds.length <= 1) return [...allItems]
  const subsetSet = new Set(orderedSubsetIds)
  const byId = new Map<string, T>()
  for (const item of allItems) {
    if (subsetSet.has(item.id)) byId.set(item.id, item)
  }
  const orderedSubset = orderedSubsetIds
    .map((id) => byId.get(id))
    .filter((item): item is T => Boolean(item))
  if (orderedSubset.length <= 1) return [...allItems]
  let cursor = 0
  return allItems.map((item) => {
    if (!subsetSet.has(item.id)) return item
    const replacement = orderedSubset[cursor]
    cursor += 1
    return replacement ?? item
  })
}
