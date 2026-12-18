// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HbsDocumentSnapshot, HbsDocumentsMethod, HbsDocumentsMethods } from '@hongbaoshu/frontend-api/experimental'
import { documentTextChange, HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES } from '@hongbaoshu/frontend-api/experimental'
import { DocumentsEditingService } from './documents-editing-service'
import { loadDocumentAnnotationsManifest, saveDocumentAnnotationsManifest } from '../document-annotation-store'
import { DocumentsPersistence } from './documents-persistence'
import { DocumentsWorkspaceFiles } from './documents-workspace-files'
import { getDb, closeDatabase } from '../../persistence/database/app-database'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  createMainOwnedWorkspaceSidecarAuthorityHost,
  issueMainOwnedWorkspaceContext,
} from '../files/workspace-filesystem-authority-composition'
import {
  installWorkspaceFilesystemAuthorityPort,
  type WorkspaceFilesystemAuthorityPort,
} from '../files/workspace-filesystem-authority-port'
import { installWorkspaceSidecarAuthorityHost } from '../sidecars/workspace-sidecar-authority-port'
import { decodeDocumentsRequest } from '../../../ipc/workspace/documents-request'
import { readChatAttachmentBytes } from '../../persistence/chat-stored-file'
import { registerExistingDocumentOutput } from './document-output-bridge'
import {
  resetDocumentContextProjectionCacheForTests,
  resolveWorkspaceDocumentContextProjection,
  waitForScheduledDocumentContextProjectionRefreshForWorkspace,
} from './document-context-policies'
import { acquireDocumentWorkspaceReadLease } from './document-workspace-read-lease'

const environment = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: { getPath: () => environment.userData, getAppPath: () => path.join(environment.userData, '..', 'app') },
  shell: {
    trashItem: async (target: string) => {
      const root = path.resolve(environment.userData, '..')
      if (!path.resolve(target).startsWith(root + path.sep)) throw new Error('fixture target outside test root')
      fs.renameSync(target, path.join(root, `trash-${randomUUID()}`))
    },
  },
}).electronMock)

describe('Documents owner through real Workspace authority, file commits and SQLite recovery', () => {
  let directory: string
  let workspace: { id: string; name: string; path: string; branch: string }
  let registered: Array<typeof workspace>
  let service: DocumentsEditingService
  let binding: string
  const dispose: Array<() => void> = []
  const ai = { generate: vi.fn(async () => 'AI 改写') }
  const dependencies = { loadWorkspaces: () => registered }

  function prepare(holder = 'view-a', access: 'read' | 'read-write' = 'read-write') {
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode: access === 'read' ? 'read-only' : 'workspace-write' })
    const files = new DocumentsWorkspaceFiles(workspace.id, workspace.path, context)
    return service.prepare({ files, holder, workspaceName: workspace.name, access }).bindingId
  }

  const call = <M extends HbsDocumentsMethod>(method: M, input: HbsDocumentsMethods[M]['input'], target = binding, holder = 'view-a') =>
    service.request(target, holder, decodeDocumentsRequest({ method, input })) as Promise<HbsDocumentsMethods[M]['output']>
  const create = (name = 'A.md') => call('catalog.create', { name, parentId: null, kind: 'document', commandId: randomUUID() })
  const edit = (snapshot: HbsDocumentSnapshot, text: string, target = binding, holder = 'view-a') =>
    call('editing.transact', { documentId: snapshot.entry.id, expectedRevision: snapshot.revision, edits: documentTextChange(snapshot.markdown, text), commandId: randomUUID() }, target, holder)

  beforeEach(() => {
    const parent = path.resolve('.tmp/test-artifacts'); fs.mkdirSync(parent, { recursive: true })
    directory = fs.mkdtempSync(path.join(parent, 'documents-owner-')); environment.userData = path.join(directory, 'user-data')
    fs.mkdirSync(environment.userData); fs.mkdirSync(path.join(directory, 'workspace')); fs.mkdirSync(path.join(directory, 'app'))
    workspace = { id: 'documents-test-workspace', name: 'Test workspace', path: path.join(directory, 'workspace'), branch: '' }
    registered = [workspace]
    dispose.push(installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)))
    dispose.push(installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(dependencies)))
    ai.generate.mockReset().mockResolvedValue('AI 改写')
    service = new DocumentsEditingService(getDb(), ai); binding = prepare()
  })

  afterEach(async () => {
    service?.dispose()
    vi.restoreAllMocks()
    await closeDatabase(); for (const release of dispose.splice(0).reverse()) release()
    const root = path.resolve('.tmp/test-artifacts')
    // Windows can release recursive watcher/file handles after their close call returns.
    if (path.dirname(directory) === root) await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it.each(['EACCES', 'EPERM'])('isolates %s in one subtree while preserving its catalog identities and working copy', async code => {
    await call('catalog.create', { name: 'blocked', parentId: null, kind: 'folder', commandId: randomUUID() })
    await call('catalog.create', { name: 'healthy', parentId: null, kind: 'folder', commandId: randomUUID() })
    fs.writeFileSync(path.join(workspace.path, 'blocked', 'saved.md'), 'Original')
    fs.writeFileSync(path.join(workspace.path, 'healthy', 'readable.md'), 'Healthy')
    const before = await call('catalog.list', {})
    const retained = before.entries.find(item => item.path === 'blocked/saved.md')!
    const working = await edit(await call('editing.open', { documentId: retained.id }), 'Unsaved working copy')
    const open = fs.promises.opendir.bind(fs.promises)
    const spy = vi.spyOn(fs.promises, 'opendir').mockImplementation(async (...args) => {
      if (String(args[0]) === path.join(workspace.path, 'blocked')) throw Object.assign(new Error('fixture access denied'), { code })
      return open(...args)
    })
    try {
      const partial = await call('catalog.list', {})
      expect(partial.issues).toEqual([{ path: 'blocked', code: 'unreadable' }])
      expect(partial.entries.find(item => item.id === retained.id)).toEqual(retained)
      const healthy = partial.entries.find(item => item.path === 'healthy/readable.md')!
      expect(await call('editing.open', { documentId: healthy.id })).toMatchObject({ markdown: 'Healthy' })
      expect(await create('Independent.md')).toMatchObject({ path: 'Independent.md' })
      expect((await call('editing.read', { documentId: retained.id })).markdown).toBe(working.markdown)
    } finally { spy.mockRestore() }
    expect((await call('catalog.list', {})).issues).toEqual([])
    expect((await call('catalog.list', {})).entries.find(item => item.path === retained.path)?.id).toBe(retained.id)
  })

  it('does not turn root access failures or revoked authority into an apparently complete catalog', async () => {
    const open = fs.promises.opendir.bind(fs.promises)
    const denied = vi.spyOn(fs.promises, 'opendir').mockRejectedValueOnce(Object.assign(new Error('root denied'), { code: 'EACCES' }))
    await expect(call('catalog.list', {})).rejects.toThrow('root denied')
    denied.mockRestore()
    fs.mkdirSync(path.join(workspace.path, 'docs'))
    const revoked = vi.spyOn(fs.promises, 'opendir').mockImplementation(async (...args) => {
      if (String(args[0]) === path.join(workspace.path, 'docs')) {
        registered = []
        throw Object.assign(new Error('sub denied'), { code: 'EACCES' })
      }
      return open(...args)
    })
    try { await expect(call('catalog.list', {})).rejects.toThrow('document_workspace_unavailable') }
    finally { revoked.mockRestore() }
  })

  it('retains only the inaccessible child while still removing a genuinely deleted sibling from the catalog', async () => {
    const retained = await create('Unreadable.md'), removed = await create('Deleted.md')
    fs.unlinkSync(path.join(workspace.path, removed.path))
    const stat = fs.lstatSync.bind(fs)
    const denied = vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
      if (String(args[0]) === path.join(workspace.path, retained.path)) throw Object.assign(new Error('fixture denied metadata'), { code: 'EACCES' })
      return stat(...args)
    }) as typeof fs.lstatSync)
    try {
      const catalog = await call('catalog.list', {})
      expect(catalog.issues).toEqual([{ path: retained.path, code: 'unreadable' }])
      expect(catalog.entries.some(entry => entry.id === retained.id)).toBe(true)
      expect(catalog.entries.some(entry => entry.id === removed.id)).toBe(false)
      await expect(call('editing.open', { documentId: retained.id })).rejects.toThrow('fixture denied metadata')
    } finally { denied.mockRestore() }
  })

  it.each(['{"version":2,"exclude":["private/**"],"future":{"keep":true}}', '{malformed'])('uses the disk catalog without rewriting an unsupported index (%s)', async (raw) => {
    const metadata = path.join(workspace.path, '.hongbaoshu')
    fs.mkdirSync(metadata)
    const indexPath = path.join(metadata, 'document-index.json')
    fs.writeFileSync(indexPath, raw)
    fs.mkdirSync(path.join(workspace.path, 'subfolder'))
    fs.writeFileSync(path.join(workspace.path, 'subfolder', 'existing.md'), '# Existing')
    if (raw.includes('private')) {
      fs.mkdirSync(path.join(workspace.path, 'private'))
      fs.writeFileSync(path.join(workspace.path, 'private', 'hidden.md'), '# Hidden')
    }
    const { entries } = await call('catalog.list', {})
    const existing = entries.find(entry => entry.path === 'subfolder/existing.md')!
    expect(entries.map(entry => entry.path)).toEqual(['subfolder', 'subfolder/existing.md'])
    expect(await call('editing.open', { documentId: existing.id })).toMatchObject({ markdown: '# Existing' })
    expect(await create('New.md')).toMatchObject({ path: 'New.md' })
    await expect(call('catalog.rename', { entryId: existing.id, name: 'Renamed.md', commandId: randomUUID() })).rejects.toMatchObject({ code: 'storage_incompatible' })
    expect(fs.readFileSync(indexPath, 'utf8')).toBe(raw)
    expect(fs.existsSync(path.join(workspace.path, 'subfolder', 'existing.md'))).toBe(true)
  })

  it('lists every catalog page while allowing Main to process other work', async () => {
    const names = Array.from({ length: 530 }, (_, index) => `note-${index}.md`)
    for (const name of names) fs.writeFileSync(path.join(workspace.path, name), '# Note')
    let completed = false
    const otherWork = new Promise<boolean>((resolve) => setTimeout(() => resolve(completed), 0))
    const listing = call('catalog.list', {}).then(({ entries }) => { completed = true; return entries })

    expect(await otherWork).toBe(false)
    const entries = await listing
    expect(new Set(entries.filter((entry) => entry.kind === 'document').map((entry) => entry.path))).toEqual(new Set(names))
  })

  it('rejects a catalog scan when workspace authority is revoked during an async read', async () => {
    fs.writeFileSync(path.join(workspace.path, 'Note.md'), '# Note')
    const open = fs.promises.opendir.bind(fs.promises)
    const spy = vi.spyOn(fs.promises, 'opendir').mockImplementationOnce(async (...args) => {
      const directory = await open(...args)
      registered = []
      return directory
    })
    try {
      await expect(call('catalog.list', {})).rejects.toThrow('workspace_authority_registration_changed')
    } finally { spy.mockRestore() }
  })

  it('retains unknown completion without replaying a create interrupted by an async catalog scan', async () => {
    const input = { name: 'Pending.md', parentId: null, kind: 'document' as const, commandId: randomUUID() }
    const createFile = vi.spyOn(DocumentsWorkspaceFiles.prototype, 'create')
    const open = fs.promises.opendir.bind(fs.promises)
    const spy = vi.spyOn(fs.promises, 'opendir').mockImplementationOnce(async (...args) => {
      const directory = await open(...args)
      registered = []
      return directory
    })
    try {
      await expect(call('catalog.create', input)).rejects.toMatchObject({ code: 'completion_unknown' })
      expect(fs.existsSync(path.join(workspace.path, input.name))).toBe(true)
      const committed = fs.readFileSync(path.join(workspace.path, input.name))
      registered = [workspace]
      await expect(call('catalog.create', input)).rejects.toMatchObject({ code: 'completion_unknown' })
      expect(createFile).toHaveBeenCalledOnce()
      expect(fs.readFileSync(path.join(workspace.path, input.name))).toEqual(committed)
      expect((await call('catalog.list', {})).entries).toContainEqual(expect.objectContaining({ path: input.name }))
    } finally { spy.mockRestore() }
  })

  it.each([
    ['preview boundary', 'x'.repeat(5 * 1024 * 1024 - 8) + 'END_TAIL'],
    ['larger than preview', 'x'.repeat(5 * 1024 * 1024 - 7) + 'END_TAIL'],
    ['UTF-8 body', '正文😀'.repeat(530_000) + 'END_TAIL'],
  ])('keeps an accepted %s working copy editable after save and owner restart', async (_label, markdown) => {
    const entry = await create('Growing.md')
    await edit(await call('editing.open', { documentId: entry.id }), markdown)
    const saved = await call('editing.flush', { documentId: entry.id })
    expect(saved).toMatchObject({ markdown, dirty: false, externalChanged: false, canUndo: true })
    expect(fs.readFileSync(path.join(workspace.path, entry.path), 'utf8')).toBe(markdown)
    service.dispose(); service = new DocumentsEditingService(getDb(), ai); binding = prepare()
    const reopened = await call('editing.open', { documentId: entry.id })
    expect(reopened).toMatchObject({ markdown, dirty: false, canUndo: true })
    const undone = await call('history.undo', { documentId: entry.id, expectedRevision: reopened.revision, commandId: randomUUID() })
    expect(undone).toMatchObject({ markdown: '', dirty: true, canRedo: true })
    const redone = await call('history.redo', { documentId: entry.id, expectedRevision: undone.revision, commandId: randomUUID() })
    expect(redone.markdown).toBe(markdown)
    const continued = await edit(redone, `${markdown}\ncontinued`)
    const readOnly = prepare('reader', 'read')
    await expect(edit(continued, 'blocked', readOnly, 'reader')).rejects.toMatchObject({ code: 'forbidden' })
    fs.writeFileSync(path.join(workspace.path, entry.path), 'External edit')
    expect(await call('editing.read', { documentId: entry.id })).toMatchObject({ markdown: `${markdown}\ncontinued`, externalChanged: true })
    await expect(call('editing.flush', { documentId: entry.id })).rejects.toMatchObject({ code: 'conflict' })
    expect(fs.readFileSync(path.join(workspace.path, entry.path), 'utf8')).toBe('External edit')
  }, 30_000)

  it('saves and reopens large notes and replies across documents with undo and permissions intact', async () => {
    const a = await create('A.md'), b = await create('B.md')
    const large = ` \n${'中文😀'.repeat(240_000)}\n `
    const ids: string[] = []
    for (const entry of [a, b]) {
      const opened = await edit(await call('editing.open', { documentId: entry.id }), '原文')
      const annotated = await call('annotations.create', {
        documentId: entry.id, expectedRevision: opened.revision, commandId: randomUUID(),
        anchor: { from: 0, to: 2, quote: '原文' }, note: large,
      })
      expect(annotated.annotations[0].note).toBe(large)
      ids.push(annotated.annotations[0].id)
      await call('editing.flush', { documentId: entry.id })
    }
    service.dispose(); service = new DocumentsEditingService(getDb(), ai); binding = prepare()
    let current = await call('editing.read', { documentId: a.id })
    expect(current.annotations[0].note).toBe(large)
    current = await call('annotations.update', { documentId: a.id, expectedRevision: current.revision, commandId: randomUUID(), annotationId: ids[0], reply: large })
    expect(current.annotations[0].replies?.[0].note).toBe(large)
    current = await call('history.undo', { documentId: a.id, expectedRevision: current.revision, commandId: randomUUID() })
    expect(current.annotations[0].replies ?? []).toEqual([])
    expect((await call('editing.read', { documentId: b.id })).annotations[0].note).toBe(large)
    const readOnly = prepare('reader', 'read')
    await expect(call('annotations.update', { documentId: a.id, expectedRevision: current.revision, commandId: randomUUID(), annotationId: ids[0], note: 'blocked' }, readOnly, 'reader')).rejects.toMatchObject({ code: 'forbidden' })
  }, 30_000)

  it('records a known pre-write annotation failure instead of unknown completion, without replaying it', async () => {
    const entry = await create(), opened = await edit(await call('editing.open', { documentId: entry.id }), '原文')
    const annotationPath = path.join(workspace.path, '.hongbaoshu/document-annotations.json')
    fs.mkdirSync(path.dirname(annotationPath), { recursive: true })
    const source = JSON.stringify({ version: 1, annotations: [], future: 'keep' })
    fs.writeFileSync(annotationPath, source)
    const input = { documentId: entry.id, expectedRevision: opened.revision, commandId: randomUUID(), anchor: { from: 0, to: 2, quote: '原文' }, note: 'new' }
    await expect(call('annotations.create', input)).rejects.toMatchObject({ code: 'unavailable' })
    expect(fs.readFileSync(annotationPath, 'utf8')).toBe(source)
    fs.writeFileSync(annotationPath, JSON.stringify({ version: 1, annotations: [] }))
    await expect(call('annotations.create', input)).rejects.toMatchObject({ code: 'unavailable' })
    expect((await call('editing.read', { documentId: entry.id })).annotations).toEqual([])
    expect((await call('annotations.create', { ...input, commandId: randomUUID() })).annotations[0].note).toBe('new')
  })

  it('keeps a committed annotation when later receipt persistence fails and never replays the mutation', async () => {
    const entry = await create(), opened = await edit(await call('editing.open', { documentId: entry.id }), '原文')
    const annotationPath = path.join(workspace.path, '.hongbaoshu/document-annotations.json')
    const save = DocumentsPersistence.prototype.save
    const interruption = vi.spyOn(DocumentsPersistence.prototype, 'save').mockImplementation(function (this: DocumentsPersistence, workspaceId, state) {
      if (fs.existsSync(annotationPath)) throw new Error('simulated interruption after annotation commit')
      return save.call(this, workspaceId, state)
    })
    const input = { documentId: entry.id, expectedRevision: opened.revision, commandId: randomUUID(), anchor: { from: 0, to: 2, quote: '原文' }, note: 'committed once' }
    await expect(call('annotations.create', input)).rejects.toMatchObject({ code: 'completion_unknown' })
    interruption.mockRestore()
    service.dispose(); service = new DocumentsEditingService(getDb(), ai); binding = prepare()
    await expect(call('annotations.create', input)).rejects.toMatchObject({ code: 'completion_unknown' })
    expect((await call('editing.read', { documentId: entry.id })).annotations.map(item => item.note)).toEqual(['committed once'])
  })

  it('can cancel a prepared package close without replacing the view binding or losing its recovery draft', async () => {
    const entry = await create(), snapshot = await edit(await call('editing.open', { documentId: entry.id }), '已接纳')
    expect(await service.close(binding, 'view-a', [{ documentId: entry.id, baseRevision: snapshot.revision, markdown: '尚未接纳' }], { retainBinding: true })).toEqual({ saved: true, recovery: true })
    await expect(call('editing.read', { documentId: entry.id })).rejects.toMatchObject({ code: 'unavailable' })
    service.cancelClose(binding, 'view-a')
    const resumed = await call('editing.read', { documentId: entry.id })
    expect(resumed).toMatchObject({ markdown: '已接纳', recoveredDrafts: [{ markdown: '尚未接纳' }] })
    expect(fs.readFileSync(path.join(workspace.path, entry.path), 'utf8')).toBe('已接纳')
    await service.close(binding, 'view-a', [], { retainBinding: true })
    expect(() => service.finishClose(binding, 'other-holder')).toThrow('绑定已失效')
    service.finishClose(binding, 'view-a')
    await expect(call('editing.read', { documentId: entry.id })).rejects.toMatchObject({ code: 'unavailable' })
    binding = prepare()
    expect(await call('editing.read', { documentId: entry.id })).toMatchObject({ markdown: '已接纳', recoveredDrafts: [{ markdown: '尚未接纳' }] })
  })

  it('retains exact plain-reference locations through move and restart, but never relocates changed repeated text', async () => {
    const entry = await create(), opened = await call('editing.open', { documentId: entry.id })
    const snapshot = await edit(opened, '重复 重复\r\n'), anchor = { from: 3, to: 5, quote: '重复' }
    const reference = await call('references.capture', { documentId: entry.id, expectedRevision: snapshot.revision, anchor })
    expect(reference.anchor).toEqual(anchor); expect(reference).not.toHaveProperty('sourceHash')
    await call('catalog.rename', { entryId: entry.id, name: '移后.md', commandId: randomUUID() })
    await call('editing.flush', { documentId: entry.id })
    await service.close(binding, 'view-a'); service.dispose()
    service = new DocumentsEditingService(getDb(), ai); binding = prepare()
    const resolved = await call('references.resolve', { referenceId: reference.id })
    expect(resolved).toMatchObject({ entry: { path: '移后.md' }, status: 'changed', location: { status: 'exact', anchor } })
    expect(resolved.reference).not.toHaveProperty('sourceHash')
    const current = await call('editing.read', { documentId: entry.id })
    await edit(current, '前缀 重复 重复\r\n')
    expect(await call('references.resolve', { referenceId: reference.id })).toMatchObject({ location: { status: 'changed' }, reference: { quote: '重复', anchor } })
    await call('catalog.trash', { entryId: entry.id, commandId: randomUUID() })
    expect(await call('references.resolve', { referenceId: reference.id })).toMatchObject({ status: 'unavailable', location: { status: 'unavailable' } })
  })

  it('opens earlier references without inventing a range and preserves their unknown stored metadata', async () => {
    const entry = await create(), snapshot = await edit(await call('editing.open', { documentId: entry.id }), '重复 重复\n')
    const reference = await call('references.capture', { documentId: entry.id, expectedRevision: snapshot.revision, anchor: { from: 3, to: 5, quote: '重复' } })
    await service.close(binding, 'view-a'); service.dispose()
    const legacy = { ...reference, future: { retained: true } }; delete legacy.anchor
    getDb().prepare('UPDATE document_editing_records SET value_json=? WHERE workspace_id=? AND kind=? AND record_id=?').run(JSON.stringify(legacy), workspace.id, 'references', reference.id)
    service = new DocumentsEditingService(getDb(), ai); binding = prepare()
    expect(await call('references.resolve', { referenceId: reference.id })).toMatchObject({ entry: { id: entry.id }, reference: { quote: '重复' }, location: { status: 'unrecorded' } })
    const stored = getDb().prepare('SELECT value_json FROM document_editing_records WHERE workspace_id=? AND kind=? AND record_id=?').get(workspace.id, 'references', reference.id) as { value_json: string }
    expect(JSON.parse(stored.value_json)).toMatchObject({ future: { retained: true } })
  })

  it('reads frozen reference text and attachments while unrelated catalog reconciliation is still waiting', async () => {
    const entry = await create(), anchor = { from: 0, to: 2, quote: '原文' }
    let snapshot = await edit(await call('editing.open', { documentId: entry.id }), '原文')
    const attachments = await call('attachments.import', { type: 'file', name: 'captured.txt', mimeType: 'text/plain', content: 'YWJj' })
    snapshot = await call('annotations.create', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(), anchor, note: '本地批注', attachments })
    const reference = await call('references.capture', { documentId: entry.id, expectedRevision: snapshot.revision, anchor, annotationId: snapshot.annotations[0].id })
    const originalList = DocumentsWorkspaceFiles.prototype.list
    let release!: () => void, started!: () => void
    const gate = new Promise<void>(resolve => { release = resolve }), waiting = new Promise<void>(resolve => { started = resolve })
    const list = vi.spyOn(DocumentsWorkspaceFiles.prototype, 'list').mockImplementation(async function (this: DocumentsWorkspaceFiles) {
      started(); await gate
      return originalList.call(this)
    })
    const catalog = call('catalog.list', {})
    try {
      await waiting
      expect(await call('references.read', { referenceId: reference.id })).toEqual(reference)
      expect(await call('references.resolve', { referenceId: reference.id })).toMatchObject({ status: 'current', location: { status: 'exact', anchor } })
      const projected = await call('references.attachments', { referenceId: reference.id })
      expect(projected.issues).toEqual([])
      expect((await readChatAttachmentBytes(projected.attachments[0])).toString()).toBe('abc')
      expect(list).toHaveBeenCalledOnce()
    } finally { release(); await catalog; list.mockRestore() }
    await call('catalog.trash', { entryId: entry.id, commandId: randomUUID() })
    expect(await call('references.read', { referenceId: reference.id })).toEqual(reference)
    expect(await call('references.resolve', { referenceId: reference.id })).toMatchObject({ status: 'unavailable', location: { status: 'unavailable' } })
  })

  it('locates the exact known source without the catalog and still discovers an externally moved source', async () => {
    const entry = await create(), anchor = { from: 0, to: 2, quote: '原文' }
    const snapshot = await edit(await call('editing.open', { documentId: entry.id }), '原文')
    const reference = await call('references.capture', { documentId: entry.id, expectedRevision: snapshot.revision, anchor })
    const list = vi.spyOn(DocumentsWorkspaceFiles.prototype, 'list').mockRejectedValueOnce(new Error('unrelated directory unavailable'))
    expect(await call('references.resolve', { referenceId: reference.id })).toMatchObject({ status: 'current', location: { status: 'exact', anchor } })
    expect(list).not.toHaveBeenCalled()
    const index = path.join(workspace.path, '.hongbaoshu', 'document-index.json')
    fs.mkdirSync(path.dirname(index), { recursive: true })
    fs.writeFileSync(index, JSON.stringify({ version: 1, exclude: [entry.path] }))
    expect(await call('references.resolve', { referenceId: reference.id })).toMatchObject({ status: 'unavailable', location: { status: 'unavailable' } })
    expect(await call('references.read', { referenceId: reference.id })).toEqual(reference)
    expect(list).not.toHaveBeenCalled()
    fs.rmSync(index)
    fs.renameSync(path.join(workspace.path, entry.path), path.join(workspace.path, 'moved.md'))
    expect(await call('references.resolve', { referenceId: reference.id })).toMatchObject({ reference, status: 'unavailable', location: { status: 'unavailable' } })
    expect(list).toHaveBeenCalledOnce()
    expect(await call('references.resolve', { referenceId: reference.id })).toMatchObject({ entry: { id: entry.id, path: 'moved.md' }, status: 'changed', location: { status: 'exact', anchor } })
  })

  it('preserves the second identical annotation range across save and restart without relocating changed text', async () => {
    const entry = await create(), opened = await call('editing.open', { documentId: entry.id })
    let snapshot = await edit(opened, '重复 重复\n')
    const anchor = { from: 3, to: 5, quote: '重复' }
    snapshot = await call('annotations.create', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(), anchor, note: '第二处' })
    expect(snapshot.annotations[0].anchor).toEqual(anchor)
    await expect(call('references.capture', { documentId: entry.id, expectedRevision: snapshot.revision, annotationId: snapshot.annotations[0].id, anchor: { from: 0, to: 2, quote: '重复' } })).rejects.toThrow('原始位置')
    await call('editing.flush', { documentId: entry.id })
    await service.close(binding, 'view-a'); service.dispose()
    service = new DocumentsEditingService(getDb(), ai); binding = prepare()
    snapshot = await call('editing.open', { documentId: entry.id })
    expect(snapshot.annotations[0].anchor).toEqual(anchor)
    const reference = await call('references.capture', { documentId: entry.id, expectedRevision: snapshot.revision, anchor, annotationId: snapshot.annotations[0].id })
    expect(reference.annotation?.anchor).toEqual(anchor)
    snapshot = await edit(snapshot, '前缀 重复 重复\n')
    expect(snapshot.annotations[0].anchor).toBeNull()
    expect(reference.annotation?.anchor).toEqual(anchor)
  })

  it('separates admitted edits from disk saves and keeps undo through save and owner restart', async () => {
    const entry = await create(), first = await call('editing.open', { documentId: entry.id })
    const edited = await edit(first, '---\ncustom: retained\n---\n# 标题\n\n正文\n\n- 列表\n\n```ts\nconst x = 1\n```\n')
    expect(edited.dirty).toBe(true); expect(fs.readFileSync(path.join(workspace.path, entry.path), 'utf8')).toBe('')
    const saved = await call('editing.flush', { documentId: entry.id })
    expect(saved.savedRevision).toBe(saved.revision)
    await service.close(binding, 'view-a')
    service = new DocumentsEditingService(getDb(), ai); binding = prepare()
    const reopened = await call('editing.open', { documentId: entry.id })
    expect(reopened.markdown).toBe(edited.markdown); expect(reopened.canUndo).toBe(true)
    const undone = await call('history.undo', { documentId: entry.id, expectedRevision: reopened.revision, commandId: randomUUID() })
    expect(undone.markdown).toBe('')
    const redone = await call('history.redo', { documentId: entry.id, expectedRevision: undone.revision, commandId: randomUUID() })
    expect(redone.markdown).toBe(edited.markdown)
  })

  it('preserves identity, annotation and frozen references across rename, move, duplicate, trash and restore', async () => {
    const entry = await create(), opened = await call('editing.open', { documentId: entry.id })
    let snapshot = await edit(opened, '原文')
    const anchor = { from: 0, to: 2, quote: '原文' }
    snapshot = await call('annotations.create', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(), anchor, note: '批注' })
    const reference = await call('references.capture', { documentId: entry.id, expectedRevision: snapshot.revision, anchor, annotationId: snapshot.annotations[0].id })
    await call('catalog.rename', { entryId: entry.id, name: '改名.md', commandId: randomUUID() })
    const folder = await call('catalog.create', { parentId: null, kind: 'folder', name: '目录', commandId: randomUUID() })
    const moved = await call('catalog.move', { entryId: entry.id, parentId: folder.id, commandId: randomUUID() })
    expect(moved).toMatchObject({ id: entry.id, path: '目录/改名.md' })
    expect((await call('editing.read', { documentId: entry.id })).annotations[0].note).toBe('批注')
    const resolved = await call('references.resolve', { referenceId: reference.id })
    expect(resolved).toMatchObject({ reference: { quote: '原文', path: 'A.md' }, entry: { id: entry.id, path: moved.path }, status: 'changed', location: { status: 'exact', anchor, annotationId: snapshot.annotations[0].id } })
    const copy = await call('catalog.duplicate', { entryId: entry.id, parentId: folder.id, name: '副本.md', commandId: randomUUID() })
    expect(copy.id).not.toBe(entry.id)
    await call('catalog.trash', { entryId: entry.id, commandId: randomUUID() })
    expect((await call('references.resolve', { referenceId: reference.id })).status).toBe('unavailable')
    const restored = await call('catalog.restore', { entryId: entry.id, commandId: randomUUID() })
    expect(restored.id).toBe(entry.id); expect(fs.readFileSync(path.join(workspace.path, restored.path), 'utf8')).toBe('原文')
  })

  it('renames a document and copies it while retaining an unrelated unreadable annotation record', async () => {
    async function annotate(name: string) {
      const entry = await create(name)
      const snapshot = await edit(await call('editing.open', { documentId: entry.id }), '原文')
      await call('editing.flush', { documentId: entry.id })
      await call('annotations.create', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(),
        anchor: { from: 0, to: 2, quote: '原文' }, note: name })
      return entry
    }
    const broken = await annotate('Broken.md'), healthy = await annotate('Healthy.md')
    const indexPath = path.join(workspace.path, '.hongbaoshu/document-annotations.json')
    const readIndex = () => JSON.parse(fs.readFileSync(indexPath, 'utf8')) as { annotations: Array<{ documentPath: string; bodyHash: string }> }
    const pointer = readIndex().annotations.find(item => item.documentPath === broken.path)!
    const record = path.join(workspace.path, '.hongbaoshu/document-annotation-records', `${pointer.bodyHash}.json`)
    fs.writeFileSync(record, 'unreadable')

    const renamed = await call('catalog.rename', { entryId: healthy.id, name: 'Renamed.md', commandId: randomUUID() })
    expect(renamed.path).toBe('Renamed.md')
    expect((await call('editing.read', { documentId: healthy.id })).annotations[0].note).toBe(healthy.path)
    expect(readIndex().annotations).toContainEqual(pointer)
    expect(fs.readFileSync(record, 'utf8')).toBe('unreadable')
    expect((await call('catalog.duplicate', { entryId: healthy.id, parentId: null, name: 'Copy.md', commandId: randomUUID() })).path).toBe('Copy.md')
  })

  it('moves an annotated document while retaining another document’s malformed index pointer', async () => {
    const entry = await create(), folder = await call('catalog.create', { name: 'Folder', parentId: null, kind: 'folder', commandId: randomUUID() })
    let snapshot = await edit(await call('editing.open', { documentId: entry.id }), '原文')
    snapshot = await call('annotations.create', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(), anchor: { from: 0, to: 2, quote: '原文' }, note: 'valid' })
    const filename = path.join(workspace.path, '.hongbaoshu/document-annotations.json')
    const read = () => JSON.parse(fs.readFileSync(filename, 'utf8'))
    const original = read(), damaged = { id: 'bad', documentPath: 'Other.md', bodyHash: 'invalid', future: ['keep'] }
    fs.writeFileSync(filename, JSON.stringify({ ...original, annotations: [...original.annotations, damaged] }))
    expect(await call('catalog.move', { entryId: entry.id, parentId: folder.id, commandId: randomUUID() })).toMatchObject({ path: 'Folder/A.md', parentId: folder.id })
    expect((await call('editing.read', { documentId: entry.id })).annotations[0].note).toBe('valid')
    expect(read().annotations).toContainEqual(damaged)
  })

  it('reports the committed rename and preserves annotations if a concurrent sidecar update prevents remapping', async () => {
    const entry = await create()
    let snapshot = await edit(await call('editing.open', { documentId: entry.id }), '原文')
    snapshot = await call('annotations.create', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(), anchor: { from: 0, to: 2, quote: '原文' }, note: 'valid' })
    const filename = path.join(workspace.path, '.hongbaoshu/document-annotations.json')
    const before = JSON.parse(fs.readFileSync(filename, 'utf8'))
    const concurrent = JSON.stringify({ ...before, annotations: [...before.annotations, { id: 'unrelated', documentPath: 'Other.md', bodyHash: 'invalid' }] })
    const rename = DocumentsWorkspaceFiles.prototype.rename
    const renamed = vi.spyOn(DocumentsWorkspaceFiles.prototype, 'rename').mockImplementation(function (this: DocumentsWorkspaceFiles, ...args) {
      const result = rename.call(this, ...args)
      fs.writeFileSync(filename, concurrent)
      return result
    })
    const input = { entryId: entry.id, name: 'Moved.md', commandId: randomUUID() }
    const result = await call('catalog.rename', input)
    expect(result).toMatchObject({ path: 'Moved.md', issues: [expect.stringContaining('批注未同步')] })
    expect(await call('catalog.rename', input)).toEqual(result)
    expect(renamed).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(path.join(workspace.path, 'Moved.md'), 'utf8')).toBe('原文')
    expect(fs.readFileSync(filename, 'utf8')).toBe(concurrent)
  })

  it('rejects stale views and external file changes without losing either draft', async () => {
    const entry = await create(), first = await call('editing.open', { documentId: entry.id })
    const second = prepare('view-b'), observed = await call('editing.open', { documentId: entry.id }, second, 'view-b')
    const accepted = await edit(first, '第一视图')
    await expect(edit(observed, '第二视图', second, 'view-b')).rejects.toMatchObject({ code: 'conflict' })
    const reference = await call('references.capture', { documentId: entry.id, expectedRevision: accepted.revision, anchor: { from: 0, to: 4, quote: '第一视图' } })
    expect((await call('references.resolve', { referenceId: reference.id })).status).toBe('current')
    fs.writeFileSync(path.join(workspace.path, entry.path), '外部内容')
    expect((await call('references.resolve', { referenceId: reference.id })).status).toBe('changed')
    await expect(call('editing.flush', { documentId: entry.id })).rejects.toMatchObject({ code: 'conflict' })
    expect(fs.readFileSync(path.join(workspace.path, entry.path), 'utf8')).toBe('外部内容')
    expect((await call('editing.read', { documentId: entry.id })).markdown).toBe(accepted.markdown)
    await service.close(second, 'view-b', [{ documentId: entry.id, baseRevision: observed.revision, markdown: '第二视图' }])
    const retained = await call('editing.read', { documentId: entry.id })
    expect(retained.recoveredDrafts.map(item => item.markdown)).toEqual(['第二视图'])
  })

  it('releases a read-only source viewer without flushing another view’s admitted draft', async () => {
    const entry = await create(), first = await call('editing.open', { documentId: entry.id })
    const edited = await edit(first, '尚未保存的正文')
    const reader = prepare('source-viewer', 'read')
    expect((await call('editing.read', { documentId: entry.id }, reader, 'source-viewer')).markdown).toBe(edited.markdown)
    await service.close(reader, 'source-viewer')
    expect(fs.readFileSync(path.join(workspace.path, entry.path), 'utf8')).toBe('')
    expect((await call('editing.read', { documentId: entry.id })).dirty).toBe(true)
    await call('editing.flush', { documentId: entry.id })
    expect(fs.readFileSync(path.join(workspace.path, entry.path), 'utf8')).toBe(edited.markdown)
  })

  it('binds delayed AI proposals to A and the observed revision, and undoes only the actual accepted change', async () => {
    let finish!: (value: string) => void
    ai.generate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const a = await create(), b = await create('B.md')
    let snapshot = await edit(await call('editing.open', { documentId: a.id }), '前 原文 后')
    const generating = call('editing.propose', { documentId: a.id, expectedRevision: snapshot.revision, commandId: randomUUID(), anchor: { from: 2, to: 4, quote: '原文' }, instruction: '改写' })
    await vi.waitFor(() => expect(ai.generate).toHaveBeenCalledOnce())
    await call('editing.open', { documentId: b.id }); finish('改写')
    const proposal = await generating
    snapshot = await call('editing.applyProposal', { documentId: a.id, expectedRevision: snapshot.revision, proposalId: proposal.id, commandId: randomUUID() })
    expect(snapshot.markdown).toBe('前 改写 后'); expect((await call('editing.read', { documentId: b.id })).markdown).toBe('')
    snapshot = await edit(snapshot, '前 改写 后 手工')
    snapshot = await call('history.undo', { documentId: a.id, expectedRevision: snapshot.revision, commandId: randomUUID() })
    expect(snapshot.markdown).toBe('前 改写 后')
    snapshot = await call('history.undo', { documentId: a.id, expectedRevision: snapshot.revision, commandId: randomUUID() })
    expect(snapshot.markdown).toBe('前 原文 后')
    await expect(call('editing.applyProposal', { documentId: a.id, expectedRevision: snapshot.revision, proposalId: proposal.id, commandId: randomUUID() })).rejects.toMatchObject({ code: 'conflict' })
  })

  it('retains independent pending view checkpoints on disable and rejects old bindings', async () => {
    const entry = await create(), snapshot = await call('editing.open', { documentId: entry.id })
    const second = prepare('view-b'); await call('editing.open', { documentId: entry.id }, second, 'view-b')
    service.beginClose(binding, 'view-a')
    await expect(edit(snapshot, 'late')).rejects.toMatchObject({ code: 'unavailable' })
    await service.close(binding, 'view-a', [{ documentId: entry.id, baseRevision: snapshot.revision, markdown: '未提交 A' }])
    await service.close(second, 'view-b', [{ documentId: entry.id, baseRevision: snapshot.revision, markdown: '未提交 B' }])
    binding = prepare('view-a')
    const reopened = await call('editing.open', { documentId: entry.id })
    expect(reopened.recoveredDrafts.map(item => item.markdown)).toEqual(['未提交 A', '未提交 B'])
    const recovered = await call('editing.recover', { documentId: entry.id, expectedRevision: reopened.revision, recoveryId: reopened.recoveredDrafts[0].id, commandId: randomUUID() })
    expect(recovered.markdown).toBe('未提交 A'); expect(recovered.recoveredDrafts).toHaveLength(1)
    await expect(call('editing.recover', { documentId: entry.id, expectedRevision: recovered.revision, recoveryId: recovered.recoveredDrafts[0].id, commandId: randomUUID() })).rejects.toMatchObject({ code: 'conflict' })
  })

  it('keeps original annotation attachments and returns only captured-reference attachments', async () => {
    const entry = await create(); let snapshot = await edit(await call('editing.open', { documentId: entry.id }), '原文')
    const attachments = await call('attachments.import', { type: 'file', name: 'original.txt', mimeType: 'text/plain', content: Buffer.from('原始附件').toString('base64') })
    snapshot = await call('annotations.create', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(), anchor: { from: 0, to: 2, quote: '原文' }, note: '备注', attachments })
    const reference = await call('references.capture', { documentId: entry.id, expectedRevision: snapshot.revision, anchor: { from: 0, to: 2, quote: '原文' }, annotationId: snapshot.annotations[0].id })
    const originals = await call('references.attachments', { referenceId: reference.id })
    expect(originals.issues).toEqual([])
    expect((await readChatAttachmentBytes(originals.attachments[0])).toString()).toBe('原始附件')
    await expect(call('references.attachments', { referenceId: 'missing' })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('saves a document attachment beyond the former chat quota and streams the exact workspace original after reopening', async () => {
    const entry = await create(), other = await create('Other.md')
    const snapshot = await edit(await call('editing.open', { documentId: entry.id }), '原文')
    const otherSnapshot = await edit(await call('editing.open', { documentId: other.id }), '乙')
    const bytes = 43 * 1024 * 1024 + 1, chunkSize = HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES
    const draft = await call('attachments.stage', { action: 'begin', documentId: entry.id, name: 'large-original.avif', mimeType: 'image/avif', byteLength: bytes })
    const otherBinding = prepare('view-b')
    await expect(call('attachments.stage', { action: 'finish', id: draft!.id }, otherBinding, 'view-b')).rejects.toThrow('draft_not_found')
    const page = new ArrayBuffer(chunkSize)
    for (let offset = 0; offset < bytes; offset += chunkSize) await call('attachments.stage', { action: 'append', id: draft!.id, offset,
      bytes: bytes - offset < chunkSize ? Uint8Array.of(203).buffer : page })
    await expect(call('attachments.stage', { action: 'finish', id: draft!.id })).resolves.toEqual(draft)
    await expect(call('annotations.create', { documentId: other.id, expectedRevision: otherSnapshot.revision, commandId: randomUUID(),
      anchor: { from: 0, to: 1, quote: '乙' }, note: 'wrong owner', attachmentDraftIds: [draft!.id] })).rejects.toMatchObject({ code: 'forbidden' })
    const result = await call('annotations.create', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(),
      anchor: { from: 0, to: 2, quote: '原文' }, note: 'full local original', attachmentDraftIds: [draft!.id] })
    const note = result.annotations[0], original = note.attachments[0]
    const blob = path.join(workspace.path, '.hongbaoshu', 'annotation-attachments', original.blobId + '.blob')
    expect(fs.statSync(blob).size).toBe(bytes)
    expect(original).not.toHaveProperty('storedFile')
    service.dispose()
    const filename = path.join(directory, 'saved-original.avif')
    service = new DocumentsEditingService(getDb(), ai, async () => filename)
    binding = prepare()
    const reopened = await call('editing.open', { documentId: entry.id })
    expect(reopened.annotations[0].attachments[0]).toEqual(original)
    await expect(call('attachments.save', { documentId: entry.id, annotationId: note.id, attachmentId: original.id })).resolves.toEqual({ path: filename })
    expect(fs.statSync(filename).size).toBe(bytes)
    const tail = Buffer.alloc(1), handle = fs.openSync(filename, 'r')
    try { fs.readSync(handle, tail, 0, 1, bytes - 1) } finally { fs.closeSync(handle) }
    expect(tail[0]).toBe(203)
    const reference = await call('references.capture', { documentId: entry.id, expectedRevision: reopened.revision, anchor: { from: 0, to: 2, quote: '原文' }, annotationId: note.id })
    const projected = await call('references.attachments', { referenceId: reference.id })
    expect(projected.issues).toEqual([])
    expect(projected.attachments[0]).toMatchObject({ type: 'file', mimeType: 'image/avif', content: '', storedFile: { byteLength: bytes } })
    expect((await readChatAttachmentBytes(projected.attachments[0], { start: bytes - 1, length: 1 }))[0]).toBe(203)
  })

  it('retains unknown Markdown and metadata, enforces scope, and deduplicates an admitted command', async () => {
    const entry = await create(), snapshot = await call('editing.open', { documentId: entry.id })
    const input = { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(), edits: documentTextChange('', '<!-- unknown -->\n:::custom\n保留\n:::') }
    const first = await call('editing.transact', input), repeated = await call('editing.transact', input)
    expect(repeated.revision).toBe(first.revision)
    await expect(call('editing.transact', { ...input, edits: documentTextChange('', 'different') })).rejects.toMatchObject({ code: 'conflict' })
    const readonly = prepare('readonly', 'read')
    await expect(call('editing.transact', { ...input, commandId: randomUUID() }, readonly, 'readonly')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(service.request(binding, 'forged-holder', { method: 'catalog.list', input: {} })).rejects.toMatchObject({ code: 'unavailable' })
    expect(() => decodeDocumentsRequest({ method: 'catalog.create', input: { name: '../escape.md', parentId: null, kind: 'document', commandId: randomUUID() } })).toThrow()
    await call('editing.flush', { documentId: entry.id })
    expect(fs.readFileSync(path.join(workspace.path, entry.path), 'utf8')).toBe(first.markdown)
  })

  it('keeps same-named documents in different workspace bindings isolated', async () => {
    const a = await create()
    const other = { ...workspace, id: 'another-workspace', path: path.join(directory, 'other') }; fs.mkdirSync(other.path); registered.push(other)
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: other.id, accessMode: 'workspace-write' })
    const target = service.prepare({ files: new DocumentsWorkspaceFiles(other.id, other.path, context), holder: 'other-view', workspaceName: other.name, access: 'read-write' }).bindingId
    const b = await call('catalog.create', { name: 'A.md', parentId: null, kind: 'document', commandId: randomUUID() }, target, 'other-view')
    expect(b.id).not.toBe(a.id)
    await expect(call('editing.open', { documentId: a.id }, target, 'other-view')).rejects.toMatchObject({ code: 'not_found' })
    expect(fs.readFileSync(path.join(other.path, b.path), 'utf8')).toBe('')
  })

  it('preserves unknown index fields while moving the known paths and avoids excluded directory traversal', async () => {
    const metadata = path.join(workspace.path, '.hongbaoshu'); fs.mkdirSync(metadata, { recursive: true })
    const index = { version: 1, roots: [{ path: '', mode: 'recursive', vendor: { keep: true } }], exclude: ['node_modules/**'],
      overrides: { 'A.md': { label: 'Alias', future: ['keep'] } }, contextPolicies: { pinned: ['A.md'], excluded: [], future: 7 }, future: { data: 'retained' } }
    fs.writeFileSync(path.join(metadata, 'document-index.json'), JSON.stringify(index))
    fs.mkdirSync(path.join(workspace.path, 'node_modules')); fs.writeFileSync(path.join(workspace.path, 'node_modules', 'hidden.md'), 'dependency')
    const entry = await create(); await call('catalog.rename', { entryId: entry.id, name: 'B.md', commandId: randomUUID() })
    const saved = JSON.parse(fs.readFileSync(path.join(metadata, 'document-index.json'), 'utf8'))
    expect(saved).toMatchObject({ roots: [{ vendor: { keep: true } }], overrides: { 'B.md': { future: ['keep'] } }, contextPolicies: { pinned: ['B.md'], future: 7 }, future: { data: 'retained' } })
    expect((await call('catalog.list', {})).entries.some(item => item.path.includes('node_modules'))).toBe(false)
  })

  it('does not replay a filesystem mutation after an interrupted command receipt', async () => {
    const original = DocumentsWorkspaceFiles.prototype.create
    vi.spyOn(DocumentsWorkspaceFiles.prototype, 'create').mockImplementationOnce(function (this: DocumentsWorkspaceFiles, relativePath, kind) {
      original.call(this, relativePath, kind)
      throw new Error('simulated process interruption after file commit')
    })
    const input = { name: 'A.md', parentId: null, kind: 'document' as const, commandId: randomUUID() }
    await expect(call('catalog.create', input)).rejects.toMatchObject({ code: 'completion_unknown', cause: { message: 'simulated process interruption after file commit' } })
    service.dispose(); service = new DocumentsEditingService(getDb(), ai); binding = prepare()
    await expect(call('catalog.create', input)).rejects.toMatchObject({ code: 'completion_unknown' })
    expect((await call('catalog.list', {})).entries.filter(entry => entry.name === 'A.md')).toHaveLength(1)
  })

  it('notifies external changes and rejects a stale annotation update without overwriting it', async () => {
    const entry = await create(); let snapshot = await edit(await call('editing.open', { documentId: entry.id }), '原文')
    await call('editing.flush', { documentId: entry.id })
    snapshot = await call('annotations.create', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(), anchor: { from: 0, to: 2, quote: '原文' }, note: 'before' })
    const changed = vi.fn(); const stop = service.subscribe(changed)
    const manifest = loadDocumentAnnotationsManifest(workspace.path); manifest.annotations[0].note = 'external'
    saveDocumentAnnotationsManifest(workspace.path, manifest)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ workspaceId: workspace.id }))
    await expect(call('annotations.update', { documentId: entry.id, expectedRevision: snapshot.revision, commandId: randomUUID(), annotationId: snapshot.annotations[0].id, note: 'stale' })).rejects.toMatchObject({ code: 'conflict' })
    expect((await call('editing.read', { documentId: entry.id })).annotations[0].note).toBe('external'); stop()
  })

  it('leaves future annotation and owner data intact instead of normalizing them away', async () => {
    const entry = await create(); let snapshot = await call('editing.open', { documentId: entry.id })
    const annotationPath = path.join(workspace.path, '.hongbaoshu/document-annotations.json')
    fs.mkdirSync(path.dirname(annotationPath), { recursive: true })
    const original = JSON.stringify({ version: 99, annotations: [], future: { retained: true } }); fs.writeFileSync(annotationPath, original)
    snapshot = await edit(snapshot, '正文仍可编辑')
    expect(snapshot.annotationError).toBeTruthy(); await call('editing.flush', { documentId: entry.id })
    expect(fs.readFileSync(annotationPath, 'utf8')).toBe(original)
    service.dispose()
    const row = getDb().prepare('SELECT state_json FROM document_editing_workspaces WHERE workspace_id = ?').get(workspace.id) as { state_json: string }
    const future = { ...JSON.parse(row.state_json), schemaVersion: 3, future: 'do not reset' }
    getDb().prepare('UPDATE document_editing_workspaces SET state_json = ? WHERE workspace_id = ?').run(JSON.stringify(future), workspace.id)
    service = new DocumentsEditingService(getDb(), ai)
    binding = prepare()
    const view = service.bind(binding, 'view-a', 'extension-view', 'read-write', 'extension')
    expect(view.access).toBe('read')
    const { entries: [diskEntry] } = await call('catalog.list', {}, view.bindingId, 'extension-view')
    const disk = await call('editing.open', { documentId: diskEntry.id }, view.bindingId, 'extension-view')
    expect(disk).toMatchObject({ markdown: '正文仍可编辑', readOnlyReason: expect.stringContaining('版本不可用') })
    await expect(edit(disk, 'attempted edit', view.bindingId, 'extension-view')).rejects.toMatchObject({ code: 'storage_incompatible' })
    await service.close(view.bindingId, 'extension-view')
    expect((getDb().prepare('SELECT state_json FROM document_editing_workspaces WHERE workspace_id = ?').get(workspace.id) as { state_json: string }).state_json).toBe(JSON.stringify(future))
  })

  it('migrates the initial workspace blob to independent records without losing drafts, receipts or future fields', async () => {
    const entry = await create(), opened = await call('editing.open', { documentId: entry.id })
    const command = { documentId: entry.id, expectedRevision: opened.revision, commandId: randomUUID(), edits: documentTextChange('', '尚未落盘的迁移草稿') }
    const admitted = await call('editing.transact', command)
    service.dispose()
    const db = getDb(), row = db.prepare('SELECT state_json FROM document_editing_workspaces WHERE workspace_id = ?').get(workspace.id) as { state_json: string }
    const legacy = { ...JSON.parse(row.state_json), schemaVersion: 1, future: { keep: true } } as Record<string, unknown>
    delete legacy.storageLayout
    for (const kind of ['documents', 'references', 'proposals', 'attachments', 'commands']) {
      const rows = db.prepare('SELECT record_id,value_json FROM document_editing_records WHERE workspace_id=? AND kind=?').all(workspace.id, kind) as Array<{ record_id: string; value_json: string }>
      legacy[kind] = Object.fromEntries(rows.map(item => [item.record_id, JSON.parse(item.value_json)]))
    }
    db.prepare('UPDATE document_editing_workspaces SET state_json=? WHERE workspace_id=?').run(JSON.stringify(legacy), workspace.id)
    db.prepare('DELETE FROM document_editing_records WHERE workspace_id=?').run(workspace.id)
    service = new DocumentsEditingService(db, ai); binding = prepare()
    const restored = await call('editing.open', { documentId: entry.id })
    expect(restored).toMatchObject({ markdown: admitted.markdown, dirty: true, canUndo: true })
    expect((await call('editing.transact', command)).revision).toBe(admitted.revision)
    const migrated = JSON.parse((db.prepare('SELECT state_json FROM document_editing_workspaces WHERE workspace_id=?').get(workspace.id) as { state_json: string }).state_json)
    expect(migrated).toMatchObject({ schemaVersion: 2, storageLayout: 'records', future: { keep: true } })
    expect(migrated.documents).toBeUndefined()
    expect(fs.readFileSync(path.join(workspace.path, entry.path), 'utf8')).toBe('')
  })
})

function replaceDirectoryWithLink(directoryPath: string, externalPath: string): string {
  const previousPath = `${directoryPath}.previous`
  fs.renameSync(directoryPath, previousPath)
  fs.symlinkSync(externalPath, directoryPath, process.platform === 'win32' ? 'junction' : 'dir')
  return previousPath
}

describe('document output bridge authority', () => {
  const createdRoots: string[] = []
  const issuedContexts: Array<{ context: object; port: WorkspaceFilesystemAuthorityPort }> = []

  function createFixture() {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-document-output-')))
    createdRoots.push(root)
    fs.mkdirSync(path.join(root, 'outputs'))
    fs.writeFileSync(path.join(root, 'outputs', 'chapter.md'), '# Chapter\n', 'utf8')
    const workspace = Object.freeze({
      id: `workspace-${path.basename(root)}`,
      name: 'Document output authority test',
      path: root,
      branch: 'main',
    })
    const dependencies = { loadWorkspaces: () => [workspace] }
    const context = issueMainOwnedWorkspaceContext(dependencies, {
      workspaceId: workspace.id,
      accessMode: 'workspace-write',
      actor: 'system',
      persistence: 'workspace',
    })
    const port = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
    issuedContexts.push({ context, port })
    const target = port.resolvePathWithinToolExecutionContext(context, 'outputs/chapter.md', 'read')
    const expectedIdentity = port.captureHostReadablePathIdentity({ context, target })
    return { root, context, port, target, expectedIdentity }
  }

  function registerFixture(
    fixture: ReturnType<typeof createFixture>,
    port: WorkspaceFilesystemAuthorityPort = fixture.port,
    context = fixture.context,
  ) {
    return registerExistingDocumentOutput({
      workspaceRoot: fixture.root,
      targetPath: 'outputs/chapter.md',
      options: { documentRoot: 'outputs' },
      authority: {
        context,
        target: fixture.target,
        expectedIdentity: fixture.expectedIdentity,
        filesystemAuthority: port,
      },
    })
  }

  afterEach(() => {
    for (const issued of issuedContexts.splice(0)) {
      issued.port.releaseContext(issued.context)
    }
    for (const root of createdRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('scans and atomically registers an existing output through Main-owned authority', () => {
    const fixture = createFixture()

    const result = registerFixture(fixture)

    expect(result).toMatchObject({
      registered: true,
      rootPath: 'outputs',
      matchedDocumentCount: 1,
      samplePaths: ['outputs/chapter.md'],
    })
    const manifest = JSON.parse(fs.readFileSync(
      path.join(fixture.root, '.hongbaoshu', 'document-index.json'),
      'utf8',
    )) as { managedRoots: Array<{ path: string }> }
    expect(manifest.managedRoots).toContainEqual(expect.objectContaining({ path: 'outputs' }))
  })

  it('registers through an incomplete sample scan and preserves existing index data', () => {
    const fixture = createFixture()
    const metadata = path.join(fixture.root, '.hongbaoshu')
    fs.mkdirSync(metadata)
    const filename = path.join(metadata, 'document-index.json')
    const vendorData = 'x'.repeat(300 * 1024)
    const existing = { path: 'previous', mode: 'recursive', vendor: { retain: true } }
    fs.writeFileSync(filename, JSON.stringify({ version: 1, vendorData, roots: [existing] }))
    const partialPort: WorkspaceFilesystemAuthorityPort = Object.freeze({
      ...fixture.port,
      readHostReadableDirectorySnapshot: (input: Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableDirectorySnapshot']>[0]) => ({
        ...fixture.port.readHostReadableDirectorySnapshot(input),
        truncated: true,
      }),
    })

    expect(registerFixture(fixture, partialPort)).toMatchObject({ registered: true, scanWarning: 'document_output_scan_budget_exceeded' })
    expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toMatchObject({
      vendorData,
      roots: [existing, expect.objectContaining({ path: 'outputs' })],
    })
  })

  it('preserves the original index when its schema cannot be updated', () => {
    const fixture = createFixture()
    const metadata = path.join(fixture.root, '.hongbaoshu')
    fs.mkdirSync(metadata)
    const filename = path.join(metadata, 'document-index.json')
    const raw = '{"version":2,"vendor":{"retain":true}}'
    fs.writeFileSync(filename, raw)
    expect(registerFixture(fixture)).toMatchObject({ registered: false, reason: 'document_index_version_unsupported' })
    expect(fs.readFileSync(filename, 'utf8')).toBe(raw)
  })

  it('rejects cloned and released contexts without creating sidecar state', () => {
    const clonedFixture = createFixture()
    const clonedResult = registerFixture(clonedFixture, clonedFixture.port, { ...clonedFixture.context })
    expect(clonedResult.registered).toBe(false)
    expect(fs.existsSync(path.join(clonedFixture.root, '.hongbaoshu'))).toBe(false)

    const staleFixture = createFixture()
    staleFixture.port.releaseContext(staleFixture.context)
    const staleResult = registerFixture(staleFixture)
    expect(staleResult.registered).toBe(false)
    expect(fs.existsSync(path.join(staleFixture.root, '.hongbaoshu'))).toBe(false)
  })

  it('rejects a captured target rebound to an external junction without side effects', () => {
    const fixture = createFixture()
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-document-output-external-'))
    createdRoots.push(external)
    fs.writeFileSync(path.join(external, 'chapter.md'), '# External\n', 'utf8')
    replaceDirectoryWithLink(path.join(fixture.root, 'outputs'), external)

    const result = registerFixture(fixture)

    expect(result.registered).toBe(false)
    expect(fs.existsSync(path.join(fixture.root, '.hongbaoshu'))).toBe(false)
    expect(fs.existsSync(path.join(external, '.hongbaoshu'))).toBe(false)
  })

  it('revalidates a root directory captured before a junction replacement', () => {
    const fixture = createFixture()
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-document-root-external-'))
    createdRoots.push(external)
    fs.writeFileSync(path.join(external, 'chapter.md'), '# External\n', 'utf8')
    let replaced = false
    const racePort: WorkspaceFilesystemAuthorityPort = Object.freeze({
      ...fixture.port,
      captureHostReadablePathIdentity: (
        input: Parameters<WorkspaceFilesystemAuthorityPort['captureHostReadablePathIdentity']>[0],
      ) => {
        const identity = fixture.port.captureHostReadablePathIdentity(input)
        if (!replaced && input.target.scopeRelativePath.replace(/\\/gu, '/') === 'outputs') {
          replaced = true
          replaceDirectoryWithLink(path.join(fixture.root, 'outputs'), external)
        }
        return identity
      },
    })

    const result = registerFixture(fixture, racePort)

    expect(replaced).toBe(true)
    expect(result.registered).toBe(false)
    expect(fs.existsSync(path.join(fixture.root, '.hongbaoshu'))).toBe(false)
    expect(fs.existsSync(path.join(external, '.hongbaoshu'))).toBe(false)
  })

  it('does not write through a manifest parent rebound before atomic commit', () => {
    const fixture = createFixture()
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-document-manifest-external-'))
    createdRoots.push(external)
    fs.mkdirSync(path.join(fixture.root, '.hongbaoshu'))
    let replaced = false
    const racePort: WorkspaceFilesystemAuthorityPort = Object.freeze({
      ...fixture.port,
      writeHostAuthorizedFile: (
        input: Parameters<WorkspaceFilesystemAuthorityPort['writeHostAuthorizedFile']>[0],
      ) => {
        replaced = true
        replaceDirectoryWithLink(path.join(fixture.root, '.hongbaoshu'), external)
        return fixture.port.writeHostAuthorizedFile(input)
      },
    })

    const result = registerFixture(fixture, racePort)

    expect(replaced).toBe(true)
    expect(result.registered).toBe(false)
    expect(fs.existsSync(path.join(external, 'document-index.json'))).toBe(false)
  })
})

describe('document workspace read lease', () => {
  const cleanups: Array<() => void> = []

  function createFixture(portDecorator?: (
    port: WorkspaceFilesystemAuthorityPort,
    deactivate: () => void,
  ) => WorkspaceFilesystemAuthorityPort) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-document-read-')))
    let active = true
    const workspace = Object.freeze({
      id: `workspace-${path.basename(root)}`,
      name: 'Document read lease test',
      path: root,
      branch: 'main',
    })
    const dependencies = { loadWorkspaces: () => active ? [workspace] : [] }
    const basePort = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
    const port = portDecorator?.(basePort, () => { active = false }) ?? basePort
    const releaseSidecar = installWorkspaceSidecarAuthorityHost(
      createMainOwnedWorkspaceSidecarAuthorityHost(dependencies),
    )
    const releaseFilesystem = installWorkspaceFilesystemAuthorityPort(port)
    cleanups.push(() => {
      releaseFilesystem()
      releaseSidecar()
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })
    return { root, dependencies, deactivate: () => { active = false }, port }
  }

  function restoreDirectoryLink(target: string, previous: string): void {
    if (process.platform === 'win32') fs.rmdirSync(target)
    else fs.unlinkSync(target)
    fs.renameSync(previous, target)
  }

  function writeManifest(root: string, pinned = ['docs/chapter.md'], excluded: string[] = []): void {
    fs.mkdirSync(path.join(root, '.hongbaoshu'), { recursive: true })
    fs.writeFileSync(path.join(root, '.hongbaoshu', 'document-index.json'), JSON.stringify({
      version: 1,
      managedRoots: [{ path: 'docs' }],
      linkedRoots: [],
      overrides: {},
      contextPolicies: { pinned, excluded },
      roots: [{ path: 'docs', mode: 'recursive' }],
      exclude: [],
    }), 'utf8')
  }

  afterEach(() => {
    vi.restoreAllMocks()
    resetDocumentContextProjectionCacheForTests()
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  })

  it('reads bounded excerpts from large files and folder homepages through the checked descriptor', async () => {
    const { root } = createFixture()
    fs.mkdirSync(path.join(root, 'docs', 'folder'), { recursive: true })
    const large = '# Large\n' + '中'.repeat(33000)
    fs.writeFileSync(path.join(root, 'docs', 'large.md'), large)
    fs.writeFileSync(path.join(root, 'docs', 'folder', 'README.md'), large)
    fs.writeFileSync(path.join(root, 'docs', 'small.md'), '# Small\n' + '中'.repeat(26000))
    writeManifest(root, ['docs/large.md', 'docs/small.md', 'docs/missing.md', 'docs/folder'])
    const lease = acquireDocumentWorkspaceReadLease(root)
    try {
      expect(lease.readFile(lease.resolveExisting('docs/large.md')!, 200000).toString()).toBe(large)
    } finally { lease.release() }
    const refresh = await waitForScheduledDocumentContextProjectionRefreshForWorkspace(root)
    expect(refresh.ok, refresh.reason).toBe(true)
    expect(refresh.projection?.pinned).toEqual([
      expect.objectContaining({ path: 'docs/large.md', title: 'Large', excerpt: expect.stringContaining('中') }),
      expect.objectContaining({ path: 'docs/small.md', title: 'Small' }),
      expect.objectContaining({ path: 'docs/missing.md', missing: true }),
      expect.objectContaining({ path: 'docs/folder/README.md', source: 'folder-home', title: 'Large', excerpt: expect.stringContaining('中') }),
    ])
    expect(refresh.projection!.pinned.some(entry => entry.readError)).toBe(false)
    expect(refresh.projection!.pinned[1]!.excerpt).toContain('中')
    expect(refresh.projection!.pinned[1]!.excerpt).not.toContain('\uFFFD')
    expect(resolveWorkspaceDocumentContextProjection(root)).toEqual(refresh.projection)
    expect(fs.readFileSync(path.join(root, 'docs', 'large.md'), 'utf8')).toBe(large)
  })

  it('keeps all pins after a slow read of a large manifest and excludes children from pinned folders', async () => {
    vi.spyOn(process, 'availableMemory').mockReturnValue(1)
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const { root } = createFixture(base => Object.freeze({
      ...base,
      readHostReadableFile: (input: Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableFile']>[0]) => {
        now += 300
        return base.readHostReadableFile(input)
      },
    }))
    try {
      const pins = Array.from({ length: 8 }, (_, index) => `docs/note-${index}.md`)
      fs.mkdirSync(path.join(root, 'docs', 'folder'), { recursive: true })
      for (const pin of pins) fs.writeFileSync(path.join(root, pin), '# Available')
      fs.writeFileSync(path.join(root, 'docs', 'folder', 'README.md'), '# Excluded')
      fs.writeFileSync(path.join(root, 'docs', 'folder', 'public.md'), '# Public')
      writeManifest(root, [...pins, 'docs/folder'], ['docs/folder/README.md'])
      const manifestPath = path.join(root, '.hongbaoshu', 'document-index.json')
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, vendorMetadata: 'x'.repeat(300 * 1024) }))

      const refresh = await waitForScheduledDocumentContextProjectionRefreshForWorkspace(root)
      expect(refresh.ok, refresh.reason).toBe(true)
      expect(refresh.projection?.pinned.map(entry => entry.path)).toEqual([...pins, 'docs/folder'])
      expect(refresh.projection?.pinned.at(-1)).toMatchObject({ excerpt: '- public.md', source: 'folder-list' })
      expect(refresh.projection?.excluded).toEqual(['docs/folder/README.md'])
    } finally { clock.mockRestore() }
  })

  it.each(['EACCES', 'document_workspace_read_binding_changed'])('keeps %s as an individual read failure and retains other pins', async reason => {
    const { root } = createFixture(base => Object.freeze({
      ...base,
      readHostReadableFile: (input: Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableFile']>[0]) => {
        if (input.target.absolutePath.endsWith('denied.md')) throw Object.assign(new Error(reason), { code: reason })
        return base.readHostReadableFile(input)
      },
    }))
    fs.mkdirSync(path.join(root, 'docs'))
    fs.writeFileSync(path.join(root, 'docs', 'denied.md'), '# Denied')
    fs.writeFileSync(path.join(root, 'docs', 'chapter.md'), '# Available')
    writeManifest(root, ['docs/denied.md', 'docs/chapter.md'])
    const refresh = await waitForScheduledDocumentContextProjectionRefreshForWorkspace(root)
    expect(refresh.ok, refresh.reason).toBe(true)
    expect(refresh.projection?.pinned[0]).toMatchObject({ readError: reason })
    expect(refresh.projection?.pinned[0]?.missing).toBeUndefined()
    expect(refresh.projection?.pinned[1]).toMatchObject({ title: 'Available' })
  })

  it('refreshes context projection through a registered Main lease', async () => {
    const { root } = createFixture()
    fs.mkdirSync(path.join(root, 'docs'))
    fs.writeFileSync(path.join(root, 'docs', 'chapter.md'), '# Bound chapter\nBody', 'utf8')
    writeManifest(root)

    expect(resolveWorkspaceDocumentContextProjection(root)).toBeNull()
    const projectionRefresh = await waitForScheduledDocumentContextProjectionRefreshForWorkspace(root)
    expect(projectionRefresh.ok, projectionRefresh.reason).toBe(true)
    expect(resolveWorkspaceDocumentContextProjection(root)?.pinned).toContainEqual(
      expect.objectContaining({ path: 'docs/chapter.md', title: 'Bound chapter' }),
    )
  })

  it('rejects cloned and released contexts', () => {
    const { root, port } = createFixture()
    const lease = acquireDocumentWorkspaceReadLease(root)
    try {
      expect(() => port.resolvePathWithinToolExecutionContext({ ...lease.context }, '.', 'read')).toThrow()
    } finally {
      lease.release()
    }
    expect(() => lease.readDirectory(lease.root, 10)).toThrow('document_workspace_read_lease_released')
  })

  it('fails closed when the registered workspace root is rebound to a junction', () => {
    const { root } = createFixture()
    fs.mkdirSync(path.join(root, 'docs'))
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-document-root-external-'))
    const lease = acquireDocumentWorkspaceReadLease(root)
    const previous = replaceDirectoryWithLink(root, external)
    try {
      expect(() => lease.readDirectory(lease.root, 10)).toThrow()
      expect(fs.existsSync(path.join(external, '.hongbaoshu'))).toBe(false)
    } finally {
      lease.release()
      restoreDirectoryLink(root, previous)
      fs.rmSync(external, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('fails closed when a captured child is rebound before recursive traversal', () => {
    const { root } = createFixture()
    fs.mkdirSync(path.join(root, 'docs'))
    fs.writeFileSync(path.join(root, 'docs', 'chapter.md'), '# Original', 'utf8')
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-document-child-external-'))
    fs.writeFileSync(path.join(external, 'chapter.md'), '# External', 'utf8')
    const lease = acquireDocumentWorkspaceReadLease(root)
    const child = lease.resolveExisting('docs', ['directory'])!
    const previous = replaceDirectoryWithLink(path.join(root, 'docs'), external)
    try {
      expect(() => lease.readDirectory(child, 10)).toThrow()
      expect(fs.existsSync(path.join(external, '.hongbaoshu'))).toBe(false)
    } finally {
      lease.release()
      restoreDirectoryLink(path.join(root, 'docs'), previous)
      fs.rmSync(external, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})
