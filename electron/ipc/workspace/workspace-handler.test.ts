// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dialog, type IpcMainInvokeEvent, type WebContents } from 'electron'
import * as XLSX from 'xlsx'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SELECT_DELIVERED_FILE_CHANNEL } from '@shared/chat/chatArtifactDelivery'
import { CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL, CHAT_FILE_METADATA_CHANNEL } from '@shared/chat/chatAttachmentSource'
import { CHAT_USER_TURN_FILE_MAX_BYTES } from '@shared/chat/chatUserTurnAttachmentLimits'
import { SELECTION_AI_RUNS_PATH } from '@shared/selection-ai/selectionAiPersistedRun'
import { WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL, WORKSPACE_OFFICE_PREVIEW_CHANNEL } from '@shared/workspace/officeFilePreview'
import {
  BUILTIN_CHAT_WORKSPACE_SLOT_ID,
  effectiveWorkspaceSlots,
  WORKSPACE_COLLECTION_CHANNELS,
  workspaceHasSlot,
  type WorkspaceCollectionsSnapshot,
} from '@shared/workspace/workspaceCollections'
import type { WorkspaceFileContent, WorkspacePathMutationResult } from '@shared/workspace/workspaceFiles'
import { WORKTREE_CHANNELS } from '@shared/workspace/worktreeManagement'
import { createChatWorkspaceAssetAuthorityIssuer } from '../../services/chat/dispatch/chat-workspace-execution-context'
import { closeDatabase } from '../../services/persistence/database/app-database'
import {
  isCurrentMainWorkspaceToolExecutionContext,
  resolvePathWithinToolExecutionContext,
} from '../../services/sandbox/execution-context/tool-execution-context'
import {
  isIssuedMainHbsWorkspaceBinding,
  resolveMainHbsWorkspaceBinding,
  revalidateMainHbsWorkspaceBinding,
} from '../../services/tools/permissions/main-workspace-binding'
import {
  clearMainHbsSessionWorkspaceRootSelection,
  resolveMainHbsSessionWorkspaceBinding,
} from '../../services/tools/permissions/session-workspace-root-selection'
import { createMainOwnedWorkspaceAssetScanLease } from '../../services/workspace/assets/workspace-asset-scan-authority'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  createMainOwnedWorkspaceSidecarAuthorityHost,
  issueMainProvisionedSessionWorktreeContext,
} from '../../services/workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import { WorkspaceMediaOperations } from '../../services/workspace/media/workspace-media-operations'
import type { MainWorkspaceDirectorySelection, WorkspaceEntry } from '../../services/workspace/registry/workspace-registry-service'
import { installWorkspaceSidecarAuthorityHost } from '../../services/workspace/sidecars/workspace-sidecar-authority-port'
import { WorkspaceManager } from '../../services/workspace/workspace-manager'
import { registerWorkspaceCollectionEditorHandlers } from './workspace-collection-editor-handler'
import type { WorkspaceHandlerDependencies } from './workspace-handler'
import { registerWorktreeManagementHandlers } from './worktree-management-handler'

const mocks = vi.hoisted(() => ({
  assertHostPinnedMainFrame: vi.fn(),
  shellOpenPath: vi.fn(),
  shellShowItemInFolder: vi.fn(),
  shellOpenExternal: vi.fn(),
  userData: '',
  mockCollectionConfig: false,
  collectionConfig: { workspaces: [] as WorkspaceEntry[], workspaceCollections: undefined as unknown, write: vi.fn() },
  worktreeService: { preferences: vi.fn(), setPreferences: vi.fn(), list: vi.fn(), create: vi.fn(), remove: vi.fn(), restore: vi.fn() },
}))

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    app: { getAppPath: () => process.cwd(), getPath: () => mocks.userData },
    shell: { openPath: mocks.shellOpenPath, showItemInFolder: mocks.shellShowItemInFolder, openExternal: mocks.shellOpenExternal },
  })
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('../runtime/host-pinned-app-trust', () => ({ assertHostPinnedMainFrame: mocks.assertHostPinnedMainFrame }))

vi.mock('../../services/config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/config/config-store')>()
  return {
    ...actual,
    loadConfig: () => (mocks.mockCollectionConfig ? (mocks.collectionConfig as never) : actual.loadConfig()),
    updateConfig: (patch: unknown) => {
      if (!mocks.mockCollectionConfig) return actual.updateConfig(patch as never)
      mocks.collectionConfig.write(patch)
      Object.assign(mocks.collectionConfig, patch as Record<string, unknown>)
      return mocks.collectionConfig as never
    },
  }
})

vi.mock('../../services/workspace/registry/worktree-lifecycle-port', () => ({
  getWorktreeLifecyclePort: () => mocks.worktreeService,
}))

type RegistryControl = NonNullable<WorkspaceHandlerDependencies['registry']>
type ManagerControl = NonNullable<WorkspaceHandlerDependencies['manager']>

const parentWindow = { id: 'main-window' } as never
const windowGetter = vi.fn(() => parentWindow)
const hostPinnedAppLocation = { kind: 'development-origin' as const, origin: 'http://127.0.0.1:5173' }

function handler(channel: string) {
  const registered = electronHarness.ipcHandlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler: ${channel}`)
  return registered
}

describe('workspace IPC Main-owned registry boundary', () => {
  const createdRoots: string[] = []
  let registerWorkspaceHandlers: typeof import('./workspace-handler')['registerWorkspaceHandlers']

  const registry = {
    selectFolderDetails: vi.fn<RegistryControl['selectFolderDetails']>().mockResolvedValue(null),
    selectAndRegisterWorkspace: vi.fn<RegistryControl['selectAndRegisterWorkspace']>().mockResolvedValue(null),
    selectDirectoryForRegistration: vi.fn<RegistryControl['selectDirectoryForRegistration']>().mockResolvedValue(null),
    loadWorkspaces: vi.fn<RegistryControl['loadWorkspaces']>().mockReturnValue([]),
    activateWorkspace: vi.fn<RegistryControl['activateWorkspace']>().mockReturnValue(null),
    removeWorkspace: vi.fn<RegistryControl['removeWorkspace']>().mockResolvedValue([]),
    ensureDefaultLocalWorkspace: vi.fn<RegistryControl['ensureDefaultLocalWorkspace']>().mockReturnValue(null),
    getDefaultLocalSpaceInfo: vi.fn<RegistryControl['getDefaultLocalSpaceInfo']>().mockReturnValue({} as never),
    updateDefaultLocalSpace: vi.fn<RegistryControl['updateDefaultLocalSpace']>().mockReturnValue({} as never),
  } satisfies RegistryControl
  const managerGetStatus = vi.fn<ManagerControl['getStatus']>()
  const managerGetBranches = vi.fn<ManagerControl['getBranches']>()
  const managerSwitchBranch = vi.fn<ManagerControl['switchBranch']>()
  const managerEnsureSessionWorktree = vi.fn<ManagerControl['ensureSessionWorktree']>()
  const manager = {
    getBranches: managerGetBranches,
    getStatus: managerGetStatus,
    switchBranch: managerSwitchBranch,
    ensureSessionWorktree: managerEnsureSessionWorktree,
  } as unknown as ManagerControl

  function makeTempRoot(prefix: string, inArtifacts = false) {
    const base = inArtifacts ? path.resolve('.tmp/test-artifacts') : os.tmpdir()
    if (inArtifacts) fs.mkdirSync(base, { recursive: true })
    const root = fs.mkdtempSync(path.join(base, prefix))
    createdRoots.push(root)
    return root
  }

  function createRegisteredWorkspace(prefix: string, id: string, inArtifacts = false) {
    const root = makeTempRoot(prefix, inArtifacts)
    const workspace = { id, name: id, path: fs.realpathSync.native(root), branch: 'main' }
    registry.loadWorkspaces.mockReturnValue([workspace])
    return { root: workspace.path, workspace }
  }

  function mediaBatchFixture() {
    const { root, workspace } = createRegisteredWorkspace('media-batch-ipc-', 'media-batch', true)
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: registry.loadWorkspaces })
    const release = installWorkspaceFilesystemAuthorityPort(authority)
    registerWorkspaceHandlers(windowGetter, hostPinnedAppLocation, { registry, manager: new WorkspaceManager(), filesystemAuthority: authority })
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    const run = (relativePaths: unknown[]) => Promise.resolve(handler('workspace:batch-process')({ sender }, {
      folderPath: workspace.path, relativePaths, operation: 'extract-ocr',
    }))
    return { root, sender, run, release }
  }

  beforeAll(async () => {
    mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-workspace-handler-user-data-'))
    ;({ registerWorkspaceHandlers } = await import('./workspace-handler'))
  })

  afterAll(async () => {
    await closeDatabase()
    if (mocks.userData) fs.rmSync(mocks.userData, { recursive: true, force: true })
  })

  beforeEach(() => {
    mocks.mockCollectionConfig = false
    electronHarness.resetIpcState()
    mocks.assertHostPinnedMainFrame.mockReset()
    mocks.shellOpenPath.mockReset().mockResolvedValue('')
    mocks.shellShowItemInFolder.mockReset()
    mocks.shellOpenExternal.mockReset().mockResolvedValue(undefined)
    windowGetter.mockReset().mockReturnValue(parentWindow)
    registry.selectFolderDetails.mockReset().mockResolvedValue(null)
    registry.selectAndRegisterWorkspace.mockReset().mockResolvedValue(null)
    registry.loadWorkspaces.mockReset().mockReturnValue([])
    registry.activateWorkspace.mockReset().mockReturnValue(null)
    registry.removeWorkspace.mockReset().mockResolvedValue([])
    registry.ensureDefaultLocalWorkspace.mockReset().mockReturnValue(null)
    registry.getDefaultLocalSpaceInfo.mockReset().mockReturnValue({} as never)
    registry.updateDefaultLocalSpace.mockReset().mockReturnValue({} as never)
    managerGetStatus.mockReset().mockResolvedValue({
      workspaceAvailability: 'available', isGitRepo: false, hasChanges: false, changedFiles: 0, stagedFiles: 0, ahead: 0, behind: 0,
    })
    managerGetBranches.mockReset().mockResolvedValue([])
    managerSwitchBranch.mockReset()
    managerEnsureSessionWorktree.mockReset()
    registerWorkspaceHandlers(windowGetter, hostPinnedAppLocation, { registry, manager })
  })

  afterEach(() => {
    clearMainHbsSessionWorkspaceRootSelection('session-worktree')
    for (const root of createdRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  it('binds glTF images and buffers to the model directory and checks source identity', async () => {
    const fixture = mediaBatchFixture()
    const payload = { folderPath: fixture.root, relativePath: 'model.gltf' }
    const write = (uri: string) => fs.writeFileSync(path.join(fixture.root, payload.relativePath), JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri }] }))
    const read = (revision?: string) => Promise.resolve(handler('workspace:read-scene')({ sender: fixture.sender }, { ...payload, revision })) as Promise<import('@shared/workspace/scenePreview').ScenePacket>
    try {
      const file = path.join(fixture.root, 'mesh one.bin')
      fs.writeFileSync(file, 'mesh')
      write('mesh%20one.bin')
      const result = await read()
      expect(Buffer.from(result.resources[0].bytes).toString()).toBe('mesh')
      fs.writeFileSync(file, 'changed')
      expect((await read(result.revision)).bundleRevision).not.toBe(result.bundleRevision)
      for (const uri of ['../other.bin', 'https://example.org/test.bin', 'file:///test.bin', '%2e%2e/sibling', 'C:%5Ctest.bin']) {
        write(uri)
        await expect(read()).rejects.toThrow('scene_external_resource')
      }
      await expect(read(result.revision)).rejects.toThrow('scene_version_changed')
    } finally { fixture.release() }
  })

  it.runIf(['ffmpeg', 'ffprobe'].every(name => spawnSync(name, ['-version'], { windowsHide: true }).status === 0))('exports adjacent non-destructive media edits from a verified version', async () => {
    const fixture = mediaBatchFixture()
    const invoke = (name: string, fields: Record<string, unknown>) => Promise.resolve(handler(name)({ sender: fixture.sender }, { folderPath: fixture.root, ...fields }))
    const src = path.join(fixture.root, 'clip.mp4')
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x48:r=20:d=2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-c:a', 'aac', src], { windowsHide: true })
      const original = fs.readFileSync(src)
      const relativePath = 'clip.mp4'
      const { revision } = await invoke(CHAT_FILE_METADATA_CHANNEL, { relativePath }) as { revision: string }
      const edit = { revision, action: 'trim', startSec: .25, endSec: 1.25 }
      const run = (params: Record<string, unknown>) => invoke('workspace:edit-media-copy', { requestId: 'edit', relativePath, edit: { ...edit, ...params } }) as Promise<{ outputRelativePath: string }>
      const cancelled = run({})
      const rejected = expect(cancelled).rejects.toThrow()
      await handler('workspace:cancel-media-edit')({ sender: fixture.sender }, { requestId: 'edit' })
      await rejected
      for (const [action, value, seconds] of [['trim', undefined, 1], ['remove', undefined, 1], ['extract', undefined, 1], ['speed', 2, .5],
        ['rotate', 90, 1], ['crop', 1, 1], ['gain', 0, 1], ['fade', .1, 1]] as const) {
        const result = await run({ action, value })
        const info = await invoke('workspace:probe-media', { relativePath: result.outputRelativePath }) as import('@shared/workspace/workspaceFiles').WorkspaceMediaDiagnostics
        expect(Math.abs(info.durationSeconds! - seconds)).toBeLessThan(.11)
        expect(info.audio).toBeTruthy()
        if (action === 'extract') expect(info.video).toBeFalsy()
        if (action === 'rotate') expect(info.video).toMatchObject({ width: 48, height: 64 })
        if (action === 'crop') expect(info.video).toMatchObject({ width: 48, height: 48 })
      }
      expect(fs.readFileSync(src)).toEqual(original)
      expect(fs.readdirSync(fixture.root).filter(file => file.includes('.edited'))).toHaveLength(8)
      await expect(run({ action: 'gain', value: '0,evil' })).rejects.toThrow('invalid_media_edit_value')
      await expect(run({ action: 'remove', startSec: 0, endSec: 2 })).rejects.toThrow('media_empty_result')
      fs.writeFileSync(src, 'replaced')
      await expect(run({})).rejects.toThrow('media_version_changed')
    } finally { fixture.release() }
  }, 30_000)

  it('processes >1000-item batches without duplicates, isolates bad files, and aborts on renderer close', async () => {
    const fixture = mediaBatchFixture()
    const paths = Array.from({ length: 1001 }, (_, index) => `${index}.png`)
    for (const filename of paths) fs.writeFileSync(path.join(fixture.root, filename), 'source')
    const extract = vi.spyOn(WorkspaceMediaOperations.prototype, 'extractOcrText').mockImplementation(async (_root, relativePath, options) => {
      expect(isCurrentMainWorkspaceToolExecutionContext(options.source.context)).toBe(true)
      expect(options.source.target.scopeRelativePath).toBe(relativePath)
      return { ok: true, message: 'extracted' } as never
    })
    try {
      await expect(fixture.run([...paths, './0.png'])).resolves.toMatchObject({ ok: true, total: 1001, succeeded: 1001, failed: 0 })
      expect(extract).toHaveBeenCalledTimes(1001)
      expect(extract.mock.calls.at(-1)?.[1]).toBe('1000.png')
    } finally { extract.mockRestore(); fixture.release() }

    const iso = mediaBatchFixture()
    fs.writeFileSync(path.join(iso.root, 'healthy.png'), 'keep original')
    fs.mkdirSync(path.join(iso.root, 'directory.png'))
    const isoExtract = vi.spyOn(WorkspaceMediaOperations.prototype, 'extractOcrText').mockResolvedValue({ ok: true, message: 'extracted' } as never)
    const originalAuth = WorkspaceManager.prototype.authorizeMediaSource
    const authorize = vi.spyOn(WorkspaceManager.prototype, 'authorizeMediaSource').mockImplementation(function (this: WorkspaceManager, context, target, signal) {
      if (target.scopeRelativePath === 'denied.png') throw Object.assign(new Error('access denied'), { code: 'EACCES' })
      return originalAuth.call(this, context, target, signal)
    })
    try {
      await expect(iso.run(['missing.png', 'denied.png', 'directory.png', '../outside.png', 'healthy.png'])).resolves.toMatchObject({
        ok: false, total: 5, succeeded: 1, failed: 4,
        items: [
          { sourcePath: 'missing.png', ok: false }, { sourcePath: 'denied.png', ok: false, message: 'access denied' },
          { sourcePath: 'directory.png', ok: false }, { sourcePath: '../outside.png', ok: false }, { sourcePath: 'healthy.png', ok: true },
        ],
      })
      expect(isoExtract).toHaveBeenCalledOnce()
      await expect(iso.run(['healthy.png', 1])).rejects.toThrow('workspace_batch_paths_invalid')
    } finally { authorize.mockRestore(); isoExtract.mockRestore(); iso.release() }

    const abortFixture = mediaBatchFixture()
    for (const file of ['first.png', 'second.png']) fs.writeFileSync(path.join(abortFixture.root, file), 'source')
    let onStart!: () => void
    const started = new Promise<void>(resolve => { onStart = resolve })
    const abortExtract = vi.spyOn(WorkspaceMediaOperations.prototype, 'extractOcrText').mockImplementation(async (_root, _path, { source }) => {
      onStart()
      return await new Promise((_resolve, reject) => source.signal!.addEventListener('abort', () => reject(source.signal!.reason), { once: true }))
    })
    try {
      const pending = abortFixture.run(['first.png', 'second.png'])
      const checked = expect(pending).rejects.toThrow('workspace_media_owner_closed')
      await started
      abortFixture.sender.emit('destroyed')
      await checked
      expect(abortExtract).toHaveBeenCalledOnce()
      expect(abortFixture.sender.listenerCount('destroyed')).toBe(0)
    } finally { abortExtract.mockRestore(); abortFixture.release() }
  })

  it('reads Office files and long-running media jobs tied to the requesting renderer lifetime', async () => {
    const { root: officeRoot, workspace: officeWs } = createRegisteredWorkspace('office-preview-ipc-', 'office-preview', true)
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['实际内容', 42]]), 'Sheet one')
    const bytes = Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))
    fs.writeFileSync(path.join(officeRoot, 'book.xlsx'), bytes)
    const sender = Object.assign(new EventEmitter(), { id: 91 })
    const otherSender = Object.assign(new EventEmitter(), { id: 92 })
    const request = (requestId: string, folderPath = officeWs.path) => ({ folderPath, relativePath: 'book.xlsx', options: { requestId } })
    const allowed = handler(WORKSPACE_OFFICE_PREVIEW_CHANNEL)({ sender }, request('read'))
    await handler(WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL)({ sender: otherSender }, { requestId: 'read' })
    await expect(allowed).resolves.toMatchObject({ kind: 'sheet', cells: [{ text: '实际内容' }, { text: '42' }] })
    const cancelled = handler(WORKSPACE_OFFICE_PREVIEW_CHANNEL)({ sender }, request('cancel'))
    const cancellation = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    await handler(WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL)({ sender }, { requestId: 'cancel' })
    await cancellation
    const destroyed = handler(WORKSPACE_OFFICE_PREVIEW_CHANNEL)({ sender }, request('destroy'))
    const destruction = expect(destroyed).rejects.toMatchObject({ name: 'AbortError' })
    sender.emit('destroyed')
    await destruction
    await expect(handler(WORKSPACE_OFFICE_PREVIEW_CHANNEL)({ sender }, request('forged', path.join(officeRoot, 'unregistered')))).rejects.toThrow()
    expect(sender.listenerCount('destroyed')).toBe(0)
    expect(fs.readFileSync(path.join(officeRoot, 'book.xlsx'))).toEqual(bytes)

    const { root: mediaRoot, workspace: mediaWs } = createRegisteredWorkspace('media-lifetime-', 'media-lifetime', true)
    fs.writeFileSync(path.join(mediaRoot, 'clip.mp4'), 'media source')
    const actualManager = new WorkspaceManager()
    let onStart!: () => void
    const started = new Promise<void>(resolve => { onStart = resolve })
    vi.spyOn(actualManager, 'transcribeMedia').mockImplementation(async (_folder, _relativePath, { source }) => {
      expect(isCurrentMainWorkspaceToolExecutionContext(source.context)).toBe(true)
      return await new Promise((_resolve, reject) => {
        source.signal!.addEventListener('abort', () => reject(source.signal!.reason), { once: true })
        onStart()
      })
    })
    electronHarness.resetIpcState()
    registerWorkspaceHandlers(windowGetter, hostPinnedAppLocation, { registry, manager: actualManager })
    const mediaSender = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    const release = installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: registry.loadWorkspaces }))
    try {
      const pending = Promise.resolve(handler('workspace:transcribe-media')({ sender: mediaSender }, { folderPath: mediaWs.path, relativePath: 'clip.mp4' }))
      await Promise.race([started, pending])
      mediaSender.emit('destroyed')
      await expect(pending).rejects.toThrow('workspace_media_owner_closed')
      expect(mediaSender.listenerCount('destroyed')).toBe(0)
    } finally { release() }
  })

  it('captures chat file attachments, enforces byte ceilings, and distinguishes read errors', async () => {
    const { root, workspace } = createRegisteredWorkspace('chat-file-capture-', 'capture-workspace', true)
    const actualManager = new WorkspaceManager()
    const readFileAuthorized = vi.fn(actualManager.readFileAuthorized.bind(actualManager))
    electronHarness.resetIpcState()
    registerWorkspaceHandlers(windowGetter, hostPinnedAppLocation, {
      registry,
      manager: Object.assign(actualManager, { readFileAuthorized }) as unknown as ManagerControl,
    })
    const files = [
      { name: 'screen.png', type: 'image', mimeType: 'image/png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') },
      { name: 'report.pdf', type: 'file', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.7\nraw\0binary\xff', 'latin1') },
      { name: 'bundle.zip', type: 'file', mimeType: 'application/zip', bytes: Buffer.from([0x50, 0x4b, 3, 4, 0, 0xff, 0, 1]) },
    ]
    for (const file of files) {
      fs.writeFileSync(path.join(root, file.name), file.bytes)
      const payload = { folderPath: workspace.path, relativePath: file.name }
      await expect(handler(CHAT_FILE_METADATA_CHANNEL)({}, payload)).resolves.toMatchObject({ name: file.name, byteLength: file.bytes.length, mimeType: file.mimeType, isText: false })
      await expect(handler(CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL)({}, payload)).resolves.toEqual({
        name: file.name, type: file.type, mimeType: file.mimeType, content: file.bytes.toString('base64'),
        source: { workspacePath: workspace.path, relativePath: file.name },
      })
    }
    await expect(handler(CHAT_FILE_METADATA_CHANNEL)({}, { folderPath: workspace.path, relativePath: 'missing.txt' })).resolves.toBeNull()
    await expect(handler(CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL)({}, { folderPath: path.join(root, 'unregistered'), relativePath: 'screen.png' })).rejects.toThrow()

    const largePath = path.join(root, 'large.bin')
    fs.writeFileSync(largePath, '')
    fs.truncateSync(largePath, 6 * 1024 * 1024)
    const reads = vi.spyOn(fs, 'readSync')
    try {
      await expect(handler(CHAT_FILE_METADATA_CHANNEL)({}, { folderPath: workspace.path, relativePath: 'large.bin' })).resolves.toMatchObject({ byteLength: 6 * 1024 * 1024 })
      expect(reads.mock.calls.every((call) => !(call[1] instanceof Buffer) || call[1].byteLength <= 512)).toBe(true)
    } finally { reads.mockRestore() }
    const attachment = await handler(CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL)({}, { folderPath: workspace.path, relativePath: 'large.bin' }) as { content: string }
    expect(Buffer.from(attachment.content, 'base64')).toHaveLength(6 * 1024 * 1024)
    fs.truncateSync(largePath, CHAT_USER_TURN_FILE_MAX_BYTES + 1)
    await expect(handler(CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL)({}, { folderPath: workspace.path, relativePath: 'large.bin' })).rejects.toThrow('chat_user_turn_file_bytes_exceeded')

    fs.writeFileSync(path.join(root, 'notes.md'), 'existing document')
    fs.mkdirSync(path.join(root, 'folder.md'))
    const readFile = (relativePath: string, revision?: string) => Promise.resolve(handler('workspace:read-file')(
      { sender: 'renderer' }, { folderPath: workspace.path, relativePath, ...(revision ? { revision } : {}) },
    ))
    const release = installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: registry.loadWorkspaces }))
    try {
      await expect(readFile('missing.md')).rejects.toThrow(/^workspace_file_not_found$/)
      await expect(readFile('notes.md')).resolves.toMatchObject({ content: 'existing document' })
      await expect(readFile('folder.md')).rejects.toThrow('目标不是文件')
      for (const code of ['EACCES', 'EPERM', 'EIO']) {
        const failure = Object.assign(new Error(`read failed: ${code}`), { code })
        readFileAuthorized.mockImplementationOnce(() => { throw failure })
        await expect(readFile('notes.md')).rejects.toBe(failure)
      }
      const parseFailure = new Error('ENOENT text inside an unrelated parse error')
      readFileAuthorized.mockImplementationOnce(() => { throw parseFailure })
      await expect(readFile('notes.md')).rejects.toBe(parseFailure)
      const metadata = await handler(CHAT_FILE_METADATA_CHANNEL)({ sender: 'renderer' }, { folderPath: workspace.path, relativePath: 'notes.md' }) as { revision: string }
      await expect(readFile('notes.md', metadata.revision)).resolves.toMatchObject({ content: 'existing document' })
      fs.writeFileSync(path.join(root, 'notes.md'), 'replacement')
      await expect(readFile('notes.md', metadata.revision)).rejects.toThrow('workspace_file_revision_changed')
    } finally { release() }
  })

  it('binds a Main-provisioned session worktree exclusively to its session across file surfaces and explorer preferences', async () => {
    const baseRoot = makeTempRoot('hbs-workspace-base-')
    const worktreeRoot = makeTempRoot('hbs-workspace-worktree-')
    const forgedRoot = makeTempRoot('hbs-workspace-forged-')
    const registeredWorkspace = { id: 'workspace-base', name: 'Base workspace', path: fs.realpathSync.native(baseRoot), branch: 'main' }
    const provisionedWorktree = {
      id: 'worktree-session', name: 'Session worktree', path: fs.realpathSync.native(worktreeRoot),
      branch: 'hongbaoshu/session-worktree', kind: 'worktree' as const, basePath: registeredWorkspace.path,
      baseWorkspaceId: registeredWorkspace.id, sessionId: 'session-worktree', workspaceAvailability: 'available' as const,
      isGitRepo: true, hasChanges: false, changedFiles: 0, stagedFiles: 0, ahead: 0, behind: 0,
    }
    const documentPath = path.join(provisionedWorktree.path, 'notes.txt')
    fs.writeFileSync(documentPath, 'before', 'utf8')
    registry.loadWorkspaces.mockReturnValue([registeredWorkspace])

    const authorityDependencies = { loadWorkspaces: () => registry.loadWorkspaces() }
    const authorityPort = createMainOwnedWorkspaceFilesystemAuthorityPort(authorityDependencies)
    const releaseAuthorityPort = installWorkspaceFilesystemAuthorityPort(authorityPort)
    const releaseSidecarAuthority = installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(authorityDependencies))
    const actualManager = new WorkspaceManager()
    const listChangedFiles = vi.fn().mockReturnValue([{ path: 'notes.txt', status: 'modified' }])
    const loadFileExplorerExpandedPaths = vi.fn().mockReturnValue(['src'])
    const saveFileExplorerExpandedPaths = vi.fn().mockReturnValue(['src', 'test'])
    const loadFileExplorerPinnedPaths = vi.fn().mockReturnValue(['notes.txt'])
    const saveFileExplorerPinnedPaths = vi.fn().mockReturnValue(['notes.txt', 'src/index.ts'])
    const testManager = {
      ...manager,
      ensureSessionWorktree: vi.fn().mockResolvedValue({ created: true, workspace: provisionedWorktree }),
      readFileAuthorized: actualManager.readFileAuthorized.bind(actualManager),
      writeFileAsync: actualManager.writeFileAsync.bind(actualManager),
      listChangedFiles, loadFileExplorerExpandedPaths, saveFileExplorerExpandedPaths, loadFileExplorerPinnedPaths, saveFileExplorerPinnedPaths,
    } as unknown as ManagerControl

    electronHarness.resetIpcState()
    registerWorkspaceHandlers(windowGetter, hostPinnedAppLocation, { registry, manager: testManager, filesystemAuthority: authorityPort })

    try {
      await expect(Promise.resolve(handler('workspace:ensure-session-worktree')(
        { sender: 'renderer' }, { folderPath: registeredWorkspace.path, workspaceId: registeredWorkspace.id, sessionId: 'session-worktree' },
      ))).resolves.toMatchObject({ workspace: provisionedWorktree })

      const binding = resolveMainHbsSessionWorkspaceBinding({
        sessionId: 'session-worktree', preferProvisionedSessionWorktree: true, legacyPathSelectors: [], registeredWorkspaces: registry.loadWorkspaces(),
      })
      expect(binding?.workspaceId).toBe(provisionedWorktree.id)
      const executionContext = issueMainProvisionedSessionWorktreeContext(binding!, {
        accessMode: 'workspace-write', sessionId: 'session-worktree', actor: 'main-agent', persistence: 'runtime',
      })
      expect(isCurrentMainWorkspaceToolExecutionContext(executionContext)).toBe(true)
      expect(resolvePathWithinToolExecutionContext(executionContext, '.').absolutePath).toBe(provisionedWorktree.path)

      const assetRoot = path.join(provisionedWorktree.path, '.hongbaoshu')
      fs.mkdirSync(assetRoot, { recursive: true })
      fs.writeFileSync(path.join(assetRoot, 'worktree-asset.json'), '{"ok":true}')
      const issueWorkspaceAuthority = createChatWorkspaceAssetAuthorityIssuer({ binding: binding!, sessionId: 'session-worktree' })!
      const assetLease = createMainOwnedWorkspaceAssetScanLease({
        workspacePath: provisionedWorktree.path, sessionId: 'session-worktree', loadWorkspaces: () => registry.loadWorkspaces(), issueWorkspaceAuthority,
      })
      expect(assetLease.authority.listDirectory(assetRoot).map((e) => e.name)).toContain('worktree-asset.json')

      const opCtx = (source: 'files-view' | 'documents-view' | 'diff-view') => ({
        sessionId: provisionedWorktree.sessionId, workspaceId: provisionedWorktree.id, workspaceRoot: provisionedWorktree.path, actor: 'user' as const, source,
      })

      for (const [channel, action] of [['workspace:open-in-system', undefined], ['workspace:reveal-in-system', undefined], ['workspace:user-file-action', 'open-editor']] as const) {
        const req = { folderPath: provisionedWorktree.path, relativePath: 'notes.txt', context: opCtx('files-view'), ...(action ? { action } : {}) }
        await expect(handler(channel)({ sender: 'renderer' }, req)).resolves.toEqual({ ok: true })
        await expect(handler(channel)({ sender: 'renderer' }, { ...req, context: { ...req.context, sessionId: 'another-session' } })).rejects.toThrow(/workspace_selector_(?:invalid|not_registered)/)
      }
      expect(mocks.shellOpenPath).toHaveBeenCalledExactlyOnceWith(documentPath)
      expect(mocks.shellShowItemInFolder).toHaveBeenCalledExactlyOnceWith(documentPath)
      expect(new URL(mocks.shellOpenExternal.mock.calls[0][0]).protocol).toBe('vscode:')

      await expect(handler('workspace:list-files')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, maxDepth: 2, context: opCtx('files-view') }))
        .resolves.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'notes.txt' })]))
      await expect(Promise.resolve(handler('workspace:read-file')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, relativePath: 'notes.txt', context: opCtx('documents-view') })))
        .resolves.toMatchObject({ path: 'notes.txt', content: 'before' })
      await expect(Promise.resolve(handler('workspace:write-file')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, relativePath: 'notes.txt', content: 'after', context: opCtx('documents-view') })))
        .resolves.toMatchObject({ path: 'notes.txt', content: 'after' })
      await expect(Promise.resolve(handler('workspace:list-changed-files')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, context: opCtx('diff-view') })))
        .resolves.toEqual([{ path: 'notes.txt', status: 'modified' }])
      await expect(Promise.resolve(handler('workspace:file-explorer-expanded-paths:get')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, context: opCtx('files-view') }))).resolves.toEqual(['src'])
      await expect(Promise.resolve(handler('workspace:file-explorer-expanded-paths:set')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, expandedPaths: ['src', 'test'], context: opCtx('files-view') }))).resolves.toEqual(['src', 'test'])
      await expect(Promise.resolve(handler('workspace:file-explorer-pinned-paths:get')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, context: opCtx('files-view') }))).resolves.toEqual(['notes.txt'])
      await expect(Promise.resolve(handler('workspace:file-explorer-pinned-paths:set')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, pinnedPaths: ['notes.txt', 'src/index.ts'], context: opCtx('files-view') }))).resolves.toEqual(['notes.txt', 'src/index.ts'])

      // Reject wrong session, forged workspaceId, forged root, and post-revocation calls
      await expect(Promise.resolve(handler('workspace:read-file')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, relativePath: 'notes.txt', context: { ...opCtx('files-view'), sessionId: 'another-session' } }))).rejects.toThrow(/workspace_selector_(?:invalid|not_registered)/)
      await expect(Promise.resolve(handler('workspace:file-explorer-expanded-paths:get')({ sender: 'renderer' }, { workspaceId: 'forged-worktree', folderPath: provisionedWorktree.path, context: opCtx('files-view') }))).rejects.toThrow('workspace_selector_invalid')
      await expect(Promise.resolve(handler('workspace:read-file')({ sender: 'renderer' }, { folderPath: forgedRoot, relativePath: 'notes.txt', context: { ...opCtx('files-view'), workspaceRoot: forgedRoot } }))).rejects.toThrow(/workspace_selector_(?:invalid|not_registered)/)

      clearMainHbsSessionWorkspaceRootSelection('session-worktree')
      expect(isCurrentMainWorkspaceToolExecutionContext(executionContext)).toBe(false)
      expect(assetLease.authority.isCurrent()).toBe(false)
      assetLease.release()
      await expect(Promise.resolve(handler('workspace:read-file')({ sender: 'renderer' }, { folderPath: provisionedWorktree.path, relativePath: 'notes.txt', context: opCtx('files-view') }))).rejects.toThrow(/workspace_selector_(?:invalid|not_registered)/)
    } finally {
      releaseSidecarAuthority()
      releaseAuthorityPort()
    }
  })

  it('allows private generated media previews only for the owning session and never as project access', async () => {
    const { resolveMainSessionExecutionDirectory } = await import('../../services/tools/permissions/session-execution-directory')
    const binding = resolveMainSessionExecutionDirectory('preview-session')
    const folderPath = binding.canonicalPath
    const relativePath = 'generated-audio/test.wav'
    const context = { sessionId: 'preview-session', workspaceId: null, workspaceRoot: folderPath, actor: 'user', source: 'chat' }
    const request = { folderPath, relativePath, context }
    fs.mkdirSync(path.join(folderPath, 'generated-audio'), { recursive: true })
    fs.writeFileSync(path.join(folderPath, relativePath), 'fixture')
    const metadata = vi.fn().mockResolvedValue({ name: 'test.wav' })
    registerWorkspaceHandlers(windowGetter, hostPinnedAppLocation, { registry, manager: { ...manager, getChatFileMetadataAuthorized: metadata } })
    const read = (patch: object) => handler(CHAT_FILE_METADATA_CHANNEL)({}, { ...request, ...patch })
    await expect(read({})).resolves.toEqual({ name: 'test.wav' })
    expect(metadata.mock.calls[0][0]).toMatchObject({ workspaceId: binding.workspaceId, sessionId: context.sessionId })
    expect(isCurrentMainWorkspaceToolExecutionContext(metadata.mock.calls[0][0])).toBe(false)
    for (const patch of [{ sessionId: 'unrelated' }, { workspaceRoot: os.tmpdir() }, { workspaceId: 'another' }, { source: 'runtime' }]) {
      await expect(read({ context: { ...context, ...patch } })).rejects.toThrow('workspace_selector_not_registered')
    }
    for (const entry of ['test.wav', 'generated-audio/../test.wav', 'generated-audio/test.txt']) {
      await expect(read({ relativePath: entry })).rejects.toThrow('workspace_selector_not_registered')
    }
    await expect(handler('workspace:write-file')({}, { ...request, content: 'no' })).rejects.toThrow('workspace_selector_not_registered')
    expect(metadata).toHaveBeenCalledTimes(1)
  })

  it('enforces Host-pinned registry, activate/remove/save, Documents preview, offline status, and branch switching contracts', async () => {
    const untrusted = { sender: 'untrusted-renderer' }
    mocks.assertHostPinnedMainFrame.mockImplementationOnce(() => { throw new Error('host_frame_not_trusted') })
    expect(() => handler('workspace:select-and-register')(untrusted)).toThrow('host_frame_not_trusted')
    expect(windowGetter).not.toHaveBeenCalled()

    const event = { sender: 'renderer' }
    await expect(Promise.resolve(handler('workspace:select-folder')(event))).resolves.toBeNull()
    await expect(Promise.resolve(handler('workspace:select-and-register')(event))).resolves.toBeNull()
    expect(registry.selectFolderDetails).toHaveBeenCalledExactlyOnceWith(parentWindow)
    expect(registry.selectAndRegisterWorkspace).toHaveBeenCalledExactlyOnceWith(parentWindow)

    const activeWorkspace = { id: 'workspace-1', name: 'Workspace 1', path: 'D:\\workspace-1', branch: 'main' }
    registry.activateWorkspace.mockImplementation((id) => (id === null ? null : activeWorkspace))
    expect(handler('workspace:activate')(event, { workspaceId: 'workspace-1' })).toEqual(activeWorkspace)
    expect(handler('workspace:activate')(event, { workspaceId: null })).toBeNull()
    await expect(Promise.resolve(handler('workspace:remove')(event, { workspaceId: 'workspace-1' }))).resolves.toEqual([])

    for (const bad of [undefined, null, [], {}, { workspaceId: 1 }, { workspaceId: 'w', extra: true }, { id: 'w' }]) {
      expect(() => handler('workspace:activate')(event, bad)).toThrow('workspace_registry_request_invalid')
      expect(() => handler('workspace:remove')(event, bad)).toThrow('workspace_registry_request_invalid')
    }
    expect(() => handler('workspace:remove')(event, { workspaceId: null })).toThrow('workspace_registry_request_invalid')
    expect(handler('workspace:ensure-default-local')(event)).toBeNull()
    expect(handler('workspace:ensure-default-local')(event, { force: true })).toBeNull()
    for (const bad of [null, [], { force: 'yes' }, { force: true, extra: true }]) {
      expect(() => handler('workspace:ensure-default-local')(event, bad)).toThrow('workspace_registry_request_invalid')
    }
    expect(() => handler('workspace:save')(event, [activeWorkspace])).toThrow('workspace_save_deprecated_use_main_registry')

    const { root: regRoot, workspace: regWs } = createRegisteredWorkspace('hbs-workspace-handler-', 'workspace-main-owned')
    registry.selectAndRegisterWorkspace.mockResolvedValue(regWs as never)
    const selected = await Promise.resolve(handler('workspace:select-and-register')(event)) as typeof regWs
    const listed = handler('workspace:list')(event) as Array<typeof regWs>
    const binding = resolveMainHbsWorkspaceBinding({ sessionId: 's', selectors: [selected.path], registeredWorkspaces: listed })
    expect(binding.status).toBe('ready')
    if (binding.status === 'ready') {
      expect(isIssuedMainHbsWorkspaceBinding(binding.binding)).toBe(true)
      expect(revalidateMainHbsWorkspaceBinding(binding.binding)).toBe(true)
    }

    // Documents context preview
    const forgedRoot = makeTempRoot('hbs-workspace-doc-forged-')
    const projection = { pinned: [{ path: 'docs/README.md', title: 'Readme', excerpt: 'Pinned', source: 'file' as const }], excluded: [], manifestPath: path.join(regRoot, '.hongbaoshu/document-index.json') }
    const loadDocumentContextPreview = vi.fn().mockResolvedValue(projection)
    electronHarness.resetIpcState()
    registerWorkspaceHandlers(windowGetter, hostPinnedAppLocation, { registry, manager, loadDocumentContextPreview })
    await expect(Promise.resolve(handler('workspace:document-context-preview')(event, {
      folderPath: regRoot, context: { workspaceId: regWs.id, workspaceRoot: regRoot, actor: 'user', source: 'documents-view' },
    }))).resolves.toEqual(projection)
    await expect(Promise.resolve(handler('workspace:document-context-preview')(event, {
      folderPath: forgedRoot, context: { workspaceId: regWs.id, workspaceRoot: forgedRoot, actor: 'user', source: 'documents-view' },
    }))).rejects.toThrow(/workspace_selector_(?:invalid|not_registered)/)

    // Offline status & branch switching
    const offlineParent = makeTempRoot('hbs-workspace-offline-')
    const offlinePath = path.join(offlineParent, 'disconnected-workspace')
    registry.loadWorkspaces.mockReturnValue([{ id: 'workspace-offline', name: 'Offline', path: offlinePath, branch: 'main' }])
    managerGetStatus.mockResolvedValueOnce({ workspaceAvailability: 'offline', workspaceUnavailableReason: 'workspace_path_unavailable', isGitRepo: false, hasChanges: false, changedFiles: 0, stagedFiles: 0, ahead: 0, behind: 0 })
    await expect(Promise.resolve(handler('workspace:get-status')(event, offlinePath))).resolves.toMatchObject({ workspaceAvailability: 'offline' })
    expect(() => handler('workspace:get-status')(event, path.join(offlineParent, 'forged'))).toThrow(/workspace_selector_(?:invalid|not_registered)/)
    fs.mkdirSync(offlinePath)
    managerGetStatus.mockRejectedValueOnce(new Error('git not found'))
    await expect(Promise.resolve(handler('workspace:get-status')(event, offlinePath))).resolves.toMatchObject({ workspaceAvailability: 'available', gitStatusError: 'git not found' })

    managerGetBranches.mockResolvedValue(['main', 'feature/allowed'])
    managerSwitchBranch.mockResolvedValue({ success: true, message: 'switched' })
    await expect(Promise.resolve(handler('workspace:switch-branch')(event, { folderPath: offlinePath, branch: 'feature/forged' }))).rejects.toThrow('workspace_branch_not_listed')
    await expect(Promise.resolve(handler('workspace:switch-branch')(event, { folderPath: offlinePath, branch: 'feature/allowed' }))).resolves.toEqual({ success: true, message: 'switched' })
  })

  it('guards system shell paths, out-of-workspace deliveries, and unregistered read/write requests', async () => {
    const event = { sender: 'renderer' }
    await expect(Promise.resolve(handler('workspace:write-file')(event, { folderPath: 'D:\\workspace', relativePath: 'blocked.md', content: 'blocked' }))).rejects.toThrow(/workspace_selector_(?:invalid|not_registered)/)
    await expect(Promise.resolve(handler('workspace:read-file')(null, { folderPath: 'D:\\workspace', relativePath: 'blocked.md' }))).rejects.toThrow(/workspace_selector_(?:invalid|not_registered)/)

    const { root, workspace } = createRegisteredWorkspace('hbs-workspace-system-path-', 'workspace-system-path')
    const externalRoot = makeTempRoot('hbs-workspace-external-')
    const filePath = path.join(root, 'document.txt')
    const directoryPath = path.join(root, 'folder')
    fs.writeFileSync(filePath, 'content')
    fs.mkdirSync(directoryPath)
    fs.writeFileSync(path.join(externalRoot, 'secret.txt'), 'secret')
    fs.symlinkSync(externalRoot, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')

    await expect(Promise.resolve(handler('workspace:reveal-in-system')(event, { folderPath: workspace.path, relativePath: 'document.txt' }))).resolves.toEqual({ ok: true })
    expect(mocks.shellShowItemInFolder).toHaveBeenCalledWith(filePath)
    await expect(Promise.resolve(handler('workspace:open-in-system')(event, { folderPath: workspace.path, relativePath: 'folder' }))).resolves.toEqual({ ok: true })
    expect(mocks.shellOpenPath).toHaveBeenCalledWith(directoryPath)

    mocks.shellOpenPath.mockClear()
    mocks.shellShowItemInFolder.mockClear()
    for (const invalidPath of [path.join(root, 'document.txt'), String.raw`C:\secrets\document.txt`, '../document.txt', 'folder/../document.txt']) {
      await expect(Promise.resolve(handler('workspace:open-in-system')(event, { folderPath: root, relativePath: invalidPath }))).rejects.toThrow('workspace_system_relative_path_invalid')
    }
    await expect(Promise.resolve(handler('workspace:open-in-system')(event, { folderPath: root, relativePath: 'escape/secret.txt' }))).rejects.toThrow('workspace_path_reparse_escape')
    await expect(Promise.resolve(handler('workspace:open-in-system')(event, 'D:\\legacy'))).rejects.toThrow('workspace_request_invalid')
    await expect(Promise.resolve(handler('workspace:open-in-system')(event, { folderPath: 'D:\\unregistered', relativePath: '.', targetPath: 'D:\\forged' }))).rejects.toThrow('workspace_request_invalid')
    await expect(Promise.resolve(handler('workspace:open-in-system')(event, { folderPath: 'D:\\unregistered', relativePath: '.' }))).rejects.toThrow(/workspace_selector_(?:invalid|not_registered)/)
    mocks.assertHostPinnedMainFrame.mockImplementationOnce(() => { throw new Error('host_frame_not_trusted') })
    expect(() => handler('workspace:reveal-in-system')({ sender: 'untrusted' }, { folderPath: root, relativePath: '.' })).toThrow('host_frame_not_trusted')
    expect(mocks.shellOpenPath).not.toHaveBeenCalled()

    const deliveryRoot = makeTempRoot('hbs-external-delivery-')
    const file = path.join(fs.realpathSync.native(deliveryRoot), 'report.md')
    const other = path.join(deliveryRoot, 'other.md')
    fs.writeFileSync(file, 'report')
    fs.writeFileSync(other, 'other')
    vi.mocked(dialog.showOpenDialog)
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [other] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [file] })
    const open = () => handler(SELECT_DELIVERED_FILE_CHANNEL)(event, { absolutePath: file })
    await expect(open()).resolves.toEqual({ ok: false, message: 'cancelled' })
    await expect(open()).resolves.toEqual({ ok: false, message: 'selection-mismatch' })
    expect(mocks.shellOpenPath).not.toHaveBeenCalled()
    await expect(open()).resolves.toEqual({ ok: true })
    expect(mocks.shellOpenPath).toHaveBeenCalledExactlyOnceWith(file)
  })

  it('fully saves and reopens large Selection history through IPC while retaining preview, version and authority checks', async () => {
    const { root, workspace } = createRegisteredWorkspace('selection-history-regression-', 'selection-history', true)
    const dependencies = { loadWorkspaces: () => registry.loadWorkspaces() }
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
    const releaseAuthority = installWorkspaceFilesystemAuthorityPort(authority)
    const releaseSidecar = installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(dependencies))
    const context = { workspaceId: workspace.id, workspaceRoot: workspace.path, actor: 'user' as const, source: 'files-view' as const }
    const invoke = async <T,>(channel: string, payload: unknown): Promise<T> => (await handler(channel)({ sender: 'renderer' }, payload) as T)
    const read = (relativePath = SELECTION_AI_RUNS_PATH, fullText = false) => invoke<WorkspaceFileContent>('workspace:read-file', {
      folderPath: workspace.path, relativePath, context, ...(fullText ? { fullText } : {}),
    })
    const write = (content: string, expectedLastModifiedAt: number | null | undefined, relativePath = SELECTION_AI_RUNS_PATH) => invoke<WorkspaceFileContent>('workspace:write-file', {
      folderPath: workspace.path, relativePath, content, expectedLastModifiedAt, context,
    })
    const registerFresh = () => {
      electronHarness.resetIpcState()
      registerWorkspaceHandlers(windowGetter, hostPinnedAppLocation, { registry, manager: new WorkspaceManager(), filesystemAuthority: authority })
    }
    const makeRun = (id: string, output = 'answer') => ({
      id, scope: 'plan-document', status: 'ready', planId: 'plan', selectionText: 'selection', prompt: 'rewrite', output,
      createdAt: '2026-10-20T00:00:00Z', updatedAt: '2026-10-20T00:00:00Z',
    })
    try {
      registerFresh()
      const output = '中文😀'.repeat(650_000) + 'END'
      const runs = Array.from({ length: 200 }, (_, index) => makeRun(`old-${index}`, index === 199 ? output : 'answer'))
      await invoke<WorkspacePathMutationResult>('workspace:create-folder', { folderPath: workspace.path, relativePath: '.hongbaoshu', context })
      await invoke<WorkspacePathMutationResult>('workspace:create-file', {
        folderPath: workspace.path, relativePath: SELECTION_AI_RUNS_PATH, content: '{"version":1,"runs":[]}', context, collisionStrategy: 'error',
      })
      const saved = await write(JSON.stringify({ version: 1, runs }), (await read()).lastModifiedAt)
      const file = path.join(root, SELECTION_AI_RUNS_PATH)
      expect(fs.statSync(file).size).toBeGreaterThan(5 * 1024 * 1024)
      expect(saved.readMode).toBe('full')
      expect(JSON.parse(saved.content).runs.at(-1).output).toBe(output)
      registerFresh()
      const reopened = await read()
      expect(JSON.parse(reopened.content).runs.at(-1).output).toBe(output)
      runs.unshift(makeRun('new'))
      const appended = await write(JSON.stringify({ version: 1, runs }), reopened.lastModifiedAt)
      expect(JSON.parse(appended.content).runs).toHaveLength(201)
      runs.at(-1)!.status = 'accepted'
      await write(JSON.stringify({ version: 1, runs }), appended.lastModifiedAt)
      expect(JSON.parse((await read()).content).runs.at(-1)).toMatchObject({ status: 'accepted', output })
      fs.writeFileSync(path.join(root, 'large.txt'), output)
      expect(await read('large.txt')).toMatchObject({ readMode: 'metadata', fallbackReason: 'too-large' })
      const source = await read('large.txt', true)
      expect(source.content).toBe(output)
      const changed = output + ' updated'
      expect(await write(changed, source.lastModifiedAt, 'large.txt')).toMatchObject({ readMode: 'full', content: changed })
      const before = fs.readFileSync(file)
      await expect(write('{}', 1)).rejects.toThrow(/changed/i)
      registry.loadWorkspaces.mockReturnValue([])
      await expect(read()).rejects.toThrow()
      expect(fs.readFileSync(file)).toEqual(before)
    } finally {
      releaseSidecar()
      releaseAuthority()
    }
  }, 30_000)
})

describe('Workspace collection editor window lifecycle', () => {
  const localHandlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>()
  const pick = vi.fn()
  const directory: MainWorkspaceDirectorySelection = {
    directory: { path: 'F:/selected', repoName: 'Selected', isGitRepo: true, hasChanges: false, changedFiles: 0, stagedFiles: 0, ahead: 0, behind: 0 },
    assertCurrent: () => undefined,
    resolveRegistration: (entries) => entries.find((entry) => entry.path === 'F:/selected') ?? { id: 'selected', name: 'Selected', path: 'F:/selected', branch: 'main' },
  }
  let sender: WebContents & EventEmitter
  const invoke = (channel: string, input?: unknown, owner = sender) => localHandlers.get(channel)!({ sender: owner } as IpcMainInvokeEvent, input)
  const begin = () => invoke(WORKSPACE_COLLECTION_CHANNELS.beginEdit) as { editId: string }

  beforeEach(() => {
    mocks.mockCollectionConfig = true
    mocks.collectionConfig.workspaces = []
    mocks.collectionConfig.workspaceCollections = undefined
    mocks.collectionConfig.write.mockReset()
    localHandlers.clear()
    pick.mockReset().mockResolvedValue(directory)
    sender = Object.assign(new EventEmitter(), { id: 1, send: vi.fn() }) as unknown as WebContents & EventEmitter
    registerWorkspaceCollectionEditorHandlers({
      handle: (channel, listener) => localHandlers.set(channel, listener),
      windowGetter: () => null,
      registry: { loadWorkspaces: () => mocks.collectionConfig.workspaces, selectDirectoryForRegistration: pick },
    })
  })

  afterEach(() => { mocks.mockCollectionConfig = false })

  it('binds uncommitted selections to their sender, releases them on lifecycle events, and persists explicit workspace slots', async () => {
    const { editId } = begin()
    const selected = await invoke(WORKSPACE_COLLECTION_CHANNELS.selectPath, { editId }) as { selectionId: string }
    const input = { editId, name: 'Saved', roots: [{ selectionId: selected.selectionId }] }
    expect(() => invoke(WORKSPACE_COLLECTION_CHANNELS.commitEdit, input, { id: 2 } as WebContents & EventEmitter)).toThrow('edit_unavailable')
    expect(mocks.collectionConfig.write).not.toHaveBeenCalled()
    invoke(WORKSPACE_COLLECTION_CHANNELS.commitEdit, input)
    expect(mocks.collectionConfig.write).toHaveBeenCalledOnce()
    expect(sender.send).toHaveBeenCalledWith(WORKSPACE_COLLECTION_CHANNELS.changed, mocks.collectionConfig.workspaceCollections)

    const legacySnapshot = mocks.collectionConfig.workspaceCollections as WorkspaceCollectionsSnapshot
    expect(legacySnapshot.collections[0]?.slots).toBeUndefined()
    expect(effectiveWorkspaceSlots(legacySnapshot.collections[0])).toEqual([BUILTIN_CHAT_WORKSPACE_SLOT_ID])
    expect(workspaceHasSlot(legacySnapshot.collections[0], BUILTIN_CHAT_WORKSPACE_SLOT_ID)).toBe(true)

    const second = begin()
    invoke(WORKSPACE_COLLECTION_CHANNELS.commitEdit, {
      editId: second.editId, id: legacySnapshot.collections[0]!.id, name: 'Studio Only', roots: [{ workspaceId: 'selected' }], slots: ['sample-workspace.authoring', 'sample-workspace.authoring'],
    })
    const studioSnapshot = mocks.collectionConfig.workspaceCollections as WorkspaceCollectionsSnapshot
    expect(studioSnapshot.collections[0]?.slots).toEqual(['sample-workspace.authoring'])
    expect(workspaceHasSlot(studioSnapshot.collections[0], BUILTIN_CHAT_WORKSPACE_SLOT_ID)).toBe(false)

    const third = begin()
    invoke(WORKSPACE_COLLECTION_CHANNELS.commitEdit, {
      editId: third.editId, id: studioSnapshot.collections[0]!.id, name: 'Unassigned', roots: [{ workspaceId: 'selected' }], slots: [],
    })
    expect((mocks.collectionConfig.workspaceCollections as WorkspaceCollectionsSnapshot).collections[0]?.slots).toEqual([])

    mocks.collectionConfig.write.mockClear()
    for (const lifecycleEvent of ['did-navigate', 'render-process-gone', 'destroyed']) {
      const { editId: nextId } = begin()
      const picked = await invoke(WORKSPACE_COLLECTION_CHANNELS.selectPath, { editId: nextId }) as { selectionId: string }
      sender.emit(lifecycleEvent)
      expect(() => invoke(WORKSPACE_COLLECTION_CHANNELS.commitEdit, { editId: nextId, name: 'Closed', roots: [{ selectionId: picked.selectionId }] })).toThrow('edit_unavailable')
    }
    let finish!: (value: MainWorkspaceDirectorySelection) => void
    pick.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const { editId: pendingId } = begin()
    const pendingSelection = invoke(WORKSPACE_COLLECTION_CHANNELS.selectPath, { editId: pendingId })
    sender.emit('did-navigate')
    begin()
    finish(directory)
    await expect(pendingSelection).resolves.toBeNull()
    expect(mocks.collectionConfig.write).not.toHaveBeenCalled()
  })
})

describe('Worktree IPC requests', () => {
  const localHandlers = new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => unknown>()
  const event = { sender: { send: vi.fn() } } as unknown as IpcMainInvokeEvent
  const resolve = vi.fn((input: { folderPath: string }) => {
    if (input.folderPath !== 'F:/registered') throw new Error('workspace_registry_selection_required')
    return { path: 'F:/canonical' }
  })
  const call = (channel: string, input: unknown) => localHandlers.get(channel)!(event, input)

  beforeEach(() => {
    vi.clearAllMocks()
    localHandlers.clear()
    registerWorktreeManagementHandlers({
      handle: (channel, listener) => localHandlers.set(channel, listener),
      resolveWorkspace: resolve,
    })
  })

  it('validates registered workspace identity, rejects malformed args/flags, and forwards explicit changes', () => {
    call(WORKTREE_CHANNELS.create, { workspacePath: 'F:/registered', branch: 'feature/中文', baseRef: 'HEAD' })
    expect(mocks.worktreeService.create).toHaveBeenCalledWith('F:/canonical', 'feature/中文', 'HEAD')
    expect(() => call(WORKTREE_CHANNELS.remove, { workspacePath: 'F:/other', worktreeId: 'tree' })).toThrow('selection_required')

    mocks.worktreeService.create.mockClear()
    expect(() => call(WORKTREE_CHANNELS.create, { workspacePath: 'F:/registered', branch: '--force' })).toThrow('ref_invalid')
    expect(() => call(WORKTREE_CHANNELS.create, { workspacePath: 'F:/registered', branch: 'feature/a', baseRef: '--orphan' })).toThrow('ref_invalid')
    expect(() => call(WORKTREE_CHANNELS.remove, { workspacePath: 'F:/registered', worktreeId: 'tree', force: true })).toThrow('key_invalid')
    expect(() => call(WORKTREE_CHANNELS.savePreferences, { autoCleanup: 'true' })).toThrow('preferences_invalid')
    expect(mocks.worktreeService.create).not.toHaveBeenCalled()
    expect(mocks.worktreeService.remove).not.toHaveBeenCalled()

    call(WORKTREE_CHANNELS.savePreferences, { autoCleanup: true, keepCount: 20 })
    expect(mocks.worktreeService.setPreferences).toHaveBeenCalledWith({ autoCleanup: true, keepCount: 20 })
    expect(event.sender.send).toHaveBeenCalledWith(WORKTREE_CHANNELS.changed)
    call(WORKTREE_CHANNELS.restore, { snapshotId: 'worktree-snapshot:id' })
    expect(mocks.worktreeService.restore).toHaveBeenCalledWith('worktree-snapshot:id')
    expect(() => call(WORKTREE_CHANNELS.restore, { snapshotId: 'id', directory: 'F:/other' })).toThrow('key_invalid')
  })
})
