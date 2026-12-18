// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent, MessageBoxOptions } from 'electron'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import { DOCUMENT_ANNOTATION_STORAGE_CHANNELS, type DocumentAnnotationStorageSnapshot } from '@shared/documents/documentAnnotationStorage'
import type { DocumentAnnotationRecord } from '@shared/documents/documentAnnotations'
import { FILE_ANNOTATION_CHANNELS, type FileAnnotationAttachmentDraft, type FileAnnotationMutation, type FileAnnotationMutationResult, type FileAnnotationSnapshot } from '@shared/workspace/fileAnnotations'
import { CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, WORKBOOK_PREVIEW_CLOSE_CHANNEL, WORKBOOK_PREVIEW_OPEN_CHANNEL, WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL } from '@shared/workspace/officeFilePreview'
import { ATTACHMENT_OFFICE_LAYOUT_CHANNEL } from '@shared/workspace/officeLayoutPreview'
import {
  WORKSPACE_GIT_COMMIT_CHANNEL,
  WORKSPACE_GIT_REVIEW_CHANNEL,
  WORKSPACE_GIT_REVIEW_MUTATE_CHANNEL,
  WORKSPACE_GIT_SUMMARY_CHANNEL,
  WORKSPACE_GIT_SYNC_CHANNEL,
  WORKSPACE_GIT_SYNC_STATE_CHANNEL,
  type WorkspaceGitReviewMutationResult,
  type WorkspaceGitReviewSnapshot,
  type WorkspaceGitSummary,
  type WorkspaceGitSyncResult,
  type WorkspaceGitSyncState,
} from '@shared/workspace/workspaceGitReview'
import { WORKSPACE_GIT_TRUST_CHANNELS, type WorkspaceGitTrustState } from '@shared/workspace/workspaceGitTrust'

const ports = vi.hoisted(() => ({
  storageRoot: '',
  destination: '',
  showMessageBox: vi.fn(),
  locale: vi.fn(() => 'zh-CN'),
  gitTrustInspect: vi.fn(),
  gitTrustPrepare: vi.fn(),
  gitTrustWrite: vi.fn(),
  gitTrustBeforeWrite: vi.fn(),
  officeReads: vi.fn(),
  officeLayouts: vi.fn(),
  coordinatorLoaded: vi.fn(),
  coordinatorConstructed: vi.fn(),
  coordinatorReserve: vi.fn(() => ({ requestId: 'request', newSessionId: 'session' })),
  coordinatorComplete: vi.fn(async (_input: unknown) => ({ status: 'completed', normalizedResultText: 'Edited text' })),
  coordinatorCancel: vi.fn(),
}))

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock({
  app: { getPath: () => process.cwd(), isPackaged: false, getPreferredSystemLanguages: () => ['en-US'] },
  dialog: {
    showSaveDialog: async () => ({ filePath: ports.destination, canceled: false }),
    showMessageBox: ports.showMessageBox,
  },
}).electronMock)

vi.mock('../../services/persistence/app-storage-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/persistence/app-storage-paths')>()
  return {
    ...actual,
    resolveAppStorageBaseDir: () => (ports.storageRoot ? ports.storageRoot : actual.resolveAppStorageBaseDir()),
  }
})

vi.mock('../../services/config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/config/config-store')>(),
  loadConfig: () => ({}),
  loadLocalePreference: ports.locale,
}))

vi.mock('../../services/workspace/git/workspace-git-user-trust-service', () => ({
  WorkspaceGitUserTrustService: class {
    inspect = ports.gitTrustInspect
    prepare = ports.gitTrustPrepare
  },
}))

vi.mock('../../services/workspace/files/office-file-preview', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/workspace/files/office-file-preview')>(),
  readChatAttachmentOfficePreview: ports.officeReads,
}))

vi.mock('../../services/workspace/files/office-layout-preview', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/workspace/files/office-layout-preview')>(),
  getOfficeLayoutPreviewService: () => ({ attachment: ports.officeLayouts }),
}))

vi.mock('../../services/chat/selection-ai/selection-ai-persisted-run-coordinator', () => {
  ports.coordinatorLoaded()
  return {
    SelectionAiPersistedRunCoordinator: class {
      constructor() { ports.coordinatorConstructed() }
      reserve = ports.coordinatorReserve
      complete = ports.coordinatorComplete
      cancel = ports.coordinatorCancel
    },
  }
})

import { ExtensionManager } from '../../services/extensions/extension-manager'
import { getExtensionWorkbenchDomain } from '../../services/extensions/extension-workbench-domain'
import { AgentHookRuntime, installAgentHookRuntime } from '../../services/harness/hooks/agent-hook-runtime'
import { createRuntimeOutputDecoder, createRuntimeProcessLocaleGuard } from '../../services/harness/runtime-control/runtime-locale-guard'
import { releaseMainWorkspaceToolExecutionContext } from '../../services/sandbox/execution-context/tool-execution-context'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  createMainOwnedWorkspaceSidecarAuthorityHost,
  issueMainOwnedWorkspaceContext,
} from '../../services/workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import { WorkspaceGitReviewService } from '../../services/workspace/git/workspace-git-review-service'
import { installWorkspaceRuntimeLocaleGuardPort } from '../../services/workspace/registry/runtime-locale-guard-port'
import { runWorkspaceGit } from '../../services/workspace/registry/workspace-git-process'
import { installWorkspaceSidecarAuthorityHost } from '../../services/workspace/sidecars/workspace-sidecar-authority-port'
import { WorkspaceManager } from '../../services/workspace/workspace-manager'
import { assertHostPinnedMainFrame } from '../runtime/host-pinned-app-trust'
import { registerFileAnnotationHandlers } from './file-annotation-handler'
import { registerWorkspaceGitReviewHandlers } from './workspace-git-review-handler'
import { registerWorkspaceGitTrustHandlers } from './workspace-git-trust-handler'
import { registerWorkspaceOfficePreviewHandlers } from './workspace-office-preview-handler'

describe('File and Document annotation IPC authority', () => {
  const cleanup: Array<() => void | Promise<void>> = []
  const activePorts: Array<() => void> = []
  const releaseActivePorts = () => { for (const release of activePorts.splice(0).reverse()) release() }

  afterEach(async () => {
    releaseActivePorts()
    vi.restoreAllMocks()
    ports.storageRoot = ''
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  function fixture() {
    releaseActivePorts()
    const parent = path.resolve('.tmp/test-artifacts')
    const artifacts = path.join(parent, `file-annotations-${randomUUID()}`)
    const root = path.join(artifacts, 'workspace')
    ports.storageRoot = path.join(artifacts, 'app-storage')
    ports.destination = path.join(artifacts, 'saved-original.pdf')
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(root, 'docs/file.txt'), 'original workspace file')
    cleanup.push(async () => {
      if (path.dirname(artifacts) === parent) await fs.promises.rm(artifacts, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    })
    const workspace = { id: randomUUID(), name: 'Annotation workspace', path: fs.realpathSync.native(root), branch: 'main' }
    const dependencies = { loadWorkspaces: () => [workspace] }
    const baseAuthority = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
    const fileReads = vi.fn(baseAuthority.readHostReadableFile)
    const authority = { ...baseAuthority, readHostReadableFile: fileReads }
    activePorts.push(installWorkspaceFilesystemAuthorityPort(authority))
    activePorts.push(installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(dependencies)))
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode: 'workspace-write', sessionId: `annotation-${randomUUID()}` })
    const readContext = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode: 'read-only', sessionId: `annotation-read-${randomUUID()}` })
    activePorts.push(() => releaseMainWorkspaceToolExecutionContext(context), () => releaseMainWorkspaceToolExecutionContext(readContext))
    const handlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>()
    registerFileAnnotationHandlers({
      handle: (channel, listener) => handlers.set(channel, listener),
      filesystemAuthority: authority,
      withWorkspace: (payload, mode, keys, operation) => {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid_payload')
        const record = payload as Record<string, unknown>
        if (Object.keys(record).some((key) => !keys.includes(key)) || record.folderPath !== workspace.path) throw new Error('invalid_workspace_request')
        return Promise.resolve(operation({ record, workspace, context: mode === 'workspace-write' ? context : readContext, requestContext: null }))
      },
    })
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    const invoke = async <T>(channel: string, input: Record<string, unknown> = {}, source = sender): Promise<T> =>
      await handlers.get(channel)!({ sender: source } as unknown as IpcMainInvokeEvent, { folderPath: workspace.path, relativePath: 'docs/file.txt', ...input }) as T
    const draft = async <T>(input: Record<string, unknown>): Promise<T> => (
      input.action === 'begin'
        ? invoke<T>(FILE_ANNOTATION_CHANNELS.attachmentDraft, input)
        : await handlers.get(FILE_ANNOTATION_CHANNELS.attachmentDraft)!({ sender } as unknown as IpcMainInvokeEvent, input) as T
    )
    const invokeDocuments = async (channel: string, input: Record<string, unknown> = {}) =>
      await handlers.get(channel)!({} as IpcMainInvokeEvent, { folderPath: workspace.path, ...input }) as DocumentAnnotationStorageSnapshot
    const mutate = (mutation: FileAnnotationMutation) => invoke<FileAnnotationMutationResult>(FILE_ANNOTATION_CHANNELS.mutate, { mutation })
    const list = (cursor?: string) => invoke<FileAnnotationSnapshot>(FILE_ANNOTATION_CHANNELS.list, cursor ? { cursor } : {})
    const read = (annotationId: string) => invoke<DocumentAnnotationRecord>(FILE_ANNOTATION_CHANNELS.read, { annotationId })
    const paths = (id: string) => {
      const base = path.join(workspace.path, '.hongbaoshu/file-annotations')
      const directory = path.join(base, fs.readdirSync(base).find(name => name !== '.gitignore')!)
      const index = path.join(directory, 'threads', `${id}.json`)
      const stored = JSON.parse(fs.readFileSync(index, 'utf8')) as { bodyHash: string; summary: Record<string, unknown>; [key: string]: unknown }
      return { directory, index, stored, body: path.join(directory, 'records', `${stored.bodyHash}.json`) }
    }
    return { root: workspace.path, artifacts, authority, fileReads, context, readContext, invoke, invokeDocuments, mutate, list, read, paths, sender, draft }
  }

  it('saves, stages, chunks, exports, and reopens annotations and native/pasted originals beyond memory/chat quotas', async () => {
    const h = fixture()
    vi.spyOn(process, 'availableMemory').mockReturnValue(1)
    const content = Buffer.from('完整附件😀'.repeat(10000)).toString('base64')
    const note = '完整批注'.repeat(10000)
    const saved = await h.mutate({ action: 'create', note, quote: 'source', attachments: [{ type: 'file', name: 'proof.txt', content }] })
    expect((await h.list()).items.map(item => item.id)).toEqual([saved.changedAnnotationId])
    const reopened = await h.read(saved.changedAnnotationId)
    expect(reopened.note).toBe(note)
    await expect(h.invoke(FILE_ANNOTATION_CHANNELS.attachment, { annotationId: reopened.id, attachmentId: reopened.attachments![0].id })).resolves.toMatchObject({ content })
    await h.mutate({ action: 'update', annotationId: reopened.id, note: 'edited', attachments: [{ type: 'file', name: 'same.txt', content }] })
    expect((await h.read(reopened.id)).attachments).toHaveLength(2)

    const sourcePath = path.join(h.artifacts, 'large-proof.pdf')
    const byteLength = 43 * 1024 * 1024
    const fd = fs.openSync(sourcePath, 'wx')
    try { fs.ftruncateSync(fd, byteLength); fs.writeSync(fd, Buffer.from('last bytes'), 0, 10, byteLength - 10) } finally { fs.closeSync(fd) }
    const staged = await h.invoke<FileAnnotationAttachmentDraft>(FILE_ANNOTATION_CHANNELS.stageAttachment, { sourcePath })
    expect(staged).toMatchObject({ name: 'large-proof.pdf', byteLength })
    const mutation: FileAnnotationMutation = { action: 'create', note: 'Evidence', quote: '', attachmentDraftIds: [staged.id] }
    await expect(h.invoke(FILE_ANNOTATION_CHANNELS.mutate, { relativePath: 'docs/other.txt', mutation })).rejects.toThrow('draft_not_owned')
    await expect(h.invoke(FILE_ANNOTATION_CHANNELS.mutate, { mutation }, Object.assign(new EventEmitter(), { isDestroyed: () => false }))).rejects.toThrow('draft_not_found')
    const largeSaved = await h.mutate(mutation)
    h.sender.emit('render-process-gone')
    const largeAttachment = (await h.read(largeSaved.changedAnnotationId)).attachments![0]
    expect(largeAttachment).toMatchObject({ id: staged.id, byteLength })
    expect(largeAttachment).not.toHaveProperty('storedFile')
    const exported = await h.invoke<{ path: string }>(FILE_ANNOTATION_CHANNELS.saveAttachment, { annotationId: largeSaved.changedAnnotationId, attachmentId: largeAttachment.id })
    expect(exported.path).toBe(ports.destination)
    const copy = fs.openSync(exported.path, 'r')
    const last = Buffer.alloc(10)
    try { fs.readSync(copy, last, 0, last.length, byteLength - last.length) } finally { fs.closeSync(copy) }
    expect(last.toString()).toBe('last bytes')
    expect(fs.statSync(exported.path).size).toBe(byteLength)
    const chat = await h.invoke<ChatUserTurnDraftAttachment>(FILE_ANNOTATION_CHANNELS.attachment, { annotationId: largeSaved.changedAnnotationId, attachmentId: largeAttachment.id, retainOriginal: true })
    expect(chat).toMatchObject({ type: 'file', content: '', storedFile: { byteLength, sha256: `sha256:${largeAttachment.blobId}` } })

    const avifDraft = await h.draft<FileAnnotationAttachmentDraft>({ action: 'begin', name: 'clipboard.avif', mimeType: 'image/avif', byteLength: 3 })
    const bytes = Uint8Array.of(1, 2, 3).buffer
    await expect(h.draft({ action: 'append', id: avifDraft.id, offset: 1, bytes })).rejects.toThrow('chunk_invalid')
    await h.draft({ action: 'append', id: avifDraft.id, offset: 0, bytes })
    await h.draft({ action: 'finish', id: avifDraft.id })
    const avifSaved = await h.mutate({ action: 'create', quote: '', note: '', attachmentDraftIds: [avifDraft.id] })
    expect(await h.invoke<ChatUserTurnDraftAttachment>(FILE_ANNOTATION_CHANNELS.attachment, { annotationId: avifSaved.changedAnnotationId, attachmentId: avifDraft.id }))
      .toMatchObject({ type: 'image', mimeType: 'image/avif', content: 'AQID' })
    h.sender.emit('destroyed')
  })

  it('routes Documents snapshots with CAS, isolates legacy manifest bytes, preserves future fields, and rolls back failed index commits', async () => {
    const h = fixture()
    const initial = await h.invokeDocuments(DOCUMENT_ANNOTATION_STORAGE_CHANNELS.read)
    const annotation: DocumentAnnotationRecord = {
      id: 'legacy-id', documentPath: 'docs/file.txt', quote: 'original', note: '内容😀'.repeat(350_000),
      agentMode: 'hint', visibility: 'visible', createdAt: '2026-10-20', updatedAt: '2026-10-20',
    }
    const manifest = { version: 1, annotations: [annotation] }
    const saved = await h.invokeDocuments(DOCUMENT_ANNOTATION_STORAGE_CHANNELS.write, { manifest, expectedRevision: initial.revision })
    expect(saved.manifest).toEqual(manifest)
    await expect(h.invokeDocuments(DOCUMENT_ANNOTATION_STORAGE_CHANNELS.write, { manifest: initial.manifest, expectedRevision: initial.revision })).rejects.toThrow('document_annotations_changed')
    const legacy = path.join(h.root, '.hongbaoshu/document-annotations.json')
    const source = fs.readFileSync(legacy)
    await expect(h.invokeDocuments(DOCUMENT_ANNOTATION_STORAGE_CHANNELS.write, { manifest: { ...manifest, future: 'retain' }, expectedRevision: saved.revision })).rejects.toThrow('document_annotations_payload_invalid')
    expect(fs.readFileSync(legacy)).toEqual(source)

    const legacyBytes = '{"version":999,"unknownFutureDocumentData":"must stay byte-identical"}'
    fs.writeFileSync(legacy, legacyBytes)
    const quote = `  ${'完整原文\r\n'.repeat(180_000)}  `
    const note = `\t${'完整批注\n'.repeat(200_000)}`
    const created = await h.mutate({ action: 'create', quote, note, sourceLabel: '完整来源 '.repeat(2_000), selection: { startLine: 2, endLine: 7 }, attachments: [{ type: 'file', name: 'original.txt', mimeType: 'text/plain', content: Buffer.from('original attachment bytes').toString('base64') }] })
    expect((await h.read(created.changedAnnotationId))).toMatchObject({ quote, note })
    const page = await h.list()
    expect(page.items[0].quotePreview.length).toBeLessThan(quote.length)
    expect(page.items[0]).not.toHaveProperty('quote')
    if (process.platform === 'win32') {
      expect((await h.invoke<FileAnnotationSnapshot>(FILE_ANNOTATION_CHANNELS.list, { relativePath: 'DOCS\\FILE.TXT' })).items.map(i => i.id)).toEqual([created.changedAnnotationId])
    }
    await h.mutate({ action: 'reply', annotationId: created.changedAnnotationId, note: `${note}reply` })
    await h.mutate({ action: 'resolve', annotationId: created.changedAnnotationId, resolved: true })
    expect((await h.list()).items[0]).toMatchObject({ resolved: true, attachmentCount: 1, replyCount: 1 })
    expect(fs.readFileSync(legacy, 'utf8')).toBe(legacyBytes)

    // Future-field preservation & atomic rename failure rollback
    let located = h.paths(created.changedAnnotationId)
    const body = JSON.parse(fs.readFileSync(located.body, 'utf8')) as { version: number; annotation: Record<string, unknown>; [key: string]: unknown }
    body.futureEnvelope = { kept: true }
    body.annotation.futureAnnotation = ['kept']
    const bytes = Buffer.from(JSON.stringify(body))
    const hash = createHash('sha256').update(bytes).digest('hex')
    fs.writeFileSync(path.join(located.directory, 'records', `${hash}.json`), bytes)
    located.stored.bodyHash = hash
    located.stored.futureIndex = { kept: true }
    located.stored.summary.futureSummary = 'kept'
    fs.writeFileSync(located.index, JSON.stringify(located.stored))
    await h.mutate({ action: 'update', annotationId: created.changedAnnotationId, note: 'edited' })
    located = h.paths(created.changedAnnotationId)
    expect(located.stored).toMatchObject({ futureIndex: { kept: true }, summary: { futureSummary: 'kept', notePreview: 'edited' } })
    expect(JSON.parse(fs.readFileSync(located.body, 'utf8'))).toMatchObject({ futureEnvelope: { kept: true }, annotation: { futureAnnotation: ['kept'], note: 'edited' } })
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('simulated index commit failure') })
    await expect(h.mutate({ action: 'update', annotationId: created.changedAnnotationId, note: 'failed-edit' })).rejects.toThrow('simulated index commit failure')
    expect((await h.read(created.changedAnnotationId)).note).toBe('edited')

    body.version = 2
    const futureBytes = Buffer.from(JSON.stringify(body))
    const futureHash = createHash('sha256').update(futureBytes).digest('hex')
    fs.writeFileSync(path.join(located.directory, 'records', `${futureHash}.json`), futureBytes)
    located.stored.bodyHash = futureHash
    const indexBytes = JSON.stringify(located.stored)
    fs.writeFileSync(located.index, indexBytes)
    await expect(h.mutate({ action: 'update', annotationId: created.changedAnnotationId, note: 'must not replace' })).rejects.toThrow('file_annotation_body_unsupported')
    expect(fs.readFileSync(located.index, 'utf8')).toBe(indexBytes)

    releaseMainWorkspaceToolExecutionContext(h.context)
    await expect(h.invokeDocuments(DOCUMENT_ANNOTATION_STORAGE_CHANNELS.write, { manifest, expectedRevision: saved.revision })).rejects.toThrow()
  })

  it('pages >4096 threads lazily, detects stale cursors, isolates malformed pages, rejects traversal/junctions, and detects in-flight races', async () => {
    const h = fixture()
    const created = await h.mutate({ action: 'create', quote: 'source', note: 'first' })
    const located = h.paths(created.changedAnnotationId)
    const originalBody = JSON.parse(fs.readFileSync(located.body, 'utf8')) as { annotation: Record<string, unknown>; [key: string]: unknown }
    for (let index = 1; index < 4101; index += 1) {
      const id = randomUUID()
      const body = Buffer.from(JSON.stringify({ ...originalBody, annotation: { ...originalBody.annotation, id, note: `note ${index}` } }))
      const bodyHash = createHash('sha256').update(body).digest('hex')
      fs.writeFileSync(path.join(located.directory, 'records', `${bodyHash}.json`), body)
      fs.writeFileSync(path.join(located.directory, 'threads', `${id}.json`), JSON.stringify({ ...located.stored, id, bodyHash, summary: { ...located.stored.summary, id, notePreview: `note ${index}` } }))
    }
    const reads = h.fileReads.mockClear()
    const first = await h.list()
    expect(first.items.length).toBeLessThan(4101)
    expect(first.nextCursor).toBeTypeOf('string')
    expect(reads.mock.calls.every(([input]) => input.target.absolutePath.includes(`${path.sep}threads${path.sep}`))).toBe(true)
    const ids = new Set(first.items.map((item) => item.id))
    let cursor = first.nextCursor
    while (cursor) {
      const page = await h.list(cursor)
      for (const item of page.items) { expect(ids.has(item.id)).toBe(false); ids.add(item.id) }
      cursor = page.nextCursor
    }
    expect(ids.size).toBe(4101)
    await h.mutate({ action: 'create', quote: 'new source', note: 'new note' })
    await expect(h.list(first.nextCursor!)).rejects.toThrow('file_annotations_cursor_stale')
  }, 60_000)

  it('isolates malformed pages, rejects traversal/junctions, and flags in-flight index mutations', async () => {
    const h1 = fixture()
    const first = await h1.mutate({ action: 'create', quote: 'source', note: 'first' })
    const second = await h1.mutate({ action: 'create', quote: 'source', note: 'second' })
    await expect(h1.invoke(FILE_ANNOTATION_CHANNELS.read, { annotationId: '../escape' })).rejects.toThrow('file_annotation_id_invalid')
    await expect(h1.invoke(FILE_ANNOTATION_CHANNELS.list, { relativePath: '../../outside.txt' })).rejects.toThrow()
    expect(await h1.mutate({ action: 'delete', annotationId: first.changedAnnotationId })).toEqual({ annotation: null, changedAnnotationId: first.changedAnnotationId })
    const { directory, index } = h1.paths(second.changedAnnotationId)
    const readImpl = h1.fileReads.getMockImplementation()!
    h1.fileReads.mockImplementationOnce(input => { fs.writeFileSync(index, 'different bytes while opening'); return readImpl(input) })
    await expect(h1.list()).rejects.toThrow(/identity|changed/iu)

    const outside = path.join(h1.artifacts, 'outside')
    fs.mkdirSync(outside)
    fs.renameSync(path.join(directory, 'threads'), path.join(directory, 'saved-threads'))
    fs.symlinkSync(outside, path.join(directory, 'threads'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(h1.list()).rejects.toThrow(/symbolic link|junction|reparse/iu)
    expect(fs.readdirSync(outside)).toEqual([])

    const h2 = fixture()
    const healthy = await h2.mutate({ action: 'create', quote: 'source', note: 'healthy' })
    const damaged = await h2.mutate({ action: 'create', quote: 'source', note: 'damaged' })
    const loc2 = h2.paths(damaged.changedAnnotationId)
    fs.writeFileSync(loc2.index, '{"unknown": future data')
    fs.mkdirSync(path.join(loc2.directory, 'threads', 'unexpected-directory.json'))
    const outside2 = path.join(h2.artifacts, 'outside-thread-index')
    fs.mkdirSync(outside2)
    fs.writeFileSync(path.join(outside2, 'unrelated.json'), '{"data":"keep"}')
    fs.symlinkSync(outside2, path.join(loc2.directory, 'threads', 'unrelated-link'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(await h2.list()).toMatchObject({ items: [{ id: healthy.changedAnnotationId, notePreview: 'healthy' }], skippedEntries: 3, nextCursor: null })
    await expect(h2.read(damaged.changedAnnotationId)).rejects.toThrow('file_annotation_json_invalid')
    await expect(h2.mutate({ action: 'delete', annotationId: damaged.changedAnnotationId })).rejects.toThrow('file_annotation_json_invalid')

    const h3 = fixture()
    const valid = await h3.mutate({ action: 'create', quote: 'source', note: 'valid' })
    const loc3 = h3.paths(valid.changedAnnotationId)
    const threads = path.join(loc3.directory, 'threads')
    for (let i = 0; i < 105; i += 1) fs.writeFileSync(path.join(threads, `${randomUUID()}.json`), 'bad')
    const dir = fs.opendirSync(threads)
    const ordered: string[] = []
    try { for (let entry = dir.readSync(); entry; entry = dir.readSync()) ordered.push(entry.name) } finally { dir.closeSync() }
    const last = ordered.at(-1)!
    const healthyId = last.slice(0, -5)
    const original = JSON.parse(fs.readFileSync(loc3.body, 'utf8')) as { annotation: DocumentAnnotationRecord }
    const body = JSON.stringify({ ...original, annotation: { ...original.annotation, id: healthyId } })
    const bodyHash = createHash('sha256').update(body).digest('hex')
    fs.writeFileSync(loc3.index, 'bad')
    fs.writeFileSync(path.join(loc3.directory, 'records', `${bodyHash}.json`), body)
    fs.writeFileSync(path.join(threads, last), JSON.stringify({ ...loc3.stored, id: healthyId, bodyHash, summary: { ...loc3.stored.summary, id: healthyId } }))
    const page1 = await h3.list()
    expect(page1).toMatchObject({ items: [], skippedEntries: 100, nextCursor: expect.any(String) })
    expect(await h3.list(page1.nextCursor!)).toMatchObject({ items: [{ id: healthyId }], skippedEntries: 5, nextCursor: null })
  })
})

describe('Git review, discard recovery, and extension Diff domain IPC', { timeout: 30_000 }, () => {
  const cleanups: Array<() => Promise<void> | void> = []
  type WorkspaceInvocation = Parameters<Parameters<Parameters<typeof registerWorkspaceGitReviewHandlers>[0]['withWorkspace']>[3]>[0]

  beforeAll(() => installWorkspaceRuntimeLocaleGuardPort({ createRuntimeProcessLocaleGuard, createRuntimeOutputDecoder }))
  afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean() }, 30_000)

  async function fixture(
    generateCommitMessage?: Parameters<typeof registerWorkspaceGitReviewHandlers>[0]['generateCommitMessage'],
    maxInlineFileBytes?: number,
  ) {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(parent, { recursive: true })
    const root = await fs.promises.mkdtemp(path.join(parent, 'git-review-handler-'))
    cleanups.push(async () => {
      if (!root.startsWith(`${parent}${path.sep}`)) throw new Error('Unexpected cleanup target')
      await fs.promises.rm(root, { recursive: true, force: true })
    })
    const workspace = { id: 'git-review-test', name: 'Git review test', path: root, branch: 'main' }
    const dependencies = { loadWorkspaces: () => [workspace] }
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
    cleanups.push(installWorkspaceFilesystemAuthorityPort(authority))
    cleanups.push(installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(dependencies)))
    const manager = new WorkspaceManager()
    const run: ConstructorParameters<typeof WorkspaceGitReviewService>[0] = (cwd, args, options) => runWorkspaceGit(cwd, [
      '-c', 'user.name=Git Review Tests', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false',
      '-c', 'commit.gpgSign=false', '-c', `core.hooksPath=${path.join(root, '.git', 'no-hooks')}`, ...args,
    ], { configuration: 'user-action', ...options })
    const git = async (args: string[]) => { const result = await run(root, args); if (result.exitCode) throw new Error(result.stderr); return result.stdout }
    await git(['init', '--initial-branch=main'])
    await fs.promises.writeFile(path.join(root, 'document.txt'), 'before\n')
    await git(['add', '--', 'document.txt'])
    await git(['commit', '-m', 'baseline'])
    const handlers = new Map<string, (event: never, payload: unknown) => unknown>()
    registerWorkspaceGitReviewHandlers({
      generateCommitMessage,
      handle: (channel, callback) => handlers.set(channel, callback),
      withWorkspace: async <T>(payload: unknown, mode: 'read-only' | 'workspace-write', keys: readonly string[], operation: (input: WorkspaceInvocation) => T): Promise<Awaited<T>> => {
        const record = payload as Record<string, unknown>
        if (record.folderPath !== root || Object.keys(record).some((key) => !keys.includes(key))) throw new Error('workspace_request_invalid')
        const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode: mode, actor: 'user', persistence: 'workspace' })
        try { return await operation({ record, workspace, context, requestContext: { workspaceId: workspace.id, workspaceRoot: root, actor: 'user', source: 'diff-view' } }) }
        finally { releaseMainWorkspaceToolExecutionContext(context) }
      },
      filesystemAuthority: authority,
      manager,
      review: new WorkspaceGitReviewService(run, maxInlineFileBytes),
    })
    const read = () => handlers.get(WORKSPACE_GIT_REVIEW_CHANNEL)!({} as never, { folderPath: root }) as Promise<WorkspaceGitReviewSnapshot>
    const discard = (snapshot: WorkspaceGitReviewSnapshot, filePath = 'document.txt') =>
      handlers.get(WORKSPACE_GIT_REVIEW_MUTATE_CHANNEL)!({} as never, { folderPath: root, expectedRevision: snapshot.revision, action: 'discard', path: filePath }) as Promise<WorkspaceGitReviewMutationResult>
    return { root, manager, dependencies, workspace, read, discard, handlers, git }
  }

  it('handles sync, status summary, generated/explicit commits, before-commit cancellation, and non-repo folders', async () => {
    const generate = vi.fn(async ({ snapshot }: { snapshot: WorkspaceGitReviewSnapshot }) => {
      expect(snapshot.files[0].staged?.diffText).toContain('actual changed behavior')
      return 'Generated from actual changes'
    })
    const { root, read, handlers, git, manager, dependencies, workspace } = await fixture(generate)

    const state = await handlers.get(WORKSPACE_GIT_SYNC_STATE_CHANNEL)!({} as never, { folderPath: root }) as WorkspaceGitSyncState
    expect(state).toMatchObject({ branch: 'main', upstream: null, remotes: [], operation: null })
    const syncInput = { folderPath: root, expectedRevision: (await read()).revision, expectedSyncRevision: state.revision }
    await expect(handlers.get(WORKSPACE_GIT_SYNC_CHANNEL)!({} as never, { ...syncInput, action: 'reset' })).rejects.toThrow('workspace_git_sync_request_invalid')
    await expect(handlers.get(WORKSPACE_GIT_SYNC_CHANNEL)!({} as never, { ...syncInput, action: 'pull', strategy: '--force' })).rejects.toThrow('workspace_git_sync_request_invalid')
    const added = await handlers.get(WORKSPACE_GIT_SYNC_CHANNEL)!({} as never, { ...syncInput, action: 'add-remote', remote: 'fixture', url: root }) as WorkspaceGitSyncResult
    expect(added.ok, added.error).toBe(true)
    expect((await git(['remote'])).trim()).toBe('fixture')

    await git(['switch', '-c', 'feature/observed'])
    await fs.promises.writeFile(path.join(root, 'document.txt'), 'actual changed behavior\n')
    const summary = await handlers.get(WORKSPACE_GIT_SUMMARY_CHANNEL)!({} as never, { folderPath: root }) as WorkspaceGitSummary
    expect(summary).toMatchObject({ branch: 'feature/observed', files: [{ path: 'document.txt', status: 'modified', indexStatus: ' ', worktreeStatus: 'M' }] })
    await expect(handlers.get(WORKSPACE_GIT_SUMMARY_CHANNEL)!({} as never, { folderPath: root, arbitrary: true })).rejects.toThrow('workspace_request_invalid')

    const commit = (snapshot: WorkspaceGitReviewSnapshot, message: string) =>
      handlers.get(WORKSPACE_GIT_COMMIT_CHANNEL)!({} as never, { folderPath: root, expectedRevision: snapshot.revision, message, includeUnstaged: true }) as Promise<WorkspaceGitReviewMutationResult>
    expect((await commit(await read(), '')).ok).toBe(true)
    expect(await git(['log', '-1', '--format=%s'])).toBe('Generated from actual changes\n')
    await fs.promises.writeFile(path.join(root, 'document.txt'), 'manual change\n')
    expect((await commit(await read(), 'My exact message')).ok).toBe(true)
    expect(await git(['log', '-1', '--format=%s'])).toBe('My exact message\n')
    expect(generate).toHaveBeenCalledOnce()

    await fs.promises.writeFile(path.join(root, 'document.txt'), 'hooked change\n')
    const execute = vi.fn<NonNullable<ConstructorParameters<typeof AgentHookRuntime>[0]['execute']>>(input =>
      new Promise(resolve => input.signal!.addEventListener('abort', () => resolve({ exitCode: null, stdout: '', stderr: '', error: 'aborted' }), { once: true })),
    )
    cleanups.push(installAgentHookRuntime(new AgentHookRuntime({
      read: () => [{ id: 'commit', name: 'Before commit', event: 'BeforeCommit', command: 'wait', enabled: true }],
      execute, completed: vi.fn(),
    })))
    const beforeHead = await git(['rev-parse', 'HEAD'])
    const sender = new EventEmitter()
    const pendingCommit = handlers.get(WORKSPACE_GIT_COMMIT_CHANNEL)!({ sender } as never, {
      folderPath: root, expectedRevision: (await read()).revision, message: 'Do not commit', includeUnstaged: true,
    }) as Promise<WorkspaceGitReviewMutationResult>
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
    sender.emit('destroyed')
    await expect(pendingCommit).resolves.toMatchObject({ ok: false, error: 'workspace_git_commit_cancelled' })
    expect(await git(['rev-parse', 'HEAD'])).toBe(beforeHead)

    // Plain non-repository structured result
    const plainHandlers = new Map<string, (event: never, payload: unknown) => unknown>()
    registerWorkspaceGitReviewHandlers({
      handle: (channel, callback) => plainHandlers.set(channel, callback),
      withWorkspace: async <T>(payload: unknown, mode: 'read-only' | 'workspace-write', keys: readonly string[], operation: (input: WorkspaceInvocation) => T): Promise<Awaited<T>> => {
        const record = payload as Record<string, unknown>
        if (record.folderPath !== root || Object.keys(record).some((key) => !keys.includes(key))) throw new Error('workspace_request_invalid')
        const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode: mode, actor: 'user', persistence: 'workspace' })
        try { return await operation({ record, workspace, context, requestContext: { workspaceId: workspace.id, workspaceRoot: root, actor: 'user', source: 'diff-view' } }) }
        finally { releaseMainWorkspaceToolExecutionContext(context) }
      },
      filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies),
      manager,
      review: new WorkspaceGitReviewService(async () => ({ stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', exitCode: 128 })),
    })
    await expect(plainHandlers.get(WORKSPACE_GIT_SUMMARY_CHANNEL)!({} as never, { folderPath: root })).resolves.toEqual({ notGitRepository: true })
    await expect(plainHandlers.get(WORKSPACE_GIT_REVIEW_CHANNEL)!({} as never, { folderPath: root })).resolves.toEqual({ notGitRepository: true })
    await expect(plainHandlers.get(WORKSPACE_GIT_SYNC_STATE_CHANNEL)!({} as never, { folderPath: root })).resolves.toEqual({ notGitRepository: true })
  })

  it('enforces Diff package grants, revokes on update/uninstall, and retains discarded edits and deletions in recovery', async () => {
    const { root, read, discard, handlers, manager, dependencies, workspace, git } = await fixture()
    const extensions = new ExtensionManager(path.join(root, '.git', 'extension-state'))
    const installed = await extensions.installDirectory(path.resolve('build/plugins/diff'))
    const opened = await extensions.readAppDocument(installed.id, 'diff', { workbench: { workspaceId: workspace.id, workspacePath: root, sessionId: null } })
    const scope = await extensions.readAppWorkbenchScope(installed.id, 'diff', opened.url, 'gitReviewV1')
    const domain = getExtensionWorkbenchDomain('gitReviewV1')
    const call = (method: string, input: object = {}, authority = scope) => Promise.resolve().then(() => domain.request(authority, { method, input }))

    await fs.promises.writeFile(path.join(root, 'document.txt'), 'package discard preserves these bytes\n')
    expect(await call('summary')).toMatchObject({ branch: 'main', files: [expect.objectContaining({ path: 'document.txt' })] })
    const syncState = await call('syncState') as WorkspaceGitSyncState
    const before = await call('read') as WorkspaceGitReviewSnapshot
    await expect(call('sync', { expectedRevision: before.revision, expectedSyncRevision: syncState.revision, action: 'add-remote', remote: 'fixture', url: root }, { ...scope, access: 'read' })).rejects.toThrow('extension_git_read_only')
    await expect(call('syncState', { folderPath: path.dirname(root) })).rejects.toThrow('extension_git_target_is_bound')
    await git(['remote', 'add', 'fixture', root])
    const remoteState = await call('syncState') as WorkspaceGitSyncState
    const remoteReview = await call('read') as WorkspaceGitReviewSnapshot
    expect(await call('sync', { expectedRevision: remoteReview.revision, expectedSyncRevision: remoteState.revision, action: 'check-remote', remote: 'fixture' }, { ...scope, access: 'read' })).toMatchObject({ ok: true, remoteReadable: true })
    await expect(call('mutate', { expectedRevision: before.revision, action: 'discard', path: 'document.txt' }, { ...scope, access: 'read' })).rejects.toThrow('extension_git_read_only')
    await expect(call('read', { folderPath: path.dirname(root) })).rejects.toThrow('extension_git_target_is_bound')

    await fs.promises.writeFile(path.join(root, 'document.txt'), 'newer package bytes\n')
    expect(((await call('mutate', { expectedRevision: before.revision, action: 'discard', path: 'document.txt' })) as WorkspaceGitReviewMutationResult).ok).toBe(false)
    const discarded = await call('mutate', { expectedRevision: (await call('read') as WorkspaceGitReviewSnapshot).revision, action: 'discard', path: 'document.txt' }) as WorkspaceGitReviewMutationResult
    expect(discarded.ok, discarded.error).toBe(true)
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode: 'workspace-write', actor: 'user', persistence: 'workspace' })
    try {
      manager.restoreFileRecoveryItem(root, discarded.recoveryIds![0], { collisionStrategy: 'replace', executionContext: context })
      expect(await fs.promises.readFile(path.join(root, 'document.txt'), 'utf8')).toBe('newer package bytes\n')
    } finally { releaseMainWorkspaceToolExecutionContext(context) }

    await extensions.updateDirectory(installed.id, path.resolve('build/plugins/diff'))
    await expect(call('read')).rejects.toThrow()
    await extensions.uninstall(installed.id)
    expect((await handlers.get(WORKSPACE_GIT_SUMMARY_CHANNEL)!({} as never, { folderPath: root }) as WorkspaceGitSummary).files.some(f => f.path === 'document.txt')).toBe(true)

    await fs.promises.unlink(path.join(root, 'document.txt'))
    const restoredDel = await discard(await read())
    expect(restoredDel.ok, restoredDel.error).toBe(true)
    expect(await fs.promises.readFile(path.join(root, 'document.txt'), 'utf8')).toBe('before\n')
    const delCtx = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode: 'workspace-write', actor: 'user', persistence: 'workspace' })
    try {
      manager.restoreFileRecoveryItem(root, restoredDel.recoveryIds![0], { collisionStrategy: 'replace', executionContext: delCtx })
      await expect(fs.promises.stat(path.join(root, 'document.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { releaseMainWorkspaceToolExecutionContext(delCtx) }
  })

  it('isolates oversized untracked archives without blocking commits or sampled-fingerprint discard', async () => {
    const { root, read, discard, handlers, git } = await fixture(undefined, 4 * 1024)
    await fs.promises.writeFile(path.join(root, 'document.txt'), 'tracked update\n')
    await fs.promises.writeFile(path.join(root, 'designs.7z'), Buffer.alloc(16 * 1024, 0x37))

    const snapshot = await read()
    expect(snapshot.files.map(f => f.path)).toEqual(['document.txt', 'designs.7z'])
    const archiveEntry = snapshot.files.find(f => f.path === 'designs.7z')!
    expect(archiveEntry.unstaged?.diffText).toContain('Binary files /dev/null and "b/designs.7z" differ')
    expect(archiveEntry.worktreeFingerprint).toMatch(/^[a-f0-9]{64}$/u)

    const staged = await handlers.get(WORKSPACE_GIT_REVIEW_MUTATE_CHANNEL)!({} as never, { folderPath: root, expectedRevision: snapshot.revision, action: 'stage', path: 'document.txt' }) as WorkspaceGitReviewMutationResult
    expect(staged.ok, staged.error).toBe(true)
    const committed = await handlers.get(WORKSPACE_GIT_COMMIT_CHANNEL)!({} as never, { folderPath: root, expectedRevision: staged.snapshot!.revision, message: 'Commit tracked change alongside oversized archive', includeUnstaged: false }) as WorkspaceGitReviewMutationResult
    expect(committed.ok, committed.error).toBe(true)
    expect(await git(['log', '-1', '--format=%s'])).toBe('Commit tracked change alongside oversized archive\n')
    expect((await discard(committed.snapshot!, 'designs.7z')).ok).toBe(true)
    await expect(fs.promises.stat(path.join(root, 'designs.7z'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('Workspace Git trust, Office attachment preview, and Documents AI coordinator IPC', () => {
  it('enforces explicit localized confirmation and authority revocation for Git trust', async () => {
    vi.resetAllMocks()
    const handlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>()
    const mainFrame = { url: 'http://127.0.0.1:5173/' }
    const contents = { mainFrame, getURL: () => mainFrame.url, isDestroyed: () => false }
    const parentWindow = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow
    const event = { sender: contents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
    const location = { kind: 'development-origin' as const, origin: 'http://127.0.0.1:5173' }
    let currentWindow: BrowserWindow | null = parentWindow
    let workspaces = [{ id: 'workspace-1', path: 'F:/selected/subdirectory' }]
    const state: WorkspaceGitTrustState = { directoryPath: 'F:/selected/subdirectory', trustPath: 'F:/selected', isGitRepository: true, needsTrust: true, configured: false }

    ports.locale.mockReturnValue('zh-CN')
    ports.gitTrustInspect.mockResolvedValue(state)
    ports.showMessageBox.mockResolvedValue({ response: 1 })
    ports.gitTrustPrepare.mockImplementation(async (directory: string, confirm: (value: WorkspaceGitTrustState) => Promise<boolean>, guard: () => void) => {
      if (!await confirm(state)) return null
      await ports.gitTrustBeforeWrite()
      guard()
      ports.gitTrustWrite(directory)
      return { ...state, configured: true, needsTrust: false, changed: true }
    })

    const assertCurrent = (requestEvent: IpcMainInvokeEvent) => assertHostPinnedMainFrame(requestEvent, () => currentWindow, location)
    registerWorkspaceGitTrustHandlers({
      handle: (channel, listener) => handlers.set(channel, (reqEvent, input) => { assertCurrent(reqEvent); return listener(reqEvent, input) }),
      resolveWorkspace: ({ workspaceId }) => {
        const found = workspaces.find(w => w.id === workspaceId)
        if (!found) throw new Error('workspace_selector_not_registered')
        return { ...found }
      },
      windowGetter: () => currentWindow,
      assertCurrent,
    })
    const invoke = (channel: string, input: unknown, reqEvent = event) => handlers.get(channel)!(reqEvent, input)

    await expect(invoke(WORKSPACE_GIT_TRUST_CHANNELS.read, { workspaceId: 'workspace-1' })).resolves.toEqual(state)
    expect(ports.showMessageBox).not.toHaveBeenCalled()

    for (const invalid of [undefined, null, [], '', { workspaceId: '' }, { workspaceId: 1 }, { workspaceId: 'a\nb' }, { workspaceId: 'workspace-1', directoryPath: 'F:/other' }, { folderPath: 'F:/other' }]) {
      await expect(invoke(WORKSPACE_GIT_TRUST_CHANNELS.prepare, invalid)).rejects.toThrow('workspace_git_trust_request_invalid')
    }
    await expect(invoke(WORKSPACE_GIT_TRUST_CHANNELS.prepare, { workspaceId: 'missing' })).rejects.toThrow('not_registered')
    expect(() => invoke(WORKSPACE_GIT_TRUST_CHANNELS.prepare, { workspaceId: 'workspace-1' }, { ...event, senderFrame: { url: mainFrame.url } } as IpcMainInvokeEvent)).toThrow('sender_untrusted')

    for (const locale of ['zh-CN', 'en-US']) {
      ports.showMessageBox.mockClear()
      ports.locale.mockReturnValue(locale)
      await expect(invoke(WORKSPACE_GIT_TRUST_CHANNELS.prepare, { workspaceId: 'workspace-1' })).resolves.toMatchObject({ changed: true })
      const [parent, options] = ports.showMessageBox.mock.calls[0] as [BrowserWindow, MessageBoxOptions]
      expect(parent).toBe(parentWindow)
      expect(options.message).toBe('F:/selected')
      expect(options.buttons).toEqual(locale === 'zh-CN' ? ['取消', '信任此目录'] : ['Cancel', 'Trust this directory'])
      expect(options.detail).toMatch(locale === 'zh-CN' ? /钩子/u : /hooks/u)
    }

    ports.gitTrustWrite.mockClear()
    ports.showMessageBox.mockResolvedValueOnce({ response: 0 })
    await expect(invoke(WORKSPACE_GIT_TRUST_CHANNELS.prepare, { workspaceId: 'workspace-1' })).resolves.toBeNull()
    expect(ports.gitTrustWrite).not.toHaveBeenCalled()

    for (const change of ['removed', 'moved', 'window', 'navigation'] as const) {
      currentWindow = parentWindow
      mainFrame.url = 'http://127.0.0.1:5173/'
      workspaces = [{ id: 'workspace-1', path: 'F:/selected/subdirectory' }]
      ports.gitTrustBeforeWrite.mockImplementationOnce(() => {
        if (change === 'removed') workspaces = []
        if (change === 'moved') workspaces[0].path = 'F:/replacement'
        if (change === 'window') currentWindow = null
        if (change === 'navigation') mainFrame.url = 'https://untrusted.invalid/'
      })
      await expect(invoke(WORKSPACE_GIT_TRUST_CHANNELS.prepare, { workspaceId: 'workspace-1' })).rejects.toThrow()
      expect(ports.gitTrustWrite).not.toHaveBeenCalled()
    }
  })

  it('scopes chat attachment Office previews, layouts, cancellations, and workbook leases to their owner renderer', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => unknown>()
    const source = { sessionId: 'session', messageId: 'message', attachmentIndex: 1 }
    const request = { source, options: { requestId: 'preview', mode: 'preview' } }
    const sender = (id: number) => Object.assign(new EventEmitter(), { id })
    const call = (channel: string, owner: ReturnType<typeof sender>, payload: unknown) => handlers.get(channel)!({ sender: owner } as unknown as IpcMainInvokeEvent, payload)

    ports.officeReads.mockReset().mockResolvedValue({ kind: 'document', revision: 'original', text: '正文', nodes: [], warnings: [] })
    ports.officeLayouts.mockReset().mockResolvedValue({ previewUrl: 'hbs-media://preview/original', sourceHash: 'original', cached: false })
    registerWorkspaceOfficePreviewHandlers({
      handle: (channel, listener) => { handlers.set(channel, listener) },
      withWorkspace: async () => { throw new Error('An uploaded original must not borrow workspace access.') },
    })

    const owner = sender(1)
    const other = sender(2)
    const layout = { source, options: { requestId: 'layout' } }
    expect(await call(ATTACHMENT_OFFICE_LAYOUT_CHANNEL, owner, layout)).toMatchObject({ sourceHash: 'original' })
    for (const invalid of [
      { ...layout, content: 'spoofed' }, { ...layout, source: { ...source, path: 'C:/private.docx' } },
      { ...layout, options: { ...layout.options, executable: 'cmd.exe' } },
      { ...layout, options: { ...layout.options, engine: 'office' } },
      { ...layout, options: { ...layout.options, outputPath: 'C:/private.pdf' } },
    ]) expect(() => call(ATTACHMENT_OFFICE_LAYOUT_CHANNEL, owner, invalid)).toThrow()
    expect(ports.officeLayouts).toHaveBeenCalledOnce()

    expect(await call(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, owner, request)).toMatchObject({ text: '正文' })
    for (const invalid of [{ ...request, buffer: 'spoofed' }, { ...request, source: { ...source, path: 'C:/private.docx' } }, { ...request, source: { ...source, attachmentIndex: -1 } }]) {
      expect(() => call(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, owner, invalid)).toThrow('附件预览')
    }
    expect(ports.officeReads).toHaveBeenCalledOnce()

    const workbookId = call(WORKBOOK_PREVIEW_OPEN_CHANNEL, owner, undefined)
    const wbPayload = { ...request, options: { ...request.options, workbookId } }
    await expect(call(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, other, wbPayload)).rejects.toThrow('已关闭')
    call(WORKBOOK_PREVIEW_CLOSE_CHANNEL, other, workbookId)
    await expect(call(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, owner, wbPayload)).resolves.toMatchObject({ text: '正文' })
    owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    await expect(call(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, owner, wbPayload)).rejects.toThrow('已关闭')

    const signals: AbortSignal[] = []
    ports.officeReads.mockImplementation((_s, _o, signal: AbortSignal) => new Promise(resolve => {
      signals.push(signal)
      signal.addEventListener('abort', () => resolve({ kind: 'text', text: '', revision: 'cancelled' }), { once: true })
    }))
    const first = call(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, owner, request)
    const second = call(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, other, request)
    await expect(call(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, owner, request)).rejects.toThrow('正在进行')
    call(WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL, other, { requestId: 'preview' })
    expect(signals.map(s => s.aborted)).toEqual([false, true])
    await second
    owner.emit('destroyed')
    await first
    expect(signals[0].aborted).toBe(true)
  })

  it('lazily loads and reuses the shared Documents AI coordinator only on accepted requests', async () => {
    const { createDocumentsAiPort } = await import('./documents-handler')
    const port = createDocumentsAiPort()
    const input = { runId: 'run', documentId: 'document', path: 'note.md', title: 'Note', quote: 'Original', instruction: 'Revise', signal: new AbortController().signal }
    expect(ports.coordinatorLoaded).not.toHaveBeenCalled()
    await expect(port.generate(input)).rejects.toMatchObject({ code: 'unsupported' })
    expect(ports.coordinatorLoaded).not.toHaveBeenCalled()
    const accepted = { ...input, selection: { backendType: 'native_agent' as const, apiProvider: 'openai', model: 'model', thinkingTier: 'off' as const } }
    await expect(port.generate(accepted)).resolves.toBe('Edited text')
    await expect(port.generate({ ...accepted, runId: 'second' })).resolves.toBe('Edited text')
    expect(ports.coordinatorLoaded).toHaveBeenCalledOnce()
    expect(ports.coordinatorConstructed).toHaveBeenCalledOnce()
    expect(ports.coordinatorReserve).toHaveBeenCalledTimes(2)
    expect(ports.coordinatorComplete).toHaveBeenNthCalledWith(1, expect.objectContaining({
      runId: 'run', surface: 'documents', outputMode: 'replacement', selection: { text: 'Original', blockIds: [] },
      routeRequest: { backendType: 'native_agent', apiProvider: 'openai', model: 'model', thinkingTier: 'off' },
    }))
  })
})
