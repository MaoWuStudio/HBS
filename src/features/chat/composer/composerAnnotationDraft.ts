// SPDX-License-Identifier: MPL-2.0
import type { PendingAttachment } from '@/app/workbenchStoreTypes'
import type { ComposerInsertion } from './composerInsertion'
import type { ComposerQuote } from '../history/useChatHistoryRewindDraft'

/** A source update changes an existing unsent quote; only an explicit attach can recreate one. */
export function applyComposerAnnotation(current: readonly ComposerQuote[], files: readonly PendingAttachment[], insertion: Extract<ComposerInsertion, { kind: 'annotation' }>) {
  const id = insertion.quote.annotation?.id
  if (!id) return null
  const existing = current.find(quote => quote.annotation?.id === id)
  if (insertion.mode === 'update' && !existing) return null
  const attached = files.filter(file => file.annotationIds?.includes(id))
  const sameFile = (a: { type: string; name: string; content?: string; storedFile?: { readonly id?: string; readonly sha256?: string } }, b: { type: string; name: string; content?: string; storedFile?: { readonly id?: string; readonly sha256?: string } }) => a.type === b.type && a.name === b.name && a.content === b.content && (a.storedFile?.id ?? a.storedFile?.sha256 ?? '') === (b.storedFile?.id ?? b.storedFile?.sha256 ?? '')
  const previous = existing?.sourceAnnotationAttachments ?? attached
  const nextFiles = insertion.attachments.filter(file => insertion.mode === 'attach' || !previous.some(old => sameFile(old, file)) || attached.some(old => sameFile(old, file)))
  const quote: ComposerQuote = { ...insertion.quote, id: existing?.id ?? `quote-${crypto.randomUUID()}`, isSelection: insertion.quote.scope === 'selection', createdAt: existing?.createdAt ?? Date.now(), sourceAnnotationAttachments: insertion.attachments }
  return {
    quotes: existing ? current.map(item => item === existing ? quote : item) : [...current, quote],
    attachments: [...files.flatMap(file => {
      if (!file.annotationIds?.includes(id)) return [file]
      const annotationIds = file.annotationIds.filter(value => value !== id)
      return annotationIds.length ? [{ ...file, annotationIds }] : []
    }), ...nextFiles.map(file => ({ ...file, id: attached.find(old => sameFile(old, file))?.id ?? `attachment-${crypto.randomUUID()}`, annotationIds: [id], mimeType: file.mimeType ?? '', size: file.storedFile?.byteLength ?? (file.content ? Math.floor(file.content.length * 3 / 4) - (file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0) : 0) }))],
  }
}
