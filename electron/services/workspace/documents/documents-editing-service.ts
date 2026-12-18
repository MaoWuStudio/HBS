// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import type Database from 'better-sqlite3'
import type {
  HbsDocumentAnchor, HbsDocumentEdit, HbsDocumentEntry, HbsDocumentProposal, HbsDocumentReference, HbsDocumentReferenceLocation, HbsDocumentRelocation, HbsDocumentSnapshot,
  HbsDocumentAttachment, HbsDocumentsBinding, HbsDocumentsChange, HbsDocumentsErrorCode, HbsDocumentsRequest, HbsDocumentsResponse,
} from '@hongbaoshu/frontend-api/experimental'
import { documentTextChange } from '@hongbaoshu/frontend-api/experimental'
import { applyDocumentEdits } from '@shared/documents/documentTransactions'
import type { DocumentAnnotationRecord } from '@shared/documents/documentAnnotations'
import type { DocumentsModelSelection } from '@shared/documents/documentsApi'
import { DocumentAnnotationPreflightError, loadDocumentAnnotationsManifest, prepareDocumentAnnotationRemap, replaceDocumentAnnotations } from '../document-annotation-store'
import { DocumentIndexUnavailable, DocumentsWorkspaceFiles } from './documents-workspace-files'
import { getWorkspaceFilesystemAuthorityPort } from '../files/workspace-filesystem-authority-port'
import { projectAnnotationAttachmentForChat, retainAnnotationAttachments, retainStoredAnnotationAttachments, saveAnnotationAttachmentBlob } from '../file-annotation-store'
import { AnnotationDraftAttachments } from '../../persistence/annotation-draft-attachments'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import { discardUnpublishedChatStoredFile } from '../../persistence/chat-stored-file'
import { DocumentsPersistence, type DocumentRecordKind } from './documents-persistence'

export class DocumentsError extends Error {
  constructor(readonly code: HbsDocumentsErrorCode, message: string, cause?: unknown) { super(message, { cause }) }
}
const fail = (code: HbsDocumentsErrorCode, message: string): never => { throw new DocumentsError(code, message) }
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const clone = <T>(value: T): T => structuredClone(value)
function annotationAnchor(item: DocumentAnnotationRecord, markdown: string): HbsDocumentAnchor | null {
  const known = item.sourceAnchor
  if (known) return known.sourceHash === hash(markdown) && markdown.slice(known.from, known.to) === item.quote
    ? { from: known.from, to: known.to, quote: item.quote } : null
  // Old sidecars can be located only when their text identifies one occurrence.
  const from = item.quote ? markdown.indexOf(item.quote) : -1
  return from >= 0 && markdown.indexOf(item.quote, from + 1) < 0 ? { from, to: from + item.quote.length, quote: item.quote } : null
}
interface HistoryItem { id: string; origin: 'manual' | 'ai' | 'annotations' | 'restore'; runId?: string; forward: HbsDocumentEdit[]; inverse: HbsDocumentEdit[]; annotationsBefore?: DocumentAnnotationRecord[]; annotationsAfter?: DocumentAnnotationRecord[] }
interface WorkingDocument {
  revision: string; savedRevision: string | null; markdown: string; diskMarkdown: string
  history: HistoryItem[]; cursor: number
  annotationHash?: string
  recoveries?: Array<{ id: string; markdown: string; baseRevision: string }>
}
interface CatalogEntry extends HbsDocumentEntry { identity: string; recoveryId?: string; missing?: boolean }
interface WorkspaceState extends Record<string, unknown> {
  schemaVersion: 2; root: string; entries: CatalogEntry[]; documents: Record<string, WorkingDocument>
  references: Record<string, HbsDocumentReference & { sourceHash?: string }>
  attachments: Record<string, HbsDocumentAttachment>
  proposals: Record<string, HbsDocumentProposal & { anchor: HbsDocumentAnchor }>
  commands: Record<string, { digest: string; value?: HbsDocumentsResponse; error?: { code: HbsDocumentsErrorCode; message: string } }>
}
export interface DocumentsAiPort {
  generate(input: { runId: string; documentId: string; path: string; title: string; quote: string; instruction: string; modelId?: string; selection?: DocumentsModelSelection; signal: AbortSignal }): Promise<string>
}
interface Binding extends HbsDocumentsBinding {
  readonly holder: string; readonly files: DocumentsWorkspaceFiles; readonly modelId?: string
  readonly commandScope: string
  readonly selection?: DocumentsModelSelection
  readonly diskOnly?: { state: WorkspaceState; reason: string }
  readonly attachmentOwner: AbortController
  closing: boolean; readonly opened: Set<string>; readonly pending: Map<string, AbortController>
}

function emptyWorkspaceState(root: string): WorkspaceState {
  return { schemaVersion: 2, root, entries: [], documents: {}, references: {}, attachments: {}, proposals: {}, commands: {} }
}

/** One Host owner for working copies, transactions, annotations and durable recovery. */
export class DocumentsEditingService {
  private readonly bindings = new Map<string, Binding>()
  private readonly listeners = new Set<(event: HbsDocumentsChange) => void>()
  private readonly states = new Map<string, WorkspaceState>()
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly aiOperations = new Map<string, { digest: string; promise: Promise<HbsDocumentProposal> }>()
  private readonly watchers = new Map<string, () => void>()
  private readonly storage: DocumentsPersistence
  private readonly attachmentDrafts = new AnnotationDraftAttachments()
  constructor(db: Database.Database, private readonly ai: DocumentsAiPort, private readonly chooseAttachmentDestination?: (name: string) => Promise<string | null>) {
    this.storage = new DocumentsPersistence(db)
  }
  subscribe(listener: (event: HbsDocumentsChange) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private notify(binding: Binding, documentId?: string) {
    const state = this.state(binding)
    for (const listener of this.listeners) listener({ workspaceId: binding.workspaceId, documentId, revision: documentId ? state.documents[documentId]?.revision : undefined })
  }
  prepare(input: { files: DocumentsWorkspaceFiles; holder: string; commandScope?: string; workspaceName: string; access: 'read' | 'read-write'; modelId?: string; selection?: DocumentsModelSelection }): HbsDocumentsBinding {
    input.files.assertCurrent()
    let binding: Binding = { bindingId: randomUUID(), workspaceId: input.files.workspaceId, workspaceName: input.workspaceName,
      access: input.access, holder: input.holder, commandScope: input.commandScope ?? input.holder, files: input.files, modelId: input.modelId, selection: input.selection, closing: false, opened: new Set(), pending: new Map(), attachmentOwner: new AbortController() }
    try { this.state(binding) } catch (error) {
      if (!(error instanceof DocumentsError) || (error.code !== 'storage_incompatible' && error.code !== 'conflict')) throw error
      binding = { ...binding, access: 'read', diskOnly: { state: emptyWorkspaceState(input.files.root), reason: error.message } }
    }
    this.bindings.set(binding.bindingId, binding)
    if (!this.watchers.has(binding.workspaceId)) this.watchers.set(binding.workspaceId, input.files.watch(() => {
      const current = [...this.bindings.values()].find(item => item.workspaceId === binding.workspaceId)
      try { current?.files.assertCurrent() } catch { this.watchers.get(binding.workspaceId)?.(); this.watchers.delete(binding.workspaceId) }
      if (current) for (const listener of this.listeners) listener({ workspaceId: current.workspaceId })
    }))
    return this.presentBinding(binding)
  }
  private presentBinding(binding: Binding): HbsDocumentsBinding {
    return { bindingId: binding.bindingId, workspaceId: binding.workspaceId, workspaceName: binding.workspaceName, access: binding.access }
  }
  bind(sourceId: string, holder: string, targetHolder: string, access: 'read' | 'read-write', commandScope: string): HbsDocumentsBinding {
    const source = this.require(sourceId, holder)
    if (access === 'read-write' && source.access !== 'read-write' && !source.diskOnly) fail('forbidden', '文档绑定没有写入权限。')
    return this.prepare({ ...source, holder: targetHolder, commandScope, access: source.diskOnly ? 'read' : access })
  }
  private require(id: string, holder: string, closing = false): Binding {
    const binding = this.bindings.get(id)
    if (!binding || binding.holder !== holder || binding.closing && !closing) return fail('unavailable', '文档工作区绑定已失效。')
    binding.files.assertCurrent()
    return binding
  }
  private attachmentTarget(binding: Binding, documentId: string) {
    const entry = this.entry(binding, documentId)
    if (entry.kind !== 'document') return fail('invalid_input', '此目标不是文档。')
    const key = JSON.stringify([documentId, entry.path, entry.identity])
    return { key, assertCurrent: () => {
      this.require(binding.bindingId, binding.holder)
      const current = this.entry(binding, documentId)
      if (key !== JSON.stringify([documentId, current.path, current.identity])) fail('conflict', '批注附件的原文档已改变。')
    } }
  }
  private state(binding: Binding): WorkspaceState {
    if (binding.diskOnly) return binding.diskOnly.state
    const existing = this.states.get(binding.workspaceId)
    if (existing) {
      if (existing.root !== binding.files.root) fail('conflict', '工作区位置已改变；保留原文档恢复状态。')
      return existing
    }
    let stored: Record<string, unknown> | undefined
    try { stored = this.storage.header(binding.workspaceId) } catch { return fail('storage_incompatible', '文档恢复数据版本不可用；原数据已保留。') }
    let state: WorkspaceState
    if (stored) {
      state = { ...stored, documents: {}, references: {}, attachments: {}, proposals: {}, commands: {} } as WorkspaceState
      const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
      if (typeof state.root !== 'string' || ![state.documents, state.references, state.attachments, state.proposals, state.commands].every(record)
        || state.entries.some(entry => !record(entry) || !['id', 'path', 'name', 'identity'].every(key => typeof entry[key] === 'string') || !/^[a-f0-9-]{36}$/iu.test(entry.id) || !['document', 'folder'].includes(String(entry.kind)) || typeof entry.trashed !== 'boolean')
        || new Set(state.entries.map(entry => entry.id)).size !== state.entries.length
        || Object.values(state.documents).some(document => !record(document) || typeof document.revision !== 'string' || typeof document.markdown !== 'string' || typeof document.diskMarkdown !== 'string' || !Array.isArray(document.history) || !Number.isSafeInteger(document.cursor) || document.cursor < 0 || document.cursor > document.history.length)) return fail('storage_incompatible', '文档恢复数据结构不可用；原数据已保留。')
      if (state.root !== binding.files.root) fail('conflict', '工作区位置与恢复记录不一致。')
    } else state = emptyWorkspaceState(binding.files.root)
    this.states.set(binding.workspaceId, state)
    return state
  }
  private persist(binding: Binding) {
    if (binding.diskOnly) return
    this.storage.save(binding.workspaceId, this.state(binding))
    this.state(binding).commands = {}
  }
  private retained<K extends DocumentRecordKind>(binding: Binding, kind: K, id: string): WorkspaceState[K][string] | undefined {
    const records = this.state(binding)[kind]
    if (Object.hasOwn(records, id)) return records[id] as WorkspaceState[K][string]
    if (binding.diskOnly) return undefined
    const value = this.storage.read(binding.workspaceId, kind, id)
    if (value === undefined) return undefined
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('storage_incompatible', '文档记录不可用，原数据已保留。')
    const data = value as Record<string, unknown>, strings = (...keys: string[]) => keys.every(key => typeof data[key] === 'string')
    if (kind === 'documents') {
      const edit = (input: unknown) => input && typeof input === 'object' && 'from' in input && Number.isSafeInteger(input.from) && 'to' in input && Number.isSafeInteger(input.to) && 'insert' in input && typeof input.insert === 'string' && 'expectedText' in input && typeof input.expectedText === 'string'
      if (!strings('markdown', 'diskMarkdown', 'revision') || !Array.isArray(data.history) || !Number.isSafeInteger(data.cursor) || Number(data.cursor) < 0 || Number(data.cursor) > data.history.length
        || data.history.some(item => !item || typeof item !== 'object' || typeof item.id !== 'string' || !Array.isArray(item.forward) || !Array.isArray(item.inverse) || !item.forward.every(edit) || !item.inverse.every(edit))) return fail('storage_incompatible', '文档工作副本不可用，原数据已保留。')
    }
    if (kind === 'commands' && !strings('digest')
      || kind === 'attachments' && (!strings('id', 'blobId', 'name') || data.id !== id || !['image', 'file'].includes(String(data.type)) || !Number.isSafeInteger(data.byteLength))
      || kind === 'proposals' && (!strings('id', 'documentId', 'runId', 'baseRevision', 'output') || data.id !== id || !['ready', 'failed', 'cancelled'].includes(String(data.state)) || !data.anchor || typeof data.anchor !== 'object')
      || kind === 'references' && (!strings('id', 'documentId', 'workspaceId', 'revision', 'path', 'title', 'quote') || data.id !== id || data.workspaceId !== binding.workspaceId)) return fail('storage_incompatible', '文档记录字段不可用，原数据已保留。')
    if (kind === 'references') {
      if (data.sourceHash !== undefined && (typeof data.sourceHash !== 'string' || !/^[a-f0-9]{64}$/u.test(data.sourceHash))) return fail('storage_incompatible', '引用来源校验不可用，原数据已保留。')
      if (data.anchor !== undefined) {
        const anchor = data.anchor as Partial<HbsDocumentAnchor> | null
        if (!anchor || !Number.isSafeInteger(anchor.from) || !Number.isSafeInteger(anchor.to) || Number(anchor.from) < 0 || Number(anchor.to) < Number(anchor.from) || anchor.quote !== data.quote) return fail('storage_incompatible', '引用位置不可用，原数据已保留。')
      }
      const reference = data as unknown as HbsDocumentReference
      // Earlier D1 references already recorded these identities and the path;
      // project the added navigation envelope without inventing new provenance.
      Object.assign(data, { source: { ...reference.source, workspacePath: binding.files.root, relativePath: reference.path,
        document: { workspaceId: binding.workspaceId, documentId: reference.documentId, referenceId: reference.id } } })
    }
    if (kind !== 'commands') Object.assign(records, { [id]: value })
    return value as WorkspaceState[K][string]
  }
  private receipt(binding: Binding, key: string, digest: string): HbsDocumentsResponse | undefined {
    const receipt = this.retained(binding, 'commands', key)
    if (!receipt) return undefined
    if (receipt.digest !== digest) return fail('conflict', '事务身份已用于不同操作。')
    if (receipt.error) return fail(receipt.error.code, receipt.error.message)
    if (!Object.hasOwn(receipt, 'value')) return fail('completion_unknown', '上次操作的完成状态未知；请先读取当前文档或目录，不能直接重复执行。')
    return clone(receipt.value!)
  }
  private queue<T>(binding: Binding, operation: () => Promise<T> | T): Promise<T> {
    const previous = this.tails.get(binding.workspaceId) ?? Promise.resolve()
    const next = previous.then(operation, operation)
    this.tails.set(binding.workspaceId, next.catch(() => undefined))
    return next
  }
  private async catalog(binding: Binding) {
    const state = this.state(binding)
    const observed = await binding.files.list()
    // Keep the original first-match precedence, including retained entries with
    // the same identity/path, without rescanning the entire catalog per file.
    const positions = new Map(state.entries.map((entry, index) => [entry, index]))
    const byIdentity = new Map<string, CatalogEntry[]>()
    const byPath = new Map<string, CatalogEntry[]>()
    for (const entry of state.entries) {
      if (entry.trashed) continue
      for (const [index, key] of [[byIdentity, entry.identity], [byPath, entry.path]] as const) {
        const bucket = index.get(key) ?? []
        bucket.push(entry)
        index.set(key, bucket)
      }
    }
    const remove = (index: Map<string, CatalogEntry[]>, key: string, entry: CatalogEntry) => {
      const bucket = index.get(key)!
      bucket.splice(bucket.indexOf(entry), 1)
      if (!bucket.length) index.delete(key)
    }
    const insert = (index: Map<string, CatalogEntry[]>, key: string, entry: CatalogEntry) => {
      const bucket = index.get(key) ?? []
      const before = bucket.findIndex(other => positions.get(other)! > positions.get(entry)!)
      if (before < 0) bucket.push(entry)
      else bucket.splice(before, 0, entry)
      index.set(key, bucket)
    }
    // An unreadable subtree is unobserved, not deleted. Keep its saved identities
    // and working copies; every later open/mutation still reauthorizes its target.
    for (const entry of state.entries) if (!entry.trashed && !observed.issues.some(issue => !issue.path || entry.path === issue.path || entry.path.startsWith(`${issue.path}/`))) entry.missing = true
    for (const item of observed.entries) {
      let entry = byIdentity.get(item.identity)?.[0] ?? byPath.get(item.path)?.[0]
      if (!entry) {
        entry = { id: randomUUID(), parentId: null, name: path.posix.basename(item.path), path: item.path, kind: item.kind, trashed: false, identity: item.identity }
        positions.set(entry, state.entries.length)
        state.entries.push(entry)
        insert(byIdentity, item.identity, entry)
        insert(byPath, item.path, entry)
      } else {
        if (entry.identity !== item.identity) { remove(byIdentity, entry.identity, entry); insert(byIdentity, item.identity, entry) }
        if (entry.path !== item.path) { remove(byPath, entry.path, entry); insert(byPath, item.path, entry) }
      }
      Object.assign(entry, { path: item.path, name: path.posix.basename(item.path), identity: item.identity, missing: false })
    }
    const parents = new Map<string, CatalogEntry>()
    for (const entry of state.entries) if (!entry.trashed && entry.kind === 'folder' && !parents.has(entry.path)) parents.set(entry.path, entry)
    for (const entry of state.entries) Object.assign(entry, { parentId: parents.get(path.posix.dirname(entry.path))?.id ?? null })
    this.persist(binding)
    return { entries: state.entries.filter(entry => !entry.missing || entry.trashed).map(entry => this.entryView(entry)), issues: observed.issues }
  }
  private entryView(entry: CatalogEntry): HbsDocumentEntry {
    return { id: entry.id, parentId: entry.parentId, name: entry.name, path: entry.path, kind: entry.kind, trashed: entry.trashed }
  }
  private entry(binding: Binding, id: string, includeTrash = false): CatalogEntry {
    const entry = this.state(binding).entries.find(entry => entry.id === id)
    if (!entry || !includeTrash && (entry.trashed || entry.missing)) return fail('not_found', '文档或目录不存在。')
    return entry
  }
  private document(binding: Binding, id: string): WorkingDocument {
    const entry = this.entry(binding, id)
    if (entry.kind !== 'document') return fail('invalid_input', '此目标不是文档。')
    const state = this.state(binding)
    if (!this.retained(binding, 'documents', id)) {
      const disk = binding.files.read(entry.path)
      const revision = randomUUID()
      state.documents[id] = { revision, savedRevision: revision, markdown: disk.markdown, diskMarkdown: disk.markdown, history: [], cursor: 0 }
      this.persist(binding)
    }
    binding.opened.add(id)
    return state.documents[id]
  }
  private annotations(binding: Binding, id: string) {
    const entry = this.entry(binding, id)
    try {
      return loadDocumentAnnotationsManifest(binding.files.root, binding.files.context, entry.path).annotations
    } catch (error) {
      throw new DocumentsError('unavailable', `无法完整读取现有批注：${error instanceof Error ? error.message : String(error)}`, error)
    }
  }
  private observeAnnotations(binding: Binding, id: string, document: WorkingDocument, annotations: DocumentAnnotationRecord[]) {
    const fingerprint = hash(JSON.stringify(annotations)), previous = document.annotationHash, revision = document.revision
    if (fingerprint === previous) return
    document.annotationHash = fingerprint
    if (previous !== undefined) document.revision = randomUUID()
    const savedRevision = document.savedRevision
    if (document.markdown === document.diskMarkdown) document.savedRevision = document.revision
    try { this.persist(binding) } catch (error) { document.annotationHash = previous; document.revision = revision; document.savedRevision = savedRevision; throw error }
    if (previous !== undefined) this.notify(binding, id)
  }
  private snapshot(binding: Binding, id: string): HbsDocumentSnapshot {
    if (binding.diskOnly) {
      const entry = this.entry(binding, id)
      if (entry.kind !== 'document') return fail('invalid_input', '此目标不是文档。')
      const { markdown } = binding.files.read(entry.path), revision = hash(markdown)
      return { entry: this.entryView(entry), revision, savedRevision: revision, markdown, dirty: false, externalChanged: false,
        canUndo: false, canRedo: false, annotations: [], recoveredDrafts: [], readOnlyReason: binding.diskOnly.reason }
    }
    const entry = this.entry(binding, id), document = this.document(binding, id)
    const externalChanged = binding.files.read(entry.path).markdown !== document.diskMarkdown
    let annotations: DocumentAnnotationRecord[] = [], annotationError: string | undefined
    try { annotations = this.annotations(binding, id) } catch (error) { annotationError = error instanceof Error ? error.message : String(error) }
    if (!annotationError) this.observeAnnotations(binding, id, document, annotations)
    return { entry: this.entryView(entry), revision: document.revision, savedRevision: document.savedRevision,
      markdown: document.markdown, dirty: document.markdown !== document.diskMarkdown, externalChanged,
      canUndo: document.cursor > 0, canRedo: document.cursor < document.history.length,
      annotations: annotations.map(item => ({ id: item.id, quote: item.quote, anchor: annotationAnchor(item, document.markdown), note: item.note, resolved: item.resolved ?? false,
        visibility: item.visibility, agentMode: item.agentMode,
        attachments: item.attachments ?? [], replies: item.replies ?? [] })),
      ...(annotationError ? { annotationError } : {}), recoveredDrafts: clone(document.recoveries ?? []) }
  }
  private observe(binding: Binding, id: string, expected: string) {
    const document = this.document(binding, id)
    let annotations: DocumentAnnotationRecord[] | undefined
    try { annotations = this.annotations(binding, id) } catch { /* Preserve body editing when a future annotation sidecar is unreadable. */ }
    if (annotations) this.observeAnnotations(binding, id, document, annotations)
    if (document.revision !== expected) fail('conflict', '文档已有其他修改；本次输入已保留，请核对后重试。')
    if (binding.files.read(this.entry(binding, id).path).markdown !== document.diskMarkdown) fail('conflict', '文件已在外部修改；当前草稿已保留。')
    return document
  }
  private anchor(document: WorkingDocument, anchor: HbsDocumentAnchor) {
    if (!Number.isSafeInteger(anchor.from) || !Number.isSafeInteger(anchor.to) || anchor.from < 0 || anchor.to < anchor.from
      || document.markdown.slice(anchor.from, anchor.to) !== anchor.quote || anchor.to > document.markdown.length) fail('conflict', '选区已改变，请重新选择。')
  }

  private savedReference(binding: Binding, referenceId: string) {
    return this.retained(binding, 'references', referenceId) ?? fail('not_found', '引用不存在。')
  }
  private transact(binding: Binding, id: string, expected: string, edits: readonly HbsDocumentEdit[], commandId: string, origin: HistoryItem['origin'] = 'manual', runId?: string) {
    const document = this.observe(binding, id, expected)
    let next: ReturnType<typeof applyDocumentEdits>
    try { next = applyDocumentEdits(document.markdown, edits) } catch { return fail('conflict', '修改与当前原文不一致。') }
    if (next.markdown !== document.markdown) {
      document.history.splice(document.cursor)
      document.history.push({ id: commandId, origin, ...(runId ? { runId } : {}), forward: [...edits], inverse: next.inverse })
      document.cursor++; document.markdown = next.markdown; document.revision = randomUUID()
      if (document.markdown === document.diskMarkdown) document.savedRevision = document.revision
      this.persist(binding); this.notify(binding, id)
    }
    return this.snapshot(binding, id)
  }
  private flush(binding: Binding, id: string) {
    const document = this.document(binding, id), entry = this.entry(binding, id)
    const disk = binding.files.read(entry.path)
    // A process may stop after the file commit but before recording its receipt.
    if (disk.markdown === document.markdown) { document.diskMarkdown = disk.markdown; document.savedRevision = document.revision; this.persist(binding); return this.snapshot(binding, id) }
    if (disk.markdown !== document.diskMarkdown) return fail('conflict', '文件已在外部修改；未覆盖外部文件，当前草稿已保留。')
    try { binding.files.write(entry.path, document.markdown, disk) }
    catch (error) { return fail('save_failed', `保存失败，草稿已保留：${error instanceof Error ? error.message : String(error)}`) }
    document.diskMarkdown = document.markdown; document.savedRevision = document.revision
    this.persist(binding); this.notify(binding, id)
    return this.snapshot(binding, id)
  }
  async request(bindingId: string, holder: string, request: HbsDocumentsRequest, selection?: DocumentsModelSelection): Promise<HbsDocumentsResponse> {
    const binding = this.require(bindingId, holder)
    if (binding.diskOnly && !['catalog.list', 'editing.open', 'editing.read'].includes(request.method)) {
      return fail('storage_incompatible', binding.diskOnly.reason)
    }
    if (request.method === 'references.read') {
      const { sourceHash: _sourceHash, ...reference } = this.savedReference(binding, request.input.referenceId)
      return clone(reference)
    }
    if (request.method === 'references.resolve') return this.execute(binding, request)
    if (request.method === 'references.attachments') {
      const reference = this.savedReference(binding, request.input.referenceId)
      const attachments: ChatUserTurnDraftAttachment[] = [], issues: string[] = []
      try {
        for (const item of [...reference.annotation?.attachments ?? [], ...reference.annotation?.replies.flatMap(reply => reply.attachments ?? []) ?? []]) {
          try { attachments.push(await projectAnnotationAttachmentForChat(binding.files.root, item, binding.files.context)) }
          catch (error) { issues.push(`${item.name}：${error instanceof Error ? error.message : String(error)}`) }
          this.require(bindingId, holder)
        }
        return { attachments, issues }
      } catch (error) {
        await Promise.allSettled(attachments.flatMap(item => item.storedFile ? [discardUnpublishedChatStoredFile(item.storedFile)] : []))
        throw error
      }
    }
    if (request.method === 'attachments.stage') {
      if (binding.access !== 'read-write') return fail('forbidden', '此文档能力只允许读取。')
      const input = request.input, signal = binding.attachmentOwner.signal
      if (input.action === 'begin') return this.attachmentDrafts.begin(signal, this.attachmentTarget(binding, input.documentId), input.name, input.mimeType, input.byteLength)
      if (input.action === 'append') this.attachmentDrafts.append(signal, input.id, input.offset, input.bytes)
      else if (input.action === 'finish') return this.attachmentDrafts.finish(signal, input.id)
      else this.attachmentDrafts.discard(signal, input.id)
      return null
    }
    if (request.method === 'attachments.save') {
      if (binding.access !== 'read-write') return fail('forbidden', '此文档能力只允许读取。')
      if (!this.chooseAttachmentDestination) return fail('unavailable', '当前文档窗口无法另存附件。')
      const { documentId, annotationId, attachmentId } = request.input, target = this.attachmentTarget(binding, documentId)
      const lookup = () => {
        target.assertCurrent()
        const annotation = this.annotations(binding, documentId).find(item => item.id === annotationId)
        const matches = [...annotation?.attachments ?? [], ...annotation?.replies?.flatMap(reply => reply.attachments ?? []) ?? []].filter(item => item.id === attachmentId)
        if (matches.length !== 1) return fail('not_found', '该批注附件不存在或身份不明确。')
        return matches[0]
      }
      const attachment = lookup(), filename = await this.chooseAttachmentDestination(attachment.name)
      if (filename === null) return null
      const assertCurrent = () => { if (JSON.stringify(lookup()) !== JSON.stringify(attachment)) fail('conflict', '批注附件已改变。') }
      return saveAnnotationAttachmentBlob(binding.files.root, attachment, binding.files.context, filename, assertCurrent, binding.attachmentOwner.signal)
    }
    if (request.method === 'editing.cancelProposal') { binding.pending.get(request.input.commandId)?.abort(); return null }
    if (request.method === 'editing.propose') {
      if (binding.access !== 'read-write') return fail('forbidden', '此文档能力只允许读取。')
      const key = JSON.stringify([binding.commandScope, request.input.commandId]), digest = hash(JSON.stringify(request))
      const receipt = this.retained(binding, 'commands', key)
      const operationKey = JSON.stringify([binding.workspaceId, key])
      const running = this.aiOperations.get(operationKey)
      if (running) { if (running.digest !== digest) return fail('conflict', '事务身份已用于不同操作。'); return running.promise }
      if (receipt) return this.receipt(binding, key, digest)!
      this.state(binding).commands[key] = { digest }; this.persist(binding)
      const promise = this.propose(binding, request.input, selection ?? binding.selection).then(value => {
        this.state(binding).commands[key] = { digest, value: clone(value) }; this.persist(binding); return value
      }).catch(error => {
        if (error instanceof DocumentsError) { this.state(binding).commands[key] = { digest, error: { code: error.code, message: error.message } }; this.persist(binding) }
        throw error
      }).finally(() => { this.aiOperations.delete(operationKey) })
      this.aiOperations.set(operationKey, { digest, promise })
      return promise
    }
    return this.queue(binding, async () => {
      this.require(bindingId, holder)
      const write = !['catalog.list', 'editing.open', 'editing.read', 'references.capture'].includes(request.method)
      if (write && binding.access !== 'read-write') fail('forbidden', '此文档能力只允许读取。')
      const commandId = 'commandId' in request.input ? request.input.commandId : null
      const key = commandId ? JSON.stringify([binding.commandScope, commandId]) : null
      const digest = hash(JSON.stringify(request))
      const receipt = key ? this.retained(binding, 'commands', key) : undefined
      if (receipt) return this.receipt(binding, key!, digest)!
      if (key) { this.state(binding).commands[key] = { digest }; this.persist(binding) }
      try {
        const value = await this.execute(binding, request)
        if (key) {
          this.state(binding).commands[key] = { digest, value: clone(value) }
          try { this.persist(binding) } catch (error) {
            if (request.method !== 'catalog.rename' && request.method !== 'catalog.move') throw error
            const moved = value as HbsDocumentRelocation
            const reported = { ...moved, issues: [...moved.issues ?? [], `文件已移动，操作记录未保存：${String(error)}`] }
            this.state(binding).commands[key] = { digest, value: reported }
            return reported
          }
        }
        return value
      } catch (error) {
        const failure = error instanceof DocumentIndexUnavailable
          ? new DocumentsError('storage_incompatible', '文档索引无法读取，无法更新此路径的索引。原索引已保留。', error)
          : error
        if (key && failure instanceof DocumentsError) { this.state(binding).commands[key] = { digest, error: { code: failure.code, message: failure.message } }; this.persist(binding) }
        if (key && !(failure instanceof DocumentsError)) throw new DocumentsError('completion_unknown', '操作的完成状态未知，可能已有部分修改生效；请先读取当前文档或目录。', failure)
        throw failure
      }
    })
  }
  private async execute(binding: Binding, request: HbsDocumentsRequest): Promise<HbsDocumentsResponse> {
    const state = this.state(binding)
    switch (request.method) {
      case 'attachments.import': {
        const attachments = retainAnnotationAttachments(binding.files.root, [request.input], binding.files.context, getWorkspaceFilesystemAuthorityPort())
        for (const attachment of attachments) state.attachments[attachment.id] = attachment
        this.persist(binding); return attachments
      }
      case 'catalog.list': return this.catalog(binding)
      case 'catalog.create': {
        const input = request.input
        const parent = input.parentId ? this.entry(binding, input.parentId) : null
        if (parent && parent.kind !== 'folder') return fail('invalid_input', '目标不是目录。')
        const relative = path.posix.join(parent?.path ?? '', input.name)
        binding.files.create(relative, input.kind); await this.catalog(binding); this.notify(binding)
        return this.entryView(state.entries.find(entry => entry.path === relative && !entry.trashed)!)
      }
      case 'catalog.rename': case 'catalog.move': case 'catalog.duplicate': case 'catalog.trash': case 'catalog.restore': {
        const entry = this.entry(binding, request.input.entryId, request.method === 'catalog.restore')
        const oldPath = entry.path
        let remapStoredAnnotations: ReturnType<typeof prepareDocumentAnnotationRemap>
        if (request.method === 'catalog.rename' || request.method === 'catalog.move') {
          try { remapStoredAnnotations = prepareDocumentAnnotationRemap(binding.files.root, oldPath, binding.files.context) }
          catch (error) { throw new DocumentsError('storage_incompatible', '无法完整读取此路径的批注，原文档和批注已保留。', error) }
        }
        for (const candidate of state.entries.filter(item => item.path === entry.path || item.path.startsWith(`${entry.path}/`))) {
          if (this.retained(binding, 'documents', candidate.id) && !candidate.trashed) this.flush(binding, candidate.id)
        }
        const input = request.input
        const parent = 'parentId' in input && input.parentId ? this.entry(binding, input.parentId) : null
        if (parent && parent.kind !== 'folder') return fail('invalid_input', '目标不是目录。')
        const result = request.method === 'catalog.rename' ? binding.files.rename(oldPath, request.input.name)
          : request.method === 'catalog.move' ? binding.files.move(oldPath, parent?.path ?? '')
          : request.method === 'catalog.duplicate' ? binding.files.duplicate(oldPath, parent?.path ?? '', request.input.name)
          : request.method === 'catalog.trash' ? await binding.files.trash(oldPath)
          : entry.recoveryId ? binding.files.restore(entry.recoveryId) : fail('unavailable', '此文档没有可用的回收记录。')
        if (request.method === 'catalog.trash') {
          for (const item of state.entries) if (item.path === oldPath || item.path.startsWith(`${oldPath}/`)) { Object.assign(item, { trashed: true }); item.recoveryId = result.recoveryId ?? undefined }
        } else if (request.method !== 'catalog.duplicate') {
          for (const item of state.entries) if (item.path === oldPath || item.path.startsWith(`${oldPath}/`)) Object.assign(item, { path: result.path + item.path.slice(oldPath.length), trashed: false })
        }
        if (request.method === 'catalog.rename' || request.method === 'catalog.move') {
          const issues = result.diagnostics?.map(diagnostic => diagnostic.message) ?? []
          if ('documentIndexIssue' in result) issues.push(`文件已移动，文档索引未同步：${String(result.documentIndexIssue)}`)
          Object.assign(entry, { name: path.posix.basename(result.path), ...(request.method === 'catalog.move' ? { parentId: parent?.id ?? null } : {}) })
          const remapAnnotation = (item: DocumentAnnotationRecord) => item.documentPath === oldPath || item.documentPath.startsWith(`${oldPath}/`)
            ? { ...item, documentPath: result.path + item.documentPath.slice(oldPath.length), ...(item.targetRefs ? { targetRefs: item.targetRefs.map(ref => ref.path && (ref.path === oldPath || ref.path.startsWith(`${oldPath}/`)) ? { ...ref, path: result.path + ref.path.slice(oldPath.length) } : ref) } : {}) } : item
          try {
            remapStoredAnnotations?.(remapAnnotation)
            for (const document of Object.values(state.documents)) for (const history of document.history) {
              if (history.annotationsBefore) history.annotationsBefore = history.annotationsBefore.map(remapAnnotation)
              if (history.annotationsAfter) history.annotationsAfter = history.annotationsAfter.map(remapAnnotation)
            }
          } catch (error) {
            issues.push(`文件已移动，原路径的批注未同步：${String(error)}`)
          }
          try { this.notify(binding) } catch (error) { console.warn('[Documents] Relocation notification failed:', error) }
          return { ...this.entryView(entry), ...(issues.length ? { issues } : {}) } satisfies HbsDocumentRelocation
        }
        this.persist(binding)
        await this.catalog(binding); this.notify(binding)
        return this.entryView(request.method === 'catalog.duplicate' ? state.entries.find(item => item.path === result.path && !item.trashed)! : entry)
      }
      case 'editing.open': case 'editing.read': return this.snapshot(binding, request.input.documentId)
      case 'editing.transact': return this.transact(binding, request.input.documentId, request.input.expectedRevision, request.input.edits, request.input.commandId)
      case 'editing.flush': return this.flush(binding, request.input.documentId)
      case 'editing.checkpoint': {
        const input = request.input, document = this.document(binding, input.documentId)
        if (input.markdown !== document.markdown) document.recoveries = [...document.recoveries ?? [], { id: randomUUID(), markdown: input.markdown, baseRevision: input.baseRevision }]
        this.persist(binding); return this.snapshot(binding, input.documentId)
      }
      case 'editing.reload': {
        const document = this.document(binding, request.input.documentId)
        if (document.revision !== request.input.expectedRevision) return fail('conflict', '文档修订已改变。')
        const disk = binding.files.read(this.entry(binding, request.input.documentId).path)
        document.recoveries = [...document.recoveries ?? [], { id: randomUUID(), markdown: document.markdown, baseRevision: document.revision }]
        document.markdown = disk.markdown; document.diskMarkdown = disk.markdown; document.revision = randomUUID(); document.savedRevision = document.revision
        document.history = []; document.cursor = 0; this.persist(binding); this.notify(binding, request.input.documentId)
        return this.snapshot(binding, request.input.documentId)
      }
      case 'editing.recover': {
        const input = request.input, document = this.observe(binding, input.documentId, input.expectedRevision)
        const recovery = document.recoveries?.find(item => item.id === input.recoveryId)
        if (!recovery) return fail('not_found', '恢复草稿不存在。')
        if (recovery.baseRevision !== document.revision) return fail('conflict', '恢复草稿基于更早修订；原文仍保留，请查看后合并，不能覆盖后来修改。')
        this.transact(binding, input.documentId, input.expectedRevision, documentTextChange(document.markdown, recovery.markdown), input.commandId, 'restore')
        document.recoveries = document.recoveries?.filter(item => item.id !== input.recoveryId)
        this.persist(binding); return this.snapshot(binding, input.documentId)
      }
      case 'history.undo': case 'history.redo': {
        const input = request.input, document = this.observe(binding, input.documentId, input.expectedRevision)
        const undo = request.method === 'history.undo', item = document.history[undo ? document.cursor - 1 : document.cursor]
        if (!item) return this.snapshot(binding, input.documentId)
        if (item.annotationsBefore && item.annotationsAfter) {
          const current = this.annotations(binding, input.documentId), expected = undo ? item.annotationsAfter : item.annotationsBefore
          if (JSON.stringify(current) !== JSON.stringify(expected)) return fail('conflict', '批注已被其他来源修改，不能覆盖。')
          this.replaceAnnotations(binding, input.documentId, undo ? item.annotationsBefore : item.annotationsAfter)
        } else {
          try { document.markdown = applyDocumentEdits(document.markdown, undo ? item.inverse : item.forward).markdown }
          catch { return fail('conflict', '撤销目标已改变，当前内容已保留。') }
        }
        document.cursor += undo ? -1 : 1; document.revision = randomUUID()
        if (document.markdown === document.diskMarkdown) document.savedRevision = document.revision
        this.persist(binding); this.notify(binding, input.documentId)
        return this.snapshot(binding, input.documentId)
      }
      case 'annotations.create': case 'annotations.update': {
        const input = request.input, document = this.observe(binding, input.documentId, input.expectedRevision)
        const before = this.annotations(binding, input.documentId), now = new Date().toISOString()
        for (const attachment of input.attachments ?? []) {
          const issued = this.retained(binding, 'attachments', attachment.id) ?? before.flatMap(item => item.attachments ?? []).find(item => item.id === attachment.id)
          if (!issued || issued.blobId !== attachment.blobId || issued.byteLength !== attachment.byteLength || issued.type !== attachment.type || issued.name !== attachment.name) return fail('forbidden', '批注附件不是此工作区已取得的附件。')
        }
        let after: DocumentAnnotationRecord[]
        const draftIds = request.method === 'annotations.create' ? request.input.attachmentDraftIds ?? [] : []
        if (request.method === 'annotations.create') {
          const input = request.input; this.anchor(document, input.anchor)
          let originals: DocumentAnnotationRecord['attachments'] = []
          if (draftIds.length) {
            const target = this.attachmentTarget(binding, input.documentId)
            let staged: ReturnType<AnnotationDraftAttachments['prepare']>
            try { staged = this.attachmentDrafts.prepare(binding.attachmentOwner.signal, target, draftIds) }
            catch (error) { throw new DocumentsError('forbidden', '批注附件不属于当前文档草稿，批注未修改。', error) }
            originals = await retainStoredAnnotationAttachments(binding.files.root, staged, binding.files.context, target.assertCurrent)
            this.observe(binding, input.documentId, input.expectedRevision)
            if (hash(JSON.stringify(this.annotations(binding, input.documentId))) !== hash(JSON.stringify(before))) return fail('conflict', '文档批注已变化，原附件仍保留在草稿中。')
          }
          const entry = this.entry(binding, input.documentId)
          after = [...before, { id: randomUUID(), documentPath: entry.path, documentTitle: entry.name, quote: input.anchor.quote, note: input.note,
            sourceAnchor: { from: input.anchor.from, to: input.anchor.to, sourceHash: hash(document.markdown) },
            agentMode: 'hint', visibility: 'visible', createdAt: now, updatedAt: now, attachments: [...input.attachments ?? [], ...originals],
            targetRefs: [{ kind: 'document-selection', id: input.documentId, ref: `hbs-document:${input.documentId}`, workspaceId: binding.workspaceId, path: entry.path }] }]
        } else {
          const input = request.input
          if (!before.some(item => item.id === input.annotationId)) return fail('not_found', '批注不存在。')
          after = before.flatMap(item => item.id !== input.annotationId ? [item] : input.remove ? [] : [{ ...item, updatedAt: now,
            ...(input.note === undefined ? {} : { note: input.note }), ...(input.resolved === undefined ? {} : { resolved: input.resolved }),
            ...(input.attachments === undefined ? {} : { attachments: [...input.attachments] }),
            ...(input.reply === undefined ? {} : { replies: [...item.replies ?? [], { id: randomUUID(), note: input.reply, createdAt: now }] }) }])
        }
        this.replaceAnnotations(binding, input.documentId, after)
        for (const id of draftIds) this.attachmentDrafts.discard(binding.attachmentOwner.signal, id)
        document.history.splice(document.cursor); document.history.push({ id: input.commandId, origin: 'annotations', forward: [], inverse: [], annotationsBefore: before, annotationsAfter: after }); document.cursor++
        document.revision = randomUUID(); if (document.markdown === document.diskMarkdown) document.savedRevision = document.revision
        this.persist(binding)
        try { this.notify(binding, input.documentId) } catch (error) { console.warn('[Documents] Annotation notification failed:', error) }
        return this.snapshot(binding, input.documentId)
      }
      case 'references.capture': {
        const input = request.input, document = this.observe(binding, input.documentId, input.expectedRevision); this.anchor(document, input.anchor)
        const snapshot = this.snapshot(binding, input.documentId)
        const annotation = input.annotationId ? snapshot.annotations.find(item => item.id === input.annotationId) : undefined
        if (input.annotationId && !annotation) return fail('not_found', '批注不存在。')
        if (annotation && (annotation.quote !== input.anchor.quote || annotation.anchor && (annotation.anchor.from !== input.anchor.from || annotation.anchor.to !== input.anchor.to))) return fail('conflict', '引用选区与批注的原始位置不一致。')
        const referenceId = randomUUID()
        const reference: HbsDocumentReference = { id: referenceId, documentId: input.documentId, workspaceId: binding.workspaceId, revision: document.revision,
          path: snapshot.entry.path, title: snapshot.entry.name, quote: input.anchor.quote, anchor: clone(input.anchor), source: { workspacePath: binding.files.root, relativePath: snapshot.entry.path,
            document: { workspaceId: binding.workspaceId, documentId: input.documentId, referenceId } }, ...(annotation ? { annotation } : {}) }
        state.references[reference.id] = { ...reference, sourceHash: hash(document.markdown) }; this.persist(binding); return clone(reference)
      }
      case 'references.resolve': {
        const { sourceHash, ...reference } = this.savedReference(binding, request.input.referenceId)
        let entry = state.entries.find(item => item.id === reference.documentId)
        let current: HbsDocumentSnapshot | null = null
        let reconcile = !entry || entry.missing === true
        if (entry && !entry.trashed && !entry.missing) {
          try { if (binding.files.isCatalogDocument(entry.path)) current = this.snapshot(binding, entry.id) }
          catch (error) {
            this.require(binding.bindingId, binding.holder)
            const code = (error as NodeJS.ErrnoException | null)?.code
            reconcile = code === 'ENOENT' || code === 'ENOTDIR'
          }
        }
        // Only source navigation to a missing recorded path needs relocation
        // discovery. Frozen references can always be read independently.
        if (reconcile && !entry?.trashed) {
          try {
            await this.queue(binding, async () => {
              this.require(binding.bindingId, binding.holder)
              await this.catalog(binding)
              this.require(binding.bindingId, binding.holder)
              entry = state.entries.find(item => item.id === reference.documentId)
              if (entry && !entry.trashed && !entry.missing) current = this.snapshot(binding, entry.id)
            })
          } catch { this.require(binding.bindingId, binding.holder) }
        }
        const anchor = reference.anchor
        const location: HbsDocumentReferenceLocation = !current ? { status: 'unavailable' }
          : !anchor || !sourceHash ? { status: 'unrecorded' }
            : current.externalChanged || sourceHash !== hash(current.markdown) || current.markdown.slice(anchor.from, anchor.to) !== anchor.quote ? { status: 'changed' }
              : { status: 'exact', revision: current.revision, anchor: clone(anchor), ...(reference.annotation && current.annotations.some(item => item.id === reference.annotation?.id) ? { annotationId: reference.annotation.id } : {}) }
        return { reference: clone(reference), entry: entry ? this.entryView(entry) : null,
          location,
          status: !current ? 'unavailable' : !current.externalChanged && !current.annotationError && current.revision === reference.revision && current.entry.path === reference.path ? 'current' : 'changed' }
      }
      case 'editing.applyProposal': {
        const input = request.input, proposal = this.retained(binding, 'proposals', input.proposalId)
        if (!proposal || proposal.documentId !== input.documentId || proposal.state !== 'ready') return fail('not_found', '修改提案不可用。')
        if (proposal.baseRevision !== input.expectedRevision) return fail('conflict', 'AI 观察的文档修订已改变。')
        return this.transact(binding, input.documentId, input.expectedRevision, [{ ...proposal.anchor, expectedText: proposal.anchor.quote, insert: proposal.output }], input.commandId, 'ai', proposal.runId)
      }
      default: return fail('unsupported', '此文档方法不可用。')
    }
  }
  private replaceAnnotations(binding: Binding, id: string, annotations: DocumentAnnotationRecord[]) {
    const documentPath = this.entry(binding, id).path
    try {
      replaceDocumentAnnotations(binding.files.root, documentPath, annotations, binding.files.context)
    } catch (error) {
      if (error instanceof DocumentAnnotationPreflightError) {
        if (error.message === 'document_annotations_changed') throw new DocumentsError('conflict', '批注已被其他来源修改，未覆盖现有批注。', error)
        if (error.existingUnsupported) throw new DocumentsError('unavailable', '现有批注包含未识别字段，已保留原文件未覆盖。', error)
        throw new DocumentsError('invalid_input', '批注参数无效，未保存修改。', error)
      }
      throw error
    }
    this.document(binding, id).annotationHash = hash(JSON.stringify(annotations))
  }
  private async propose(binding: Binding, input: Extract<HbsDocumentsRequest, { method: 'editing.propose' }>['input'], selection?: DocumentsModelSelection): Promise<HbsDocumentProposal> {
    if (binding.access !== 'read-write') return fail('forbidden', '此文档能力只允许读取。')
    const prepared = await this.queue(binding, () => {
      this.require(binding.bindingId, binding.holder)
      const document = this.observe(binding, input.documentId, input.expectedRevision); this.anchor(document, input.anchor)
      if (binding.pending.has(input.commandId)) return fail('conflict', '此 AI 操作已在运行。')
      const controller = new AbortController(); binding.pending.set(input.commandId, controller)
      const entry = this.entry(binding, input.documentId)
      return { controller, entry: clone(entry), runId: randomUUID() }
    })
    try {
      const output = await this.ai.generate({ runId: prepared.runId, documentId: input.documentId, path: prepared.entry.path,
        title: prepared.entry.name, quote: input.anchor.quote, instruction: input.instruction, modelId: binding.modelId, selection, signal: prepared.controller.signal })
      return await this.queue(binding, () => {
        this.require(binding.bindingId, binding.holder)
        if (prepared.controller.signal.aborted) return fail('cancelled', 'AI 修改已取消。')
        const proposal = { id: randomUUID(), runId: prepared.runId, documentId: input.documentId, baseRevision: input.expectedRevision, output, state: 'ready' as const, anchor: input.anchor }
        this.state(binding).proposals[proposal.id] = proposal; this.persist(binding)
        return clone(proposal)
      })
    } finally { binding.pending.delete(input.commandId) }
  }
  beginClose(bindingId: string, holder: string): void {
    const binding = this.bindings.get(bindingId)
    if (!binding || binding.holder !== holder) return fail('unavailable', '文档工作区绑定已失效。')
    binding.closing = true
    for (const operation of binding.pending.values()) operation.abort()
  }
  cancelClose(bindingId: string, holder: string): void { const binding = this.bindings.get(bindingId); if (binding?.holder === holder) binding.closing = false }
  /** Renderer loss cannot keep an old generation's call authority alive. */
  abandon(bindingId: string, holder: string): void {
    const binding = this.bindings.get(bindingId)
    if (binding?.holder !== holder) return
    binding.closing = true
    for (const operation of binding.pending.values()) operation.abort()
    this.releaseBinding(binding)
  }
  private releaseBinding(binding: Binding): void {
    this.bindings.delete(binding.bindingId)
    binding.attachmentOwner.abort()
    if (![...this.bindings.values()].some(item => item.workspaceId === binding.workspaceId)) {
      this.watchers.get(binding.workspaceId)?.(); this.watchers.delete(binding.workspaceId); this.states.delete(binding.workspaceId)
    }
    if (![...this.bindings.values()].some(item => item.files === binding.files)) binding.files.release()
  }
  finishClose(bindingId: string, holder: string): void {
    const binding = this.bindings.get(bindingId)
    if (!binding || binding.holder !== holder || !binding.closing) return fail('unavailable', '文档退出绑定已失效。')
    this.releaseBinding(binding)
  }
  async close(bindingId: string, holder: string, pending: readonly { documentId: string; baseRevision: string; markdown: string }[] = [], options: { retainBinding?: boolean } = {}): Promise<{ saved: boolean; recovery: boolean }> {
    const binding = this.bindings.get(bindingId)
    if (!binding || binding.holder !== holder) return fail('unavailable', '文档工作区绑定已失效。')
    binding.closing = true
    return this.queue(binding, () => {
      for (const draft of pending) {
        if (!binding.opened.has(draft.documentId)) fail('forbidden', '不能保存未绑定文档的退出草稿。')
        if (binding.access !== 'read-write') fail('forbidden', '只读视图不能提交退出草稿。')
        const document = this.document(binding, draft.documentId)
        if (draft.markdown !== document.markdown && !(document.recoveries ?? []).some(item => item.markdown === draft.markdown && item.baseRevision === draft.baseRevision)) {
          document.recoveries = [...document.recoveries ?? [], { id: randomUUID(), markdown: draft.markdown, baseRevision: draft.baseRevision }]
        }
      }
      this.persist(binding)
      let saved = true
      if (binding.access === 'read-write') for (const id of binding.opened) { try { this.flush(binding, id) } catch { saved = false } }
      for (const operation of binding.pending.values()) operation.abort()
      if (!options.retainBinding) this.releaseBinding(binding)
      return { saved, recovery: !saved || pending.length > 0 }
    })
  }
  dispose(): void {
    for (const release of this.watchers.values()) release()
    this.watchers.clear()
    for (const binding of this.bindings.values()) { binding.attachmentOwner.abort(); for (const pending of binding.pending.values()) pending.abort(); binding.files.release() }
    this.bindings.clear(); this.listeners.clear()
  }
}
