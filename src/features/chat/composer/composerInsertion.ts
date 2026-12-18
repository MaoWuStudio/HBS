// SPDX-License-Identifier: MPL-2.0
import type { ChatAttachment } from '@shared/chat/workbenchMessageProtocol'
import type { ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import type { AssetStoreScope } from '@shared/assets/assetContracts'
import type { ImageAnnotationTool } from '../attachments/imageAnnotationOps'

export type ComposerInsertion =
  | { kind: 'text'; text: string }
  | { kind: 'quote'; quote: ChatUserTurnDraftQuote; defaultText?: string }
  | { kind: 'attachment'; attachment: ChatAttachment; openImageEditor?: { readonly tool?: ImageAnnotationTool | undefined } }
  | { kind: 'canvas-selection'; attachments: readonly (ChatAttachment & { readonly canvasSelectionId: string })[] }
  | { kind: 'annotation'; quote: ChatUserTurnDraftQuote; attachments: readonly ChatAttachment[]; mode: 'attach' | 'update'; readonly fixed?: boolean }
  | { kind: 'skill'; skillId: string; scope?: AssetStoreScope }

export type ComposerInsertionTarget = { scope: 'main' | 'side'; sessionId?: string | null }
const targetKey = (target?: ComposerInsertionTarget) => target?.scope === 'side'
  ? `side:${target.sessionId ?? ''}`
  : target?.sessionId ? `main:${target.sessionId}` : target?.sessionId === null ? 'main:new' : 'main'

/** Pending UI insertions survive navigation; each destination owns its own queue. */
const pending = new Map<string, ComposerInsertion[]>()
const receivers = new Map<string, (insertion: ComposerInsertion) => void>()
// Derived destinations survive surface remounts; source annotations remain Host-owned.
const annotationDestinations = new Map<string, Map<string, ComposerInsertionTarget | undefined>>()
const annotationKey = (quote: ChatUserTurnDraftQuote) => JSON.stringify([quote.source, quote.annotation?.id])

export function deliverToMountedComposer(insertion:ComposerInsertion,target:ComposerInsertionTarget){
  const accept=receivers.get(targetKey(target))
  if(!accept)return false
  accept(insertion)
  return true
}

export function insertIntoComposer(text: string) {
  if (!text) return
  insertComposerReference({ kind: 'text', text })
}

export function insertComposerReference(insertion: ComposerInsertion, target?: ComposerInsertionTarget) {
  const key = targetKey(target)
  if (insertion.kind === 'annotation' && insertion.mode === 'attach' && !insertion.fixed) {
    const source = annotationKey(insertion.quote)
    const destinations = annotationDestinations.get(source) ?? new Map()
    destinations.set(key, target)
    annotationDestinations.set(source, destinations)
  }
  const receiver = receivers.get(key)
  if (receiver) { receiver(insertion); return 'delivered' as const }
  pending.set(key, [...pending.get(key) ?? [], insertion])
  return 'queued' as const
}

/** Update only drafts that explicitly received this source, never the currently selected conversation. */
export function updateComposerAnnotation(quote: ChatUserTurnDraftQuote, attachments: readonly ChatAttachment[]) {
  for (const target of annotationDestinations.get(annotationKey(quote))?.values() ?? []) {
    insertComposerReference({ kind: 'annotation', quote, attachments, mode: 'update' }, target)
  }
}

export function receiveComposerInsertions(accept: (insertion: ComposerInsertion) => void, target?: ComposerInsertionTarget) {
  const key = targetKey(target)
  receivers.set(key, accept)
  const queued = pending.get(key) ?? []
  pending.delete(key)
  for (const insertion of queued) accept(insertion)
  return () => { if (receivers.get(key) === accept) receivers.delete(key) }
}
