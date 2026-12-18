// SPDX-License-Identifier: MPL-2.0
/** Durable, unsent UI state. This contract never admits a model turn. */
export const CHAT_COMPOSER_DRAFT_CHANNEL = 'chat:composer-drafts'
export const CHAT_COMPOSER_DRAFT_ACTIVE_SESSIONS_CHANNEL = 'chat:composer-drafts:active-sessions'
export const CHAT_COMPOSER_DRAFT_READY_CHANNEL = 'chat:composer-drafts:ready'
export const CHAT_COMPOSER_DRAFT_FLUSH_REQUEST_CHANNEL = 'chat:composer-drafts:flush-request'
export const CHAT_COMPOSER_DRAFT_FLUSH_RESULT_CHANNEL = 'chat:composer-drafts:flush-result'
export const CHAT_COMPOSER_DRAFT_FLUSH_CANCELLED_CHANNEL = 'chat:composer-drafts:flush-cancelled'
export const CHAT_COMPOSER_DRAFT_DELETED_CHANNEL = 'chat:composer-drafts:deleted'

export interface ComposerDraftKey { scope: 'main' | 'side'; sessionId: string | null }
export interface ComposerDraftBody {
  text: string
  /** Immutable assets keep attachment bytes out of text autosaves. */
  quotes: string[]
  attachments: string[]
  expandedQuotes: Record<string, boolean>
}
export interface ComposerDraftSubmission {
  textRevision: number
  requestId: string
  messageId: string
  requestAssetId: string
  body: ComposerDraftBody
  editStash?: ComposerDraftBody | null
  editMessageId?: string
}
export interface ComposerDraftDocument {
  version: 1
  textRevision: number
  body: ComposerDraftBody
  edit?: { messageId: string; stash: ComposerDraftBody | null }
  saved?: ComposerDraftBody
  queueEditId?: string
  /** Retired draft metadata accepted when reading existing unsent content. */
  goalBudget?: string
  submission?: ComposerDraftSubmission
}
export interface ComposerDraftAsset { id: string; kind: 'quote' | 'attachment' | 'submission'; json: string }
export interface ComposerDraftRecord extends ComposerDraftKey {
  revision: number
  mutationId: string
  updatedAt: number
  document: ComposerDraftDocument
}
export type ComposerDraftRequest =
  | { type: 'read'; key: ComposerDraftKey }
  | { type: 'write'; key: ComposerDraftKey; expectedRevision: number; mutationId: string; document: ComposerDraftDocument; assets: ComposerDraftAsset[]; retainUnrecoveredRevision?: true }
  | { type: 'bind'; key: ComposerDraftKey; sessionId: string; expectedRevision: number; targetRevision: number; mutationId: string }
export type ComposerDraftResult =
  | { ok: true; record: ComposerDraftRecord; assets?: ComposerDraftAsset[] }
  | { ok: false; error: string; record?: ComposerDraftRecord }
export interface ComposerDraftFlushRequest { requestId: string }
export interface ComposerDraftFlushResult extends ComposerDraftFlushRequest { ok: boolean; error?: string }

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key))
const id = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const revision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
function key(value: unknown): value is ComposerDraftKey {
  return record(value) && exact(value, ['scope', 'sessionId']) && (value.scope === 'main' || value.scope === 'side') && (value.sessionId === null || id(value.sessionId))
}
function projectBody(value: unknown): ComposerDraftBody | null {
  if (!record(value) || typeof value.text !== 'string'
    || !Array.isArray(value.quotes) || !value.quotes.every(id)
    || !Array.isArray(value.attachments) || !value.attachments.every(id)
    || !record(value.expandedQuotes) || !Object.values(value.expandedQuotes).every(entry => typeof entry === 'boolean')) return null
  const ordered: Record<string, unknown> = {}
  const known: Record<keyof ComposerDraftBody, unknown> = {
    text: value.text,
    quotes: [...value.quotes],
    attachments: [...value.attachments],
    expandedQuotes: { ...(value.expandedQuotes as Record<string, boolean>) },
  }
  for (const field of Object.keys(value)) {
    if (field in known) ordered[field] = known[field as keyof ComposerDraftBody]
  }
  for (const field of ['text', 'quotes', 'attachments', 'expandedQuotes'] as const) {
    if (!(field in ordered)) ordered[field] = known[field]
  }
  return ordered as unknown as ComposerDraftBody
}
function projectSubmission(value: unknown): ComposerDraftSubmission | null {
  if (!record(value) || !revision(value.textRevision) || !id(value.requestId) || !id(value.messageId) || !id(value.requestAssetId)) return null
  const parsedBody = projectBody(value.body)
  if (!parsedBody) return null
  let editStash: ComposerDraftBody | null | undefined
  if (value.editStash === null) editStash = null
  else if (value.editStash !== undefined) {
    const parsedStash = projectBody(value.editStash)
    if (!parsedStash) return null
    editStash = parsedStash
  }
  let editMessageId: string | undefined
  if (value.editMessageId !== undefined && value.editMessageId !== null) {
    if (!id(value.editMessageId)) return null
    editMessageId = value.editMessageId
  }
  const known: Record<string, unknown> = {
    textRevision: value.textRevision,
    requestId: value.requestId,
    messageId: value.messageId,
    requestAssetId: value.requestAssetId,
    body: parsedBody,
    ...(editStash !== undefined ? { editStash } : {}),
    ...(editMessageId !== undefined ? { editMessageId } : {}),
  }
  const ordered: Record<string, unknown> = {}
  for (const field of Object.keys(value)) {
    if (Object.prototype.hasOwnProperty.call(known, field)) ordered[field] = known[field]
  }
  for (const field of Object.keys(known)) {
    if (!(field in ordered)) ordered[field] = known[field]
  }
  return ordered as unknown as ComposerDraftSubmission
}
export function readComposerDraftDocument(value: unknown): ComposerDraftDocument | null {
  if (!record(value) || value.version !== 1 || !revision(value.textRevision)) return null
  const parsedBody = projectBody(value.body)
  if (!parsedBody) return null
  let edit: ComposerDraftDocument['edit']
  if (value.edit !== undefined && value.edit !== null) {
    if (!record(value.edit) || !id(value.edit.messageId)) return null
    let stash: ComposerDraftBody | null = null
    if (value.edit.stash !== null && value.edit.stash !== undefined) {
      stash = projectBody(value.edit.stash)
      if (!stash) return null
    }
    edit = { messageId: value.edit.messageId, stash }
  }
  let saved: ComposerDraftBody | undefined
  if (value.saved !== undefined && value.saved !== null) {
    const parsedSaved = projectBody(value.saved)
    if (!parsedSaved) return null
    saved = parsedSaved
  }
  let queueEditId: string | undefined
  if (value.queueEditId !== undefined && value.queueEditId !== null) {
    if (!id(value.queueEditId)) return null
    queueEditId = value.queueEditId
  }
  let goalBudget: string | undefined
  if (value.goalBudget !== undefined && value.goalBudget !== null) {
    if (typeof value.goalBudget !== 'string') return null
    goalBudget = value.goalBudget
  }
  let submission: ComposerDraftSubmission | undefined
  if (value.submission !== undefined && value.submission !== null) {
    const parsedSubmission = projectSubmission(value.submission)
    if (!parsedSubmission) return null
    submission = parsedSubmission
  }
  const known: Record<string, unknown> = {
    version: 1,
    textRevision: value.textRevision,
    body: parsedBody,
    ...(edit !== undefined ? { edit } : {}),
    ...(saved !== undefined ? { saved } : {}),
    ...(queueEditId !== undefined ? { queueEditId } : {}),
    ...(goalBudget !== undefined ? { goalBudget } : {}),
    ...(submission !== undefined ? { submission } : {}),
  }
  const ordered: Record<string, unknown> = {}
  for (const field of Object.keys(value)) {
    if (Object.prototype.hasOwnProperty.call(known, field)) ordered[field] = known[field]
  }
  for (const field of Object.keys(known)) {
    if (!(field in ordered)) ordered[field] = known[field]
  }
  return ordered as unknown as ComposerDraftDocument
}
export function readComposerDraftAsset(value: unknown): ComposerDraftAsset | null {
  if (!record(value) || !id(value.id) || !['quote', 'attachment', 'submission'].includes(String(value.kind)) || typeof value.json !== 'string') return null
  try { if (!record(JSON.parse(value.json) as unknown)) return null } catch { return null }
  return { id: value.id, kind: value.kind as ComposerDraftAsset['kind'], json: value.json }
}
export function parseComposerDraftRequest(value: unknown): ComposerDraftRequest | null {
  if (!record(value) || !key(value.key)) return null
  if (value.type === 'read') return exact(value, ['type', 'key']) ? value as unknown as ComposerDraftRequest : null
  if (!revision(value.expectedRevision) || !id(value.mutationId)) return null
  if (value.type === 'bind') return exact(value, ['type', 'key', 'sessionId', 'expectedRevision', 'targetRevision', 'mutationId']) && value.key.sessionId === null && id(value.sessionId) && revision(value.targetRevision) ? value as unknown as ComposerDraftRequest : null
  if (value.type === 'write' && exact(value, ['type', 'key', 'expectedRevision', 'mutationId', 'document', 'assets', 'retainUnrecoveredRevision'])
    && (value.retainUnrecoveredRevision === undefined || value.retainUnrecoveredRevision === true && Number(value.expectedRevision) > 0)
    && Array.isArray(value.assets)) {
    const document = readComposerDraftDocument(value.document)
    if (!document) return null
    const assets: ComposerDraftAsset[] = []
    for (const rawAsset of value.assets) {
      const asset = readComposerDraftAsset(rawAsset)
      if (!asset) return null
      assets.push(asset)
    }
    return {
      type: 'write',
      key: value.key,
      expectedRevision: value.expectedRevision,
      mutationId: value.mutationId,
      document,
      assets,
      ...(value.retainUnrecoveredRevision === true ? { retainUnrecoveredRevision: true } : {}),
    }
  }
  return null
}
export function composerDraftAssetIds(document: ComposerDraftDocument): string[] {
  const bodies = [document.body, document.edit?.stash, document.saved, document.submission?.body, document.submission?.editStash]
  return [...new Set([...bodies.flatMap(value => value ? [...value.quotes, ...value.attachments] : []), ...(document.submission ? [document.submission.requestAssetId] : [])])]
}
export const emptyComposerDraftBody = (): ComposerDraftBody => ({ text: '', quotes: [], attachments: [], expandedQuotes: {} })
export const composerDraftKey = (value: ComposerDraftKey): string => JSON.stringify([value.scope, value.sessionId])
