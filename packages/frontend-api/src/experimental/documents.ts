// SPDX-License-Identifier: Apache-2.0
/** Experimental D1 contract. Handles are issued by Host; paths are display data. */
import type { HbsAnnotationAttachmentDraft } from '../annotationAttachments.js'

export type HbsDocumentsErrorCode = 'invalid_input' | 'unavailable' | 'not_found' | 'forbidden' | 'conflict' | 'save_failed' | 'unsupported' | 'storage_incompatible' | 'cancelled' | 'completion_unknown'
export type HbsDocumentsResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: { code: HbsDocumentsErrorCode; message: string } }>
export interface HbsDocumentEntry {
  readonly id: string
  readonly parentId: string | null
  readonly name: string
  readonly path: string
  readonly kind: 'document' | 'folder'
  readonly trashed: boolean
}
export interface HbsDocumentRelocation extends HbsDocumentEntry {
  readonly issues?: readonly string[]
}
export interface HbsDocumentCatalog {
  readonly entries: readonly HbsDocumentEntry[]
  readonly issues: readonly Readonly<{ path: string; code: 'unreadable' }>[]
}
export interface HbsDocumentEdit {
  /** UTF-16 source offsets in the observed Markdown revision, including frontmatter. */
  readonly from: number
  readonly to: number
  readonly expectedText: string
  readonly insert: string
}
export interface HbsDocumentAnchor {
  readonly from: number
  readonly to: number
  readonly quote: string
}
export interface HbsDocumentAttachment {
  readonly id: string
  readonly blobId: string
  readonly type: 'image' | 'file'
  readonly name: string
  readonly mimeType?: string
  readonly byteLength: number
}
export type HbsDocumentAttachmentDraftRequest =
  | { action: 'begin'; documentId: string; name: string; mimeType?: string; byteLength: number }
  | { action: 'append'; id: string; offset: number; bytes: ArrayBuffer }
  | { action: 'finish' | 'discard'; id: string }
export interface HbsDocumentReferenceAttachment {
  readonly type: 'image' | 'file'
  readonly name: string
  readonly mimeType?: string
  readonly content: string
  readonly storedFile?: { readonly id: string; readonly byteLength: number; readonly sha256: `sha256:${string}` }
}
export interface HbsDocumentAnnotation {
  readonly id: string
  readonly quote: string
  /** Exact current source range; null means changed/ambiguous. Older hosts may omit it. */
  readonly anchor?: HbsDocumentAnchor | null
  readonly note: string
  readonly resolved: boolean
  readonly visibility: 'visible' | 'agent-only'
  readonly agentMode: 'hint' | 'quote' | 'on-demand'
  readonly attachments: readonly HbsDocumentAttachment[]
  readonly replies: readonly Readonly<{ id: string; note: string; attachments?: readonly HbsDocumentAttachment[] }>[]
}
export interface HbsDocumentSnapshot {
  readonly entry: HbsDocumentEntry
  readonly revision: string
  readonly savedRevision: string | null
  readonly markdown: string
  readonly dirty: boolean
  readonly externalChanged: boolean
  readonly canUndo: boolean
  readonly canRedo: boolean
  readonly annotations: readonly HbsDocumentAnnotation[]
  readonly annotationError?: string
  readonly readOnlyReason?: string
  readonly recoveredDrafts: readonly Readonly<{ id: string; markdown: string; baseRevision: string }>[]
}
export interface HbsDocumentReference {
  readonly id: string
  readonly documentId: string
  readonly workspaceId: string
  readonly revision: string
  readonly path: string
  readonly title: string
  readonly quote: string
  readonly source: Readonly<{ workspacePath: string; relativePath: string; document: Readonly<{ workspaceId: string; documentId: string; referenceId: string }> }>
  /** Captured source range. Older references may have no recorded range. */
  readonly anchor?: HbsDocumentAnchor
  readonly annotation?: HbsDocumentAnnotation
}
export type HbsDocumentReferenceLocation =
  | Readonly<{ status: 'exact'; revision: string; anchor: HbsDocumentAnchor; annotationId?: string }>
  | Readonly<{ status: 'changed' | 'unrecorded' | 'unavailable' }>
export interface HbsDocumentProposal {
  readonly id: string
  readonly runId: string
  readonly documentId: string
  readonly baseRevision: string
  readonly output: string
  readonly state: 'ready' | 'cancelled' | 'failed'
}
type ObservedDocument = Readonly<{ documentId: string; expectedRevision: string }>
type DocumentCommand = ObservedDocument & Readonly<{ commandId: string }>
export interface HbsDocumentsMethods {
  'attachments.import': { input: Readonly<{ type: 'image' | 'file'; name: string; mimeType?: string; content: string }>; output: readonly HbsDocumentAttachment[] }
  'attachments.stage': { input: HbsDocumentAttachmentDraftRequest; output: HbsAnnotationAttachmentDraft | null }
  'attachments.save': { input: Readonly<{ documentId: string; annotationId: string; attachmentId: string }>; output: { path: string } | null }
  'references.attachments': { input: Readonly<{ referenceId: string }>; output: { attachments: readonly HbsDocumentReferenceAttachment[]; issues: readonly string[] } }
  'catalog.list': { input: Record<string, never>; output: HbsDocumentCatalog }
  'catalog.create': { input: Readonly<{ parentId: string | null; name: string; kind: 'document' | 'folder'; commandId: string }>; output: HbsDocumentEntry }
  'catalog.rename': { input: Readonly<{ entryId: string; name: string; commandId: string }>; output: HbsDocumentRelocation }
  'catalog.move': { input: Readonly<{ entryId: string; parentId: string | null; commandId: string }>; output: HbsDocumentRelocation }
  'catalog.duplicate': { input: Readonly<{ entryId: string; parentId: string | null; name: string; commandId: string }>; output: HbsDocumentEntry }
  'catalog.trash': { input: Readonly<{ entryId: string; commandId: string }>; output: HbsDocumentEntry }
  'catalog.restore': { input: Readonly<{ entryId: string; commandId: string }>; output: HbsDocumentEntry }
  'editing.open': { input: Readonly<{ documentId: string }>; output: HbsDocumentSnapshot }
  'editing.read': { input: Readonly<{ documentId: string }>; output: HbsDocumentSnapshot }
  'editing.transact': { input: DocumentCommand & Readonly<{ edits: readonly HbsDocumentEdit[] }>; output: HbsDocumentSnapshot }
  'editing.flush': { input: Readonly<{ documentId: string }>; output: HbsDocumentSnapshot }
  'editing.reload': { input: DocumentCommand; output: HbsDocumentSnapshot }
  'editing.checkpoint': { input: Readonly<{ documentId: string; baseRevision: string; markdown: string; commandId: string }>; output: HbsDocumentSnapshot }
  'editing.recover': { input: DocumentCommand & Readonly<{ recoveryId: string }>; output: HbsDocumentSnapshot }
  'history.undo': { input: DocumentCommand; output: HbsDocumentSnapshot }
  'history.redo': { input: DocumentCommand; output: HbsDocumentSnapshot }
  'annotations.create': { input: DocumentCommand & Readonly<{ anchor: HbsDocumentAnchor; note: string; attachments?: readonly HbsDocumentAttachment[]; attachmentDraftIds?: readonly string[] }>; output: HbsDocumentSnapshot }
  'annotations.update': { input: DocumentCommand & Readonly<{ annotationId: string; note?: string; resolved?: boolean; reply?: string; remove?: boolean; attachments?: readonly HbsDocumentAttachment[] }>; output: HbsDocumentSnapshot }
  'references.capture': { input: ObservedDocument & Readonly<{ anchor: HbsDocumentAnchor; annotationId?: string }>; output: HbsDocumentReference }
  /** Read the captured reference without reconciling its live source. */
  'references.read': { input: Readonly<{ referenceId: string }>; output: HbsDocumentReference }
  'references.resolve': { input: Readonly<{ referenceId: string }>; output: Readonly<{ reference: HbsDocumentReference; entry: HbsDocumentEntry | null; status: 'current' | 'changed' | 'unavailable'; location?: HbsDocumentReferenceLocation }> }
  'editing.propose': { input: ObservedDocument & Readonly<{ anchor: HbsDocumentAnchor; instruction: string; commandId: string }>; output: HbsDocumentProposal }
  'editing.applyProposal': { input: DocumentCommand & Readonly<{ proposalId: string }>; output: HbsDocumentSnapshot }
  'editing.cancelProposal': { input: Readonly<{ commandId: string }>; output: null }
}
export type HbsDocumentsMethod = keyof HbsDocumentsMethods
export type HbsDocumentsRequest = { [M in HbsDocumentsMethod]: Readonly<{ method: M; input: HbsDocumentsMethods[M]['input'] }> }[HbsDocumentsMethod]
export type HbsDocumentsResponse = HbsDocumentsMethods[HbsDocumentsMethod]['output']
export interface HbsDocumentsBinding {
  readonly bindingId: string
  readonly workspaceId: string
  readonly workspaceName: string
  readonly access: 'read' | 'read-write'
}
export interface HbsDocumentsChange { readonly workspaceId: string; readonly documentId?: string; readonly revision?: string }
export interface HbsDocumentsCapabilityV1 {
  prepare(input: Readonly<{ workspaceId: string; access: 'read' | 'read-write'; modelId?: string }>): Promise<HbsDocumentsResult<HbsDocumentsBinding>>
  request<M extends HbsDocumentsMethod>(bindingId: string, method: M, input: HbsDocumentsMethods[M]['input']): Promise<HbsDocumentsResult<HbsDocumentsMethods[M]['output']>>
  release(bindingId: string): Promise<void>
  subscribe(listener: (event: HbsDocumentsChange) => void): () => void
}

/** Produce one checked source edit for an editor's observed before/after text. */
export function documentTextChange(before: string, after: string): HbsDocumentEdit[] {
  if (before === after) return []
  let from = 0, oldEnd = before.length, newEnd = after.length
  while (from < oldEnd && from < newEnd && before[from] === after[from]) from++
  while (oldEnd > from && newEnd > from && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd-- }
  return [{ from, to: oldEnd, expectedText: before.slice(from, oldEnd), insert: after.slice(from, newEnd) }]
}
