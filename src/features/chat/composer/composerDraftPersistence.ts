// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { readStoredMediaLocation } from '@shared/chat/chatAttachmentSource'
import { composerDraftAssetIds, composerDraftKey, type ComposerDraftAsset, type ComposerDraftBody, type ComposerDraftDocument, type ComposerDraftKey, type ComposerDraftRecord, type ComposerDraftRequest, type ComposerDraftResult } from '@shared/chat/chatComposerDraft'
import { parseChatTurnControlRequest, type ChatTurnControlRequest } from '@shared/chat/chatTurnControl'
import { readChatReferenceSource } from '@shared/chat/chatReferenceSource'
import { readChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'
import type { PendingAttachment } from '@/app/workbenchStoreTypes'
import { useWorkbenchStore } from '@/store'
import { writeChatMessageEdit, type ChatMessageEdit } from '../history/chatMessageEditing'
import type { ChatComposerDraft, ComposerQuote } from '../history/useChatHistoryRewindDraft'

type QueuedRequest = Extract<ChatTurnControlRequest, { type: 'enqueue' | 'goal_create' }>
export interface ComposerDraftPendingSubmission { signature: string; request: QueuedRequest; body: ChatComposerDraft; editStash?: ChatComposerDraft | null; textRevision: number }
type Submission = ComposerDraftPendingSubmission
interface DraftState {
  draft: ChatComposerDraft
  edit: ChatMessageEdit | null
  saved: ChatComposerDraft | null
  queueEditId?: string
  submission?: Submission
  loaded: boolean
  error: string | null
  recoveryError: string | null
  retainedRecovery?: true
  textRevision: number
}
const blank = (): ChatComposerDraft => ({ text: '', quotes: [], attachments: [], expandedQuotes: {} })
const hasDraft = (draft: ChatComposerDraft) => Boolean(draft.text || draft.quotes.length || draft.attachments.length)
const merge = (left: ChatComposerDraft, right: ChatComposerDraft): ChatComposerDraft => ({ text: [left.text, right.text].filter(Boolean).join('\n\n'), quotes: [...left.quotes, ...right.quotes], attachments: [...left.attachments, ...right.attachments], expandedQuotes: { ...left.expandedQuotes, ...right.expandedQuotes } })
const initial = (draft = blank()): DraftState => ({ draft, edit: null, saved: null, loaded: false, error: null, recoveryError: null, textRevision: 0 })
const data = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Asset identities follow immutable UI objects; typing only serializes text and ids. */
class DraftAssets {
  private readonly identities = new WeakMap<object, string>()
  private readonly decoded = new Map<string, object>()
  readonly values = new Map<string, ComposerDraftAsset>()
  readonly uploaded = new Set<string>()
  private put(value: object, kind: ComposerDraftAsset['kind'], serializedValue: object = value): string {
    const cached = this.identities.get(value)
    if (cached && this.values.has(cached)) return cached
    const id = crypto.randomUUID()
    const payload = kind === 'attachment' ? (({ preview: _preview, ...rest }) => rest)(value as PendingAttachment) : serializedValue
    this.values.set(id, { id, kind, json: JSON.stringify(payload) })
    this.identities.set(value, id)
    this.decoded.set(id, value)
    return id
  }
  encode(body: ChatComposerDraft): ComposerDraftBody {
    return { text: body.text, quotes: body.quotes.map(quote => this.put(quote, 'quote')), attachments: body.attachments.map(attachment => this.put(attachment, 'attachment')), expandedQuotes: body.expandedQuotes }
  }
  private submissionAsset(pending: Submission, body: ComposerDraftBody) {
    const request = pending.request, send = request.send!
    const attachments = send.userTurn.attachments?.map((file, index) => {
      const original = pending.body.attachments[index]
      if (!original || original.content !== file.content) return file
      const { content: _content, ...fields } = file
      return { ...fields, draftContentAssetId: body.attachments[index] }
    })
    return this.put(pending, 'submission', { signature: pending.signature, request: { ...request,
      send: { ...send, userTurn: { ...send.userTurn, ...(attachments ? { attachments } : {}) } },
    } })
  }
  document(state: DraftState): ComposerDraftDocument {
    const pending = state.submission
    const submittedBody = pending && this.encode(pending.body)
    return { version: 1, textRevision: state.textRevision, body: this.encode(state.draft),
      ...(state.edit ? { edit: { messageId: state.edit.messageId, stash: state.edit.stash ? this.encode(state.edit.stash) : null } } : {}),
      ...(state.saved ? { saved: this.encode(state.saved) } : {}),
      ...(state.queueEditId ? { queueEditId: state.queueEditId } : {}),
      ...(pending ? { submission: { textRevision: pending.textRevision, requestId: pending.request.send!.requestId, messageId: pending.request.send!.userTurn.messageId,
        requestAssetId: this.submissionAsset(pending, submittedBody!), body: submittedBody!,
        ...(pending.editStash === undefined ? {} : { editStash: pending.editStash ? this.encode(pending.editStash) : null }),
        ...(pending.request.type === 'enqueue' && pending.request.replaces ? { editMessageId: pending.request.replaces } : {}),
      } } : {}),
    }
  }
  private read(id: string, kind: ComposerDraftAsset['kind']): Record<string, unknown> {
    const asset = this.values.get(id)
    if (!asset || asset.kind !== kind) throw new Error('composer_draft_asset_missing')
    const value: unknown = JSON.parse(asset.json)
    if (!data(value)) throw new Error('composer_draft_asset_invalid')
    return value
  }
  private decode(body: ComposerDraftBody, unavailable: (error: unknown) => void): ChatComposerDraft {
    const available = <T>(read: (id: string) => T) => (id: string): T[] => {
      try { return [read(id)] } catch (error) { unavailable(error); return [] }
    }
    const attachments = body.attachments.flatMap(available(id => {
      const cached = this.decoded.get(id)
      if (cached && this.values.get(id)?.kind === 'attachment') return cached as PendingAttachment
      const raw = this.read(id, 'attachment')
      const content = raw.content === null ? undefined : raw.content
      const rawSource = raw.source === null ? undefined : raw.source
      const parsedSource = rawSource !== undefined ? readChatAttachmentSource(rawSource) : undefined
      const storedFile = raw.storedFile === null ? undefined : raw.storedFile
      const annotationIds = raw.annotationIds === null ? undefined : raw.annotationIds
      if (typeof raw.id !== 'string' || typeof raw.name !== 'string' || !['image', 'file'].includes(String(raw.type)) || typeof raw.mimeType !== 'string' || typeof raw.size !== 'number' || !Number.isFinite(raw.size) || raw.size < 0
        || content !== undefined && typeof content !== 'string' || rawSource !== undefined && !parsedSource
        || storedFile !== undefined && (raw.type !== 'file' || content !== '' || !readChatStoredFile(storedFile))
        || annotationIds !== undefined && (!Array.isArray(annotationIds) || !annotationIds.every(item => typeof item === 'string'))) throw new Error('composer_draft_attachment_invalid')
      const normalized: Record<string, unknown> = { ...raw }
      if (content === undefined) delete normalized.content
      if (parsedSource) normalized.source = parsedSource; else delete normalized.source
      if (storedFile === undefined) delete normalized.storedFile
      if (annotationIds === undefined) delete normalized.annotationIds
      const attachment = normalized as unknown as PendingAttachment
      if (attachment.type === 'image' && attachment.content) attachment.preview = `data:${attachment.mimeType};base64,${attachment.content}`
      this.identities.set(attachment, id)
      this.decoded.set(id, attachment)
      return attachment
    }))
    const quotes = body.quotes.flatMap(available(id => {
      const cached = this.decoded.get(id)
      if (cached && this.values.get(id)?.kind === 'quote') return cached as ComposerQuote
      const raw = this.read(id, 'quote')
      const rawSource = raw.source === null ? undefined : raw.source
      const parsedSource = rawSource !== undefined ? readChatReferenceSource(rawSource) : undefined
      const rawAnnotation = raw.annotation === null ? undefined : raw.annotation
      const sourceMessageId = raw.sourceMessageId === null ? undefined : raw.sourceMessageId
      const media = raw.media == null ? undefined : readStoredMediaLocation(raw.media)
      const sourceLabel = raw.sourceLabel === null ? undefined : raw.sourceLabel
      const isSelection = raw.isSelection === null ? undefined : raw.isSelection
      const rawNoteAttachments = raw.sourceAnnotationAttachments === null ? undefined : raw.sourceAnnotationAttachments
      if (typeof raw.id !== 'string' || typeof raw.text !== 'string' || !['user', 'assistant', 'system'].includes(String(raw.sourceRole)) || typeof raw.createdAt !== 'number'
        || rawSource !== undefined && !parsedSource
        || media === null || media && (parsedSource || !sourceMessageId || !isSelection || raw.sourceRole !== 'user')
        || rawAnnotation !== undefined && (!data(rawAnnotation) || typeof rawAnnotation.note !== 'string' || (rawAnnotation.id !== undefined && rawAnnotation.id !== null && typeof rawAnnotation.id !== 'string'))
        || sourceMessageId !== undefined && typeof sourceMessageId !== 'string'
        || sourceLabel !== undefined && typeof sourceLabel !== 'string'
        || isSelection !== undefined && typeof isSelection !== 'boolean'
        || rawNoteAttachments !== undefined && (!Array.isArray(rawNoteAttachments) || rawNoteAttachments.some(attachment => !data(attachment)
          || !['image', 'file'].includes(String(attachment.type)) || typeof attachment.name !== 'string'
          || (attachment.content !== undefined && attachment.content !== null && typeof attachment.content !== 'string')
          || (attachment.mimeType !== undefined && attachment.mimeType !== null && typeof attachment.mimeType !== 'string')
          || (attachment.source !== undefined && attachment.source !== null && !readChatAttachmentSource(attachment.source))
          || (attachment.annotationIds !== undefined && attachment.annotationIds !== null && (!Array.isArray(attachment.annotationIds) || !attachment.annotationIds.every(item => typeof item === 'string')))))) throw new Error('composer_draft_quote_invalid')
      const normalized: Record<string, unknown> = { ...raw }
      if (parsedSource) normalized.source = parsedSource; else delete normalized.source
      if (rawAnnotation !== undefined && data(rawAnnotation)) {
        normalized.annotation = {
          note: rawAnnotation.note,
          ...(typeof rawAnnotation.id === 'string' ? { id: rawAnnotation.id } : {}),
        }
      } else {
        delete normalized.annotation
      }
      if (sourceMessageId === undefined) delete normalized.sourceMessageId
      if (media) normalized.media = media; else delete normalized.media
      if (sourceLabel === undefined) delete normalized.sourceLabel
      if (isSelection === undefined) delete normalized.isSelection
      if (Array.isArray(rawNoteAttachments)) {
        normalized.sourceAnnotationAttachments = rawNoteAttachments.map(att => {
          const item = att as Record<string, unknown>
          const clean: Record<string, unknown> = { ...item }
          if (clean.content === null) delete clean.content
          if (clean.mimeType === null) delete clean.mimeType
          if (clean.source !== undefined && clean.source !== null) clean.source = readChatAttachmentSource(clean.source)
          else delete clean.source
          if (clean.annotationIds === null) delete clean.annotationIds
          return clean
        })
      } else {
        delete normalized.sourceAnnotationAttachments
      }
      const quote = normalized as unknown as ComposerQuote
      this.identities.set(quote, id)
      this.decoded.set(id, quote)
      return quote
    }))
    return { text: body.text, quotes, attachments, expandedQuotes: body.expandedQuotes }
  }
  restore(record: ComposerDraftRecord, assets: ComposerDraftAsset[]): DraftState {
    const available = new Set(assets.map(asset => asset.id))
    for (const id of composerDraftAssetIds(record.document)) {
      if (available.has(id)) continue
      this.values.delete(id)
      this.decoded.delete(id)
      this.uploaded.delete(id)
    }
    for (const asset of assets) {
      if (this.values.get(asset.id)?.json !== asset.json || this.values.get(asset.id)?.kind !== asset.kind) this.decoded.delete(asset.id)
      this.values.set(asset.id, asset)
      this.uploaded.add(asset.id)
    }
    const document = record.document, state = initial()
    const unavailable = (error: unknown) => { state.recoveryError ??= String(error) }
    const decode = (body: ComposerDraftBody) => this.decode(body, unavailable)
    state.draft = decode(document.body)
    state.loaded = true
    state.textRevision = document.textRevision
    state.edit = document.edit ? { messageId: document.edit.messageId, stash: document.edit.stash ? decode(document.edit.stash) : null } : null
    state.saved = document.saved ? decode(document.saved) : null
    state.queueEditId = document.queueEditId
    if (document.submission) {
      try {
        const pending = this.read(document.submission.requestAssetId, 'submission')
        const submittedBody = decode(document.submission.body)
        const raw = pending.request
        if (data(raw) && data(raw.send) && data(raw.send.userTurn) && Array.isArray(raw.send.userTurn.attachments)) {
          const contentById = new Map(submittedBody.attachments.map(file => [this.identities.get(file), file.content]))
          raw.send.userTurn.attachments = raw.send.userTurn.attachments.map(file => {
            if (!data(file) || !('draftContentAssetId' in file)) return file
            const { draftContentAssetId, ...fields } = file
            const content = typeof draftContentAssetId === 'string' ? contentById.get(draftContentAssetId) : undefined
            if (content === undefined) throw new Error('composer_draft_attachment_missing')
            return { ...fields, content }
          })
        }
        const request = parseChatTurnControlRequest(raw)
        if (!request || request.type !== 'enqueue' && request.type !== 'goal_create' || !request.send || typeof pending.signature !== 'string') throw new Error('composer_draft_submission_invalid')
        const signature = pending.signature
        state.submission = { signature, request, body: submittedBody, textRevision: document.submission.textRevision,
          ...(document.submission.editStash === undefined ? {} : { editStash: document.submission.editStash ? decode(document.submission.editStash) : null }),
        }
      } catch (error) {
        unavailable(error)
      }
    }
    return state
  }
  prune(document: ComposerDraftDocument): void {
    const retained = new Set(composerDraftAssetIds(document))
    for (const id of this.values.keys()) if (!retained.has(id)) { this.values.delete(id); this.uploaded.delete(id); this.decoded.delete(id) }
  }
}

const hasVisibleDraft = (draft: ChatComposerDraft) => Boolean(draft.text.trim() || draft.quotes.length || draft.attachments.length)
function hasUnsubmittedSessionDraft(state: DraftState): boolean {
  if (state.edit) return true
  if (state.saved && hasVisibleDraft(state.saved)) return true
  if (state.submission) {
    const sentQuotes = new Set(state.submission.body.quotes)
    const sentAttachments = new Set(state.submission.body.attachments)
    const remainingText = state.textRevision === state.submission.textRevision ? '' : state.draft.text.trim()
    const remainingQuotes = state.draft.quotes.some(quote => !sentQuotes.has(quote))
    const remainingAttachments = state.draft.attachments.some(attachment => !sentAttachments.has(attachment))
    return Boolean(remainingText || remainingQuotes || remainingAttachments)
  }
  return hasVisibleDraft(state.draft)
}
const activeDraftSessionMutable = new Set<string>()
let activeDraftSessionSnapshot: ReadonlySet<string> = new Set()
const activeDraftSessionListeners = new Set<() => void>()
function emitActiveDraftSessions(): void {
  activeDraftSessionSnapshot = new Set(activeDraftSessionMutable)
  for (const listener of activeDraftSessionListeners) listener()
}
function syncEntryDraftSummary(entry: DraftEntry): void {
  if (entry.key.scope !== 'main' || !entry.key.sessionId) return
  if (entry.deleted) {
    if (activeDraftSessionMutable.delete(entry.key.sessionId)) emitActiveDraftSessions()
    return
  }
  if (!entry.state.loaded && entry.version === 0 && !hasUnsubmittedSessionDraft(entry.state)) return
  const active = hasUnsubmittedSessionDraft(entry.state)
  if (active && !activeDraftSessionMutable.has(entry.key.sessionId)) {
    activeDraftSessionMutable.add(entry.key.sessionId)
    emitActiveDraftSessions()
  } else if (!active && activeDraftSessionMutable.delete(entry.key.sessionId)) {
    emitActiveDraftSessions()
  }
}

type Bridge = (request: ComposerDraftRequest) => Promise<ComposerDraftResult>
class DraftEntry {
  state: DraftState
  revision = 0
  version = 0
  savedVersion = 0
  readonly assets = new DraftAssets()
  readonly listeners = new Set<() => void>()
  readonly pendingAttachments = new Set<Promise<void>>()
  loading?: Promise<void>
  saving?: Promise<void>
  timer?: ReturnType<typeof setTimeout>
  firstDirtyAt = 0
  binding = false
  inFlight = 0
  deleted = false
  redirected?: DraftEntry
  private pendingWrite?: { request: Extract<ComposerDraftRequest, { type: 'write' }>; version: number }
  constructor(readonly key: ComposerDraftKey, readonly bridge: Bridge | undefined, seed?: ChatComposerDraft) { this.state = initial(seed) }
  publish = () => { syncEntryDraftSummary(this); for (const listener of this.listeners) listener() }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  snapshot = () => this.state
  current(): DraftEntry { return this.redirected?.current() ?? this }
  hasUnsavedInput(): boolean {
    const state = this.state
    return this.version !== this.savedVersion && (
      hasDraft(state.draft) || Boolean(state.edit?.stash && hasDraft(state.edit.stash))
      || Boolean(state.saved && hasDraft(state.saved)) || Boolean(state.submission)
    )
  }
  update(change: (state: DraftState) => DraftState): void {
    if (this.deleted) return
    if (this.redirected) { this.redirected.update(change); return }
    this.state = change(this.state); this.version += 1; this.publish()
    this.schedule()
  }
  schedule(): void {
    if (!this.state.loaded || this.binding || !this.bridge) return
    if (!this.firstDirtyAt) this.firstDirtyAt = Date.now()
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush().catch(() => {}) }, Math.min(250, Math.max(0, 1000 - (Date.now() - this.firstDirtyAt))))
  }
  async load(retry = false): Promise<void> {
    if (retry && this.saving) await this.saving.catch(() => {})
    if (this.deleted || this.binding) return
    if (this.loading) return this.loading
    if (this.state.loaded && !(retry && this.state.recoveryError)) return
    this.loading ??= (async () => {
      if (!this.bridge) { this.state = { ...this.state, loaded: true }; this.publish(); return }
      try {
        const result = await this.bridge({ type: 'read', key: this.key })
        if (this.deleted) return
        if (!result.ok) throw new Error(result.error)
        const restored = this.assets.restore(result.record, result.assets ?? [])
        const wasIncomplete = Boolean(this.state.recoveryError)
        this.revision = result.record.revision
        // An insertion arriving before hydration cannot erase an edit's stash,
        // recovery offer, or uncertain submission. Preserve that full state.
        if (this.version > 0 || !wasIncomplete && hasDraft(this.state.draft)) {
          this.state = {
            ...restored,
            ...(this.state.submission ? { submission: this.state.submission } : {}),
            draft: wasIncomplete ? this.state.draft : merge(restored.draft, this.state.draft),
            ...(wasIncomplete && !restored.recoveryError && hasDraft(restored.draft)
              ? { saved: restored.saved ? merge(restored.saved, restored.draft) : restored.draft }
              : {}),
            textRevision: Math.max(restored.textRevision, this.state.textRevision) + 1,
          }
          this.version += 1
          this.schedule()
        } else this.state = restored
        this.publish()
      } catch (error) { this.state = { ...this.state, error: String(error), loaded: false }; this.publish(); throw error }
    })()
    try { await this.loading } finally { this.loading = undefined }
  }
  async flush(): Promise<void> {
    if (this.deleted) return
    if (this.redirected) return this.redirected.flush()
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    await Promise.all([...this.pendingAttachments])
    // A failed read is not an unsaved edit. Keep unsupported bytes untouched,
    // but do not trap the user in the application merely for opening them.
    if (!this.state.loaded && this.version === 0 && !hasDraft(this.state.draft)) return
    if (this.state.recoveryError && this.savedVersion === this.version) return
    await this.load()
    if (this.binding || !this.bridge) return
    const requestedVersion = this.version
    if (this.saving) { await this.saving; if (this.savedVersion < requestedVersion) return this.flush(); return }
    this.saving = (async () => {
      let conflictRetries = 0
      while (this.savedVersion < requestedVersion) {
        const version = this.version
        const document = this.assets.document(this.state)
        const ids = composerDraftAssetIds(document)
        const request = this.pendingWrite?.request ?? { type: 'write' as const, key: this.key, expectedRevision: this.revision, mutationId: crypto.randomUUID(), document,
          assets: ids.filter(id => !this.assets.uploaded.has(id)).map(id => this.assets.values.get(id)!),
          ...(this.state.recoveryError ? { retainUnrecoveredRevision: true as const } : {}),
        }
        this.pendingWrite ??= { request, version }
        const result = await this.bridge!(request)
        if (this.deleted) return
        if (!result.ok) {
          if (result.error === 'composer_draft_conflict' && result.record && conflictRetries < 2) {
            conflictRetries += 1
            this.revision = result.record.revision
            const remoteRetained = new Set(composerDraftAssetIds(result.record.document))
            for (const uploadedId of [...this.assets.uploaded]) {
              if (!remoteRetained.has(uploadedId)) this.assets.uploaded.delete(uploadedId)
            }
            this.pendingWrite = undefined
            continue
          }
          throw new Error(result.error)
        }
        conflictRetries = 0
        this.revision = result.record.revision
        if (request.retainUnrecoveredRevision) {
          this.state = { ...this.state, recoveryError: null, retainedRecovery: true }
          this.publish()
        }
        for (const asset of request.assets) this.assets.uploaded.add(asset.id)
        // A retry may have acknowledged an older snapshot; send the latest separately.
        this.savedVersion = this.pendingWrite.version
        this.pendingWrite = undefined
        if (this.savedVersion === this.version) this.assets.prune(document)
      }
      this.firstDirtyAt = 0
      if (this.state.error) { this.state = { ...this.state, error: null }; this.publish() }
    })().catch(error => { if (this.deleted) return; this.state = { ...this.state, error: String(error) }; this.publish(); throw error })
    try { await this.saving } finally { this.saving = undefined; if (this.savedVersion !== this.version && !this.state.error) this.schedule() }
  }
}

const entries = new Map<string, DraftEntry>()
const permanentlyDeletedSessions = new Set<string>()
const adoptions = new Map<ComposerDraftKey['scope'], DraftEntry>()
let closing = false
const closingListeners = new Set<() => void>()
const setClosing = (value: boolean) => { closing = value; for (const listener of closingListeners) listener() }
let responderBridge: Window['workbench'] | undefined
let releaseResponder: (() => void) | undefined
function installFlushResponder(): void {
  const bridge = window.workbench
  if (!bridge?.onComposerDraftFlushRequest || responderBridge === bridge) return
  releaseResponder?.()
  responderBridge = bridge
  const cancel = bridge.onComposerDraftFlushCancelled?.(() => setClosing(false))
  const deleted = bridge.onComposerDraftDeleted?.(({ sessionIds }) => {
    for (const sessionId of sessionIds) {
      permanentlyDeletedSessions.add(sessionId)
      activeDraftSessionMutable.delete(sessionId)
    }
    emitActiveDraftSessions()
    for (const [key, entry] of entries) {
      if (!entry.key.sessionId || !sessionIds.includes(entry.key.sessionId)) continue
      entry.deleted = true
      if (entry.timer) clearTimeout(entry.timer)
      entry.state = { ...initial(), loaded: true }
      entry.assets.prune({ version: 1, textRevision: 0, body: { text: '', quotes: [], attachments: [], expandedQuotes: {} } })
      entries.delete(key)
      writeChatMessageEdit(entry.key.scope, entry.key.sessionId, null)
      entry.publish()
    }
  })
  const release = bridge.onComposerDraftFlushRequest(request => {
    setClosing(true)
    void Promise.all([...entries.values()].map(entry => entry.flush().catch(error => {
      if (entry.hasUnsavedInput()) throw error
    }))).then(() => bridge.completeComposerDraftFlush({ ...request, ok: true }), error => {
      setClosing(false); bridge.completeComposerDraftFlush({ ...request, ok: false, error: String(error) })
    })
  })
  releaseResponder = () => { release(); cancel?.(); deleted?.() }
}
function entryFor(key: ComposerDraftKey, seed?: ChatComposerDraft): DraftEntry {
  const id = composerDraftKey(key)
  let entry = entries.get(id)
  if (!entry) {
    entry = new DraftEntry(key, window.workbench?.composerDraft?.bind(window.workbench), seed)
    if (key.sessionId && permanentlyDeletedSessions.has(key.sessionId)) { entry.deleted = true; entry.state = { ...initial(), loaded: true } }
    const adoption = key.sessionId ? adoptions.get(key.scope) : undefined
    if (adoption) { entry.state = { ...adoption.state }; entry.binding = true }
    entries.set(id, entry)
  }
  return entry
}
function releaseCleanEntry(entry: DraftEntry): void {
  if (entry.listeners.size || !entry.bridge || entry.binding || entry.inFlight || entry.saving || entry.loading || entry.pendingAttachments.size
    || entry.state.error && (entry.version > 0 || hasDraft(entry.state.draft)) || entry.state.submission || entry.savedVersion !== entry.version) return
  if (entries.get(composerDraftKey(entry.key)) !== entry) return
  entries.delete(composerDraftKey(entry.key))
  if (entry.key.sessionId) writeChatMessageEdit(entry.key.scope, entry.key.sessionId, null)
}

/** One editable owner per scope/session; component lifetime is only a subscription. */
export function useComposerDraftPersistence(scope: ComposerDraftKey['scope'], sessionId: string | null) {
  const first = useRef(true)
  const seed = first.current && scope === 'main' ? { ...blank(), attachments: useWorkbenchStore.getState().pendingAttachments } : undefined
  const entry = entryFor({ scope, sessionId }, seed)
  first.current = false
  const state = useSyncExternalStore(entry.subscribe, entry.snapshot)
  const isClosing = useSyncExternalStore(useCallback(listener => { closingListeners.add(listener); return () => { closingListeners.delete(listener) } }, []), () => closing)
  useEffect(() => { installFlushResponder(); void entry.load().catch(() => {}); return () => { void entry.flush().then(() => releaseCleanEntry(entry), () => {}) } }, [entry])
  useLayoutEffect(() => {
    if (scope === 'main') useWorkbenchStore.setState({ pendingAttachments: state.draft.attachments })
    if (sessionId) writeChatMessageEdit(scope, sessionId, state.edit)
  }, [scope, sessionId, state.draft.attachments, state.edit])
  const setDraft = useCallback((next: ChatComposerDraft | ((draft: ChatComposerDraft) => ChatComposerDraft)) => {
    if (closing) return
    entry.update(current => { const draft = typeof next === 'function' ? next(current.draft) : next; return { ...current, draft, textRevision: current.textRevision + (draft.text !== current.draft.text ? 1 : 0) } })
  }, [entry])
  const setEdit = useCallback((edit: ChatMessageEdit | null) => {
    if (closing) return
    entry.update(current => ({ ...current, edit }))
    if (sessionId) writeChatMessageEdit(scope, sessionId, edit)
  }, [entry, scope, sessionId])
  const detachEdit = useCallback(() => {
    if (closing) return
    entry.update(current => {
      if (!current.edit) return current
      const stash = current.edit.stash
      const saved = stash && hasDraft(stash)
        ? (current.saved ? merge(current.saved, stash) : stash)
        : current.saved
      return { ...current, edit: null, saved }
    })
    if (sessionId) writeChatMessageEdit(scope, sessionId, null)
  }, [entry, scope, sessionId])
  const beginBinding = useCallback(() => { if (!entry.key.sessionId) adoptions.set(scope, entry) }, [entry, scope])
  const bind = useCallback(async (targetSessionId: string) => {
    if (entry.key.sessionId || targetSessionId === entry.key.sessionId) return
    const target = entryFor({ scope, sessionId: targetSessionId })
    let emptyTargetRevision: number | undefined
    try {
      await entry.flush()
      if (entry.state.recoveryError) {
        entry.update(current => current)
        await entry.flush()
      }
      if (entry.bridge) {
        const read = await entry.bridge({ type: 'read', key: target.key })
        if (!read.ok) throw new Error(read.error)
        const document = read.record.document
        if (!document.body.text && !composerDraftAssetIds(document).length && !document.edit && !document.saved && !document.submission) {
          emptyTargetRevision = read.record.revision
        }
        const result = await entry.bridge({ type: 'bind', key: entry.key, sessionId: targetSessionId, expectedRevision: entry.revision, targetRevision: read.record.revision, mutationId: crypto.randomUUID() })
        if (!result.ok) throw new Error(result.error)
        target.revision = result.record.revision
        for (const [id, asset] of entry.assets.values) { target.assets.values.set(id, asset); target.assets.uploaded.add(id) }
        if (target.version === 0) target.state = { ...entry.state }
      } else if (target.version === 0) target.state = { ...entry.state }
      target.state = { ...target.state, loaded: true }
      target.binding = false
      target.inFlight += entry.inFlight
      entry.inFlight = 0
      entry.redirected = target
      entries.delete(composerDraftKey(entry.key))
      target.version += 1; target.publish(); target.schedule()
    } catch (error) {
      // A new session can use its in-memory composer even when the draft
      // database could not bind it. An existing target keeps its own draft.
      if (target.binding && !target.deleted) {
        if (emptyTargetRevision !== undefined) target.revision = emptyTargetRevision
        target.state = { ...(target.version === 0 ? entry.state : target.state), loaded: emptyTargetRevision !== undefined, error: String(error) }
        target.version += 1
        target.inFlight += entry.inFlight
        entry.inFlight = 0
        entry.redirected = target
        entries.delete(composerDraftKey(entry.key))
        target.publish()
      }
    } finally {
      adoptions.delete(scope)
      target.binding = false
      // Input made while binding was deliberately not scheduled. On failure
      // it still needs an autosave; the unchanged target CAS protects any
      // independently existing draft from this provisional copy.
      if (target.savedVersion !== target.version) target.schedule()
    }
  }, [entry, scope])
  const cancelBinding = useCallback(() => { adoptions.delete(scope) }, [scope])
  const prepareSubmission = useCallback(async (pending: Submission) => {
    const owner = entry.current()
    owner.update(current => ({ ...current, submission: pending }))
    // Admission has its own durable request and receipt. The draft is a
    // restart convenience and the in-memory pending request still owns retries.
    if (!owner.state.loaded && owner.state.error) return
    await owner.flush().catch(() => {})
  }, [entry])
  const settleSubmission = useCallback((pending: Submission) => {
    entry.update(current => {
      if (current.submission?.request.send?.requestId !== pending.request.send?.requestId) return current
      const { submission: _submission, ...next } = current
      if (pending.editStash !== undefined) {
        if (pending.request.type !== 'enqueue' || !pending.request.replaces || next.edit?.messageId === pending.request.replaces) next.edit = null
        const unchanged = current.textRevision === pending.textRevision
          && current.draft.quotes.length === pending.body.quotes.length && current.draft.quotes.every((quote, index) => quote === pending.body.quotes[index])
          && current.draft.attachments.length === pending.body.attachments.length && current.draft.attachments.every((attachment, index) => attachment === pending.body.attachments[index])
        if (unchanged) next.draft = pending.editStash ?? blank()
        else if (pending.editStash) next.saved = next.saved ? merge(next.saved, pending.editStash) : pending.editStash
      } else {
        const sentQuotes = new Set(pending.body.quotes), sentAttachments = new Set(pending.body.attachments)
        next.draft = { text: current.textRevision === pending.textRevision ? '' : current.draft.text,
          quotes: current.draft.quotes.filter(quote => !sentQuotes.has(quote)), attachments: current.draft.attachments.filter(attachment => !sentAttachments.has(attachment)),
          expandedQuotes: Object.fromEntries(Object.entries(current.draft.expandedQuotes).filter(([id]) => !pending.body.quotes.some(quote => quote.id === id))),
        }
      }
      if (next.queueEditId === pending.request.editId) next.queueEditId = undefined
      return next
    })
    void entry.flush().catch(() => {})
  }, [entry])
  const insertSavedDraft = useCallback(() => { if (!closing) entry.update(current => ({ ...current, draft: current.saved ? merge(current.draft, current.saved) : current.draft, saved: null })) }, [entry])
  return { state, closing: isClosing, setDraft, setEdit, detachEdit, beginBinding, bind, cancelBinding, prepareSubmission, settleSubmission,
    retainSend: useCallback(() => {
      entry.current().inFlight += 1
      return () => { const current = entry.current(); current.inFlight = Math.max(0, current.inFlight - 1); releaseCleanEntry(current) }
    }, [entry]),
    current: useCallback(() => entry.current().state, [entry]),
    setQueueEditId: useCallback((queueEditId: string | undefined) => entry.update(current => ({ ...current, queueEditId })), [entry]),
    clearSubmission: useCallback(() => entry.update(({ submission: _submission, ...current }) => current), [entry]),
    trackAttachmentRead: useCallback((pending: Promise<void>) => {
      entry.pendingAttachments.add(pending)
      void pending.finally(() => entry.pendingAttachments.delete(pending))
    }, [entry]),
    hasPendingAttachmentReads: useCallback(() => entry.current().pendingAttachments.size > 0, [entry]),
    addLoadedAttachment: useCallback((attachment: PendingAttachment) => entry.update(current => ({ ...current, draft: { ...current.draft, attachments: [...current.draft.attachments, attachment] } })), [entry]),
    retry: useCallback(() => { void entry.load(true).then(() => entry.flush()).catch(() => {}) }, [entry]),
    rewind: { hasSavedDraft: Boolean(state.saved && hasDraft(state.saved)), insertSavedDraft },
  }
}

const subscribeActiveDraftSessions = (listener: () => void) => {
  activeDraftSessionListeners.add(listener)
  return () => { activeDraftSessionListeners.delete(listener) }
}
const getActiveDraftSessionsSnapshot = () => activeDraftSessionSnapshot

export function useActiveComposerDraftSessionIds(): ReadonlySet<string> {
  const connected = useWorkbenchStore(state => state.connectionStatus === 'connected')
  const sessions = useSyncExternalStore(subscribeActiveDraftSessions, getActiveDraftSessionsSnapshot)
  useEffect(() => {
    installFlushResponder()
    const list = window.workbench?.listActiveComposerDraftSessions
    if (typeof list !== 'function') return
    let live = true
    void list.call(window.workbench).then(ids => {
      if (!live || !Array.isArray(ids)) return
      let changed = false
      for (const id of ids) {
        if (typeof id !== 'string' || !id || permanentlyDeletedSessions.has(id)) continue
        const loadedEntry = entries.get(composerDraftKey({ scope: 'main', sessionId: id }))
        if (loadedEntry && (loadedEntry.state.loaded || loadedEntry.version > 0)) continue
        if (!activeDraftSessionMutable.has(id)) {
          activeDraftSessionMutable.add(id)
          changed = true
        }
      }
      if (changed) emitActiveDraftSessions()
    }).catch(() => {})
    return () => { live = false }
  }, [connected])
  return sessions
}

export function resetActiveComposerDraftSessionsForTests(): void {
  activeDraftSessionMutable.clear()
  permanentlyDeletedSessions.clear()
  activeDraftSessionSnapshot = new Set()
  for (const listener of activeDraftSessionListeners) listener()
}
