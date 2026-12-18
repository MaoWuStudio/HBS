// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isCurrentMainWorkspaceToolExecutionContext,
  releaseMainWorkspaceToolExecutionContext,
} from '../../services/sandbox/execution-context/tool-execution-context'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  issueMainOwnedWorkspaceContext,
} from '../../services/workspace/files/workspace-filesystem-authority-composition'
import type { WorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import { MediaToolingService } from '../../services/workspace/media/media-tooling'
import { WorkspaceMediaOperations, type WorkspaceMediaOperationsHost } from '../../services/workspace/media/workspace-media-operations'
import type { WorkspaceEntry } from '../../services/workspace/registry/workspace-registry-service'
import type { WorkspaceHandlerDependencies } from './workspace-handler'

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock()
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('../runtime/host-pinned-app-trust', () => ({
  assertHostPinnedMainFrame: vi.fn(),
}))

class FakeWatcher extends EventEmitter {
  readonly close = vi.fn()
  constructor(readonly callback: (eventType: string, filename: string | Buffer | null) => void) { super() }
}

class FakeWebContents extends EventEmitter {
  readonly id = 71
  readonly send = vi.fn()
  isDestroyed = vi.fn(() => false)
}

class FakeWindow extends EventEmitter {
  readonly webContents = new FakeWebContents()
  isDestroyed = vi.fn(() => false)
}

type RegistryControl = NonNullable<WorkspaceHandlerDependencies['registry']>

describe('workspace tree and watch Main authority', () => {
  const createdRoots: string[] = []
  let workspaces: WorkspaceEntry[] = []
  let fakeWindow: FakeWindow
  let watchersByRoot: Map<string, FakeWatcher>
  let registry: RegistryControl
  let registerWorkspaceHandlers: typeof import('./workspace-handler')['registerWorkspaceHandlers']

  const workspaceEntry = (id: string, root: string): WorkspaceEntry => ({
    id, name: id, path: fs.realpathSync.native(root), branch: '', kind: 'main', baseWorkspaceId: null, sessionId: null,
  })
  const createRoot = (label: string) => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, `hbs-${label}-`))
    createdRoots.push(root)
    return root
  }
  const eventFor = (id = 71) => ({ sender: { id } })
  const handler = (channel: string) => {
    const registered = electronHarness.ipcHandlers.get(channel)
    if (!registered) throw new Error(`Missing IPC handler: ${channel}`)
    return registered
  }
  const register = (authority?: WorkspaceFilesystemAuthorityPort) => registerWorkspaceHandlers(
    () => fakeWindow as never,
    { kind: 'development-origin', origin: 'http://127.0.0.1:5173' },
    {
      registry,
      manager: {} as NonNullable<WorkspaceHandlerDependencies['manager']>,
      ...(authority ? { filesystemAuthority: authority } : {}),
      watchFileSystem: (filename, _options, listener) => {
        const watcher = new FakeWatcher(listener)
        watchersByRoot.set(path.resolve(filename), watcher)
        return watcher as unknown as fs.FSWatcher
      },
    },
  )

  beforeEach(async () => {
    vi.useFakeTimers()
    electronHarness.resetIpcState()
    workspaces = []
    watchersByRoot = new Map()
    fakeWindow = new FakeWindow()
    registry = {
      selectFolderDetails: vi.fn().mockResolvedValue(null),
      selectAndRegisterWorkspace: vi.fn().mockResolvedValue(null),
      selectDirectoryForRegistration: vi.fn().mockResolvedValue(null),
      loadWorkspaces: vi.fn(() => workspaces),
      activateWorkspace: vi.fn(() => null),
      removeWorkspace: vi.fn(async (workspaceId: string) => {
        workspaces = workspaces.filter((workspace) => workspace.id !== workspaceId)
        return workspaces
      }),
      ensureDefaultLocalWorkspace: vi.fn(() => null),
      getDefaultLocalSpaceInfo: vi.fn(() => ({} as never)),
      updateDefaultLocalSpace: vi.fn(() => ({} as never)),
    } as unknown as RegistryControl
    ;({ registerWorkspaceHandlers } = await import('./workspace-handler'))
  })

  afterEach(async () => {
    fakeWindow.emit('closed')
    vi.useRealTimers()
    vi.restoreAllMocks()
    for (const root of createdRoots.splice(0)) {
      if (!root.startsWith(`${path.resolve('.tmp/test-artifacts')}${path.sep}`)) throw new Error('Unexpected test cleanup target')
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    }
  })

  it('lists relative trees, supports lazy directory expansion, hides reparse entries, and yields during scans', async () => {
    const root = createRoot('workspace-tree-ready')
    const outside = createRoot('workspace-tree-outside')
    fs.mkdirSync(path.join(root, 'nested'))
    fs.writeFileSync(path.join(root, 'nested', 'inside.txt'), 'inside')
    fs.writeFileSync(path.join(root, 'root.txt'), 'root')
    fs.writeFileSync(path.join(outside, 'outside.txt'), 'outside')
    fs.symlinkSync(outside, path.join(root, 'linked-directory'), process.platform === 'win32' ? 'junction' : 'dir')
    workspaces = [workspaceEntry('workspace-a', root)]
    register()

    await expect(Promise.resolve(handler('workspace:list-files')(eventFor(), { folderPath: root }))).resolves.toEqual([
      { name: 'nested', path: 'nested', isFolder: true, children: [{ name: 'inside.txt', path: 'nested/inside.txt', isFolder: false }] },
      { name: 'root.txt', path: 'root.txt', isFolder: false },
    ])
    await expect(Promise.resolve(handler('workspace:list-directory')(eventFor(), { folderPath: root, relativePath: '' }))).resolves.toEqual([
      { name: 'nested', path: 'nested', isFolder: true },
      { name: 'root.txt', path: 'root.txt', isFolder: false },
    ])
    await expect(Promise.resolve(handler('workspace:list-directory')(eventFor(), { folderPath: root, relativePath: 'nested' }))).resolves.toEqual([
      { name: 'inside.txt', path: 'nested/inside.txt', isFolder: false },
    ])
    await expect(handler('workspace:list-directory')(eventFor(), { folderPath: root, relativePath: 'linked-directory' })).rejects.toThrow()

    vi.useRealTimers()
    const scanRoot = createRoot('workspace-tree-responsive')
    for (let i = 0; i < 180; i += 1) fs.writeFileSync(path.join(scanRoot, `file-${i}.txt`), '')
    workspaces = [workspaceEntry('workspace-a', scanRoot)]
    const base = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => workspaces })
    let scanContext: Parameters<WorkspaceFilesystemAuthorityPort['captureHostReadablePathIdentity']>[0]['context'] | undefined
    register({ ...base, captureHostReadablePathIdentity: (input) => { scanContext ??= input.context; return base.captureHostReadablePathIdentity(input) } })
    let completed = false
    const otherWork = new Promise<boolean>((resolve) => setTimeout(() => resolve(completed), 0))
    const scan = Promise.resolve(handler('workspace:list-files')(eventFor(), { folderPath: scanRoot })).then((res) => { completed = true; return res as Array<{ path: string }> })
    expect(await otherWork).toBe(false)
    expect(new Set((await scan).map((node) => node.path)).size).toBe(180)
    expect(scanContext && isCurrentMainWorkspaceToolExecutionContext(scanContext)).toBe(false)
  })

  it('rejects revocation, mid-read mutation, root replacement, and mid-tree directory replacement', async () => {
    const root1 = createRoot('workspace-tree-revoked')
    fs.writeFileSync(path.join(root1, 'inside.txt'), 'inside')
    workspaces = [workspaceEntry('workspace-a', root1)]
    const open = fs.promises.opendir.bind(fs.promises)
    let opened: fs.Dir | undefined
    const spy1 = vi.spyOn(fs.promises, 'opendir').mockImplementationOnce(async (...args) => { opened = await open(...args); workspaces = []; return opened })
    register()
    await expect(handler('workspace:list-files')(eventFor(), { folderPath: root1 })).rejects.toThrow('workspace_authority_registration_changed')
    await expect(opened!.read()).rejects.toMatchObject({ code: 'ERR_DIR_CLOSED' })
    spy1.mockRestore()

    const root2 = createRoot('workspace-tree-changed')
    fs.writeFileSync(path.join(root2, 'before.txt'), 'before')
    // Make the snapshot distinct even if both writes share a Windows clock tick.
    fs.utimesSync(root2, 1, 1)
    workspaces = [workspaceEntry('workspace-a', root2)]
    const spy2 = vi.spyOn(fs.promises, 'opendir').mockImplementationOnce(async (...args) => {
      const directory = await open(...args)
      fs.writeFileSync(path.join(root2, 'changed-during-read.txt'), 'changed')
      return directory
    })
    register()
    await expect(handler('workspace:list-files')(eventFor(), { folderPath: root2 })).rejects.toThrow('host_readable_directory_changed_during_snapshot')
    spy2.mockRestore()

    const root3 = createRoot('workspace-tree-root-swap')
    fs.mkdirSync(path.join(root3, 'nested'))
    fs.writeFileSync(path.join(root3, 'nested', 'inside.txt'), 'inside')
    workspaces = [workspaceEntry('workspace-a', root3)]
    const base = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => workspaces })
    let rootCaptureCount = 0
    register({
      ...base,
      captureHostReadablePathIdentity: (input) => {
        const identity = base.captureHostReadablePathIdentity(input)
        return input.target.scopeRelativePath === '.' && ++rootCaptureCount >= 2 ? { ...identity, fileId: `${identity.fileId}:replaced` } : identity
      },
    })
    await expect(Promise.resolve(handler('workspace:list-files')(eventFor(), { folderPath: root3 }))).rejects.toThrow('workspace_tree_directory_identity_changed')

    register({
      ...base,
      readHostReadableDirectorySnapshotAsync: async (input) => {
        if (input.target.scopeRelativePath.replace(/\\/gu, '/') === 'nested') throw new Error('host_readable_directory_identity_changed')
        return base.readHostReadableDirectorySnapshotAsync(input)
      },
    })
    await expect(Promise.resolve(handler('workspace:list-files')(eventFor(), { folderPath: root3 }))).rejects.toThrow('host_readable_directory_identity_changed')
  })

  it('pages directories with owner-scoped cursors, isolates unreadable entries, releases on cancel/teardown, and handles batch/large directories', async () => {
    const root = createRoot('workspace-dir-page')
    for (let i = 0; i < 800; i += 1) fs.writeFileSync(path.join(root, `file-${i}.txt`), String(i))
    workspaces = [workspaceEntry('workspace-a', root)]
    register()
    const read = (cursor?: string | null) => Promise.resolve(handler('workspace:list-directory-page')(eventFor(), { folderPath: root, relativePath: '', cursor })) as Promise<import('@shared/workspace/workspaceFiles').WorkspaceDirectoryPage>
    const originalOpen = fs.promises.opendir.bind(fs.promises)
    let directoryReads = 0
    const opened = vi.spyOn(fs.promises, 'opendir').mockImplementation(async (...args) => {
      const directory = await originalOpen(...args)
      const readEntry = directory.read.bind(directory)
      directory.read = (async () => { directoryReads++; return readEntry() }) as typeof directory.read
      return directory
    })
    const first = await read()
    expect(first.nextCursor).toBeTruthy()
    const names = new Set(first.nodes.map(node => node.path))
    let cursor = first.nextCursor
    while (cursor !== null) {
      const page = await read(cursor)
      for (const node of page.nodes) names.add(node.path)
      cursor = page.nextCursor
    }
    expect(names.size).toBe(800)
    expect(directoryReads).toBe(801)
    opened.mockRestore()
    fs.writeFileSync(path.join(root, 'created-after-first-page.txt'), 'changed')
    await expect(read(first.nextCursor)).rejects.toThrow('目录在扫描中发生变化')
    await expect(Promise.resolve(handler('workspace:list-directory-page')(eventFor(), { folderPath: root, relativePath: '../' }))).rejects.toThrow()

    // Owner-scoped cursor & cancellation/teardown
    vi.useRealTimers()
    const small = createRoot('workspace-cursor-owner')
    for (const file of ['a', 'b', 'c']) fs.writeFileSync(path.join(small, file), '')
    workspaces = [workspaceEntry('workspace-a', small)]
    const base = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => workspaces })
    const readPages = vi.fn((input: Parameters<typeof base.readHostReadableDirectorySnapshotAsync>[0]) => base.readHostReadableDirectorySnapshotAsync({ ...input, maxEntries: 1 }))
    register({ ...base, readHostReadableDirectorySnapshotAsync: readPages })
    const readOwned = (sessionId: string, cur?: string, folderPath = small) => Promise.resolve(handler('workspace:list-directory-page')(eventFor(), { folderPath, cursor: cur, context: { sessionId } })) as Promise<import('@shared/workspace/workspaceFiles').WorkspaceDirectoryPage>
    const p1 = await readOwned('session-a')
    await expect(readOwned('session-b', p1.nextCursor!)).rejects.toThrow('workspace_directory_cursor_owner_changed')
    const p2 = await readOwned('session-a', p1.nextCursor!, process.platform === 'win32' ? small.toUpperCase() : small)
    expect(p2.nodes[0]?.name).not.toBe(p1.nodes[0]?.name)

    const sender = Object.assign(new EventEmitter(), { id: 71 })
    const dirs: fs.Dir[] = []
    const dirSpy = vi.spyOn(fs.promises, 'opendir').mockImplementation(async (...args) => { const d = await originalOpen(...args); dirs.push(d); return d })
    for (const action of ['cancel', 'did-navigate', 'destroyed']) {
      const pg = await handler('workspace:list-directory-page')({ sender }, { folderPath: small }) as { nextCursor: string }
      if (action === 'cancel') await handler('workspace:close-directory-page')({ sender }, pg.nextCursor)
      else { sender.emit(action); await new Promise(resolve => setImmediate(resolve)) }
      await expect(dirs.at(-1)!.read()).rejects.toMatchObject({ code: 'ERR_DIR_CLOSED' })
    }
    dirSpy.mockRestore()

    // Unreadable entry isolation & >20,000-entry directory listing
    register({
      ...base,
      readHostReadableDirectorySnapshotAsync: async (input) => ({ ...await base.readHostReadableDirectorySnapshotAsync(input), unreadableEntryNames: ['denied.txt'] }),
    })
    await expect(handler('workspace:list-directory-page')(eventFor(), { folderPath: small })).resolves.toMatchObject({ unreadablePaths: ['denied.txt'], nextCursor: null })

    register({
      ...base,
      async readHostReadableDirectorySnapshotAsync(input) {
        const { entries: [entry] } = await base.readHostReadableDirectorySnapshotAsync({ ...input, maxEntries: 1 })
        const count = 20_001
        const entries = Array.from({ length: Math.min(input.maxEntries ?? count, count) }, (_, i) => ({
          ...entry, name: `entry-${i}.txt`, target: { ...entry.target, absolutePath: path.join(small, `entry-${i}.txt`) },
        }))
        return { entries, truncated: entries.length < count }
      },
    })
    const large = await handler('workspace:list-directory')(eventFor(), { folderPath: small }) as unknown[]
    expect(large).toHaveLength(20_001)
    expect(large).toContainEqual({ name: 'entry-20000.txt', path: 'entry-20000.txt', isFolder: false })

    // Batch directory refresh & escape guard
    const batchRoot = createRoot('workspace-tree-batch')
    const relPaths = Array.from({ length: 120 }, (_, i) => `folder-${i}`)
    for (const rp of relPaths) { fs.mkdirSync(path.join(batchRoot, rp)); fs.writeFileSync(path.join(batchRoot, rp, 'inside.txt'), rp) }
    workspaces = [workspaceEntry('workspace-a', batchRoot)]
    register()
    const batch = await Promise.resolve(handler('workspace:list-directories')(eventFor(), { folderPath: batchRoot, relativePaths: relPaths })) as Array<{ relativePath: string; nodes: Array<{ path: string }> }>
    expect(batch).toHaveLength(120)
    expect(batch[0]).toEqual({ relativePath: 'folder-0', nodes: [{ name: 'inside.txt', path: 'folder-0/inside.txt', isFolder: false }] })
    await expect(Promise.resolve(handler('workspace:list-directories')(eventFor(), { folderPath: batchRoot, relativePaths: ['../outside'] }))).rejects.toThrow()
    await expect(Promise.resolve(handler('workspace:list-directories')(eventFor(), { folderPath: batchRoot, relativePaths: [123] }))).rejects.toThrow('workspace_directory_paths_invalid')
  }, 30_000)

  it('isolates, coalesces, and releases workspace watches on root drift, workspace removal, window close, and independent consumer unwatch', async () => {
    const rootA = createRoot('workspace-watch-a')
    const rootB = createRoot('workspace-watch-b')
    fs.writeFileSync(path.join(rootA, 'a.txt'), 'a')
    fs.writeFileSync(path.join(rootB, 'b.txt'), 'b')
    workspaces = [workspaceEntry('workspace-a', rootA), workspaceEntry('workspace-b', rootB)]
    const base = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => workspaces })
    const contexts = new Map<string, Parameters<WorkspaceFilesystemAuthorityPort['captureHostReadablePathIdentity']>[0]['context']>()
    register({ ...base, captureHostReadablePathIdentity: (input) => { contexts.set(input.context.workspaceId ?? '', input.context); return base.captureHostReadablePathIdentity(input) } })
    await Promise.resolve(handler('workspace:watch-files')(eventFor(), { folderPath: rootA }))
    await Promise.resolve(handler('workspace:watch-files')(eventFor(), { folderPath: rootB }))
    watchersByRoot.get(path.resolve(rootA))?.callback('change', 'a.txt')
    watchersByRoot.get(path.resolve(rootB))?.callback('change', 'b.txt')
    await Promise.resolve(handler('workspace:remove')(eventFor(), { workspaceId: 'workspace-a' }))
    await vi.advanceTimersByTimeAsync(250)
    expect(fakeWindow.webContents.send).toHaveBeenCalledOnce()
    const batch = fakeWindow.webContents.send.mock.calls[0]?.[1] as { workspacePath: string; events: Array<Record<string, unknown>> }
    expect(batch.workspacePath).toBe(fs.realpathSync.native(rootB))
    expect(batch.events[0]).not.toHaveProperty('absolutePath')
    expect(isCurrentMainWorkspaceToolExecutionContext(contexts.get('workspace-a'))).toBe(false)
    expect(isCurrentMainWorkspaceToolExecutionContext(contexts.get('workspace-b'))).toBe(true)
    await Promise.resolve(handler('workspace:unwatch-files')(eventFor(), { folderPath: rootB }))
    expect(isCurrentMainWorkspaceToolExecutionContext(contexts.get('workspace-b'))).toBe(false)

    // Root identity replacement stops watch
    fakeWindow.webContents.send.mockClear()
    const driftRoot = createRoot('workspace-watch-drift')
    fs.writeFileSync(path.join(driftRoot, 'inside.txt'), 'inside')
    workspaces = [workspaceEntry('workspace-a', driftRoot)]
    let rootCaptures = 0
    register({
      ...base,
      captureHostReadablePathIdentity: (input) => {
        const identity = base.captureHostReadablePathIdentity(input)
        return input.target.scopeRelativePath === '.' && ++rootCaptures >= 2 ? { ...identity, fileId: `${identity.fileId}:replaced` } : identity
      },
    })
    await Promise.resolve(handler('workspace:watch-files')(eventFor(), { folderPath: driftRoot }))
    const driftWatcher = watchersByRoot.get(path.resolve(driftRoot))!
    driftWatcher.callback('change', 'inside.txt')
    await vi.advanceTimersByTimeAsync(250)
    expect(driftWatcher.close).toHaveBeenCalledOnce()
    expect(fakeWindow.webContents.send).not.toHaveBeenCalled()

    // 400-path storm coalescing & independent consumer leases
    const stormRoot = createRoot('workspace-watch-storm')
    const filenames = Array.from({ length: 400 }, (_, i) => `changed-${i}.txt`)
    for (const f of filenames) fs.writeFileSync(path.join(stormRoot, f), f)
    workspaces = [workspaceEntry('workspace-a', stormRoot)]
    register()
    await Promise.resolve(handler('workspace:watch-files')(eventFor(), { folderPath: stormRoot }))
    const stormWatcher = watchersByRoot.get(path.resolve(stormRoot))!
    for (const f of filenames) stormWatcher.callback('change', f)
    await vi.advanceTimersByTimeAsync(250)
    expect(fakeWindow.webContents.send).toHaveBeenCalledOnce()
    expect(fakeWindow.webContents.send.mock.calls[0]?.[1]).toMatchObject({
      workspacePath: fs.realpathSync.native(stormRoot),
      events: [{ path: null, parentPath: '', eventType: 'unknown', kind: 'unknown' }],
    })
    await Promise.resolve(handler('workspace:unwatch-files')(eventFor(), { folderPath: stormRoot }))

    fakeWindow.webContents.send.mockClear()
    const ctxA = { workspaceId: 'workspace-a', workspaceRoot: stormRoot, sessionId: 'session-a', actor: 'user' }
    const ctxB = { workspaceId: 'workspace-a', workspaceRoot: stormRoot, sessionId: 'session-b', actor: 'user' }
    await Promise.resolve(handler('workspace:watch-files')(eventFor(), { folderPath: stormRoot, context: ctxA, watchId: 'files-a' }))
    const w1 = watchersByRoot.get(path.resolve(stormRoot))!
    await Promise.resolve(handler('workspace:watch-files')(eventFor(), { folderPath: stormRoot, context: ctxB, watchId: 'diff-b' }))
    const w2 = watchersByRoot.get(path.resolve(stormRoot))!
    await Promise.resolve(handler('workspace:unwatch-files')(eventFor(), { folderPath: stormRoot, context: ctxA, watchId: 'files-a' }))
    expect(w1.close).toHaveBeenCalledOnce()
    expect(w2.close).not.toHaveBeenCalled()
    w1.callback('change', 'changed-0.txt')
    w2.callback('change', 'changed-0.txt')
    await vi.advanceTimersByTimeAsync(250)
    expect(fakeWindow.webContents.send).toHaveBeenCalledExactlyOnceWith('workspace:file-changed', expect.objectContaining({ watchId: 'diff-b' }))

    // Destroyed window close does not touch webContents getter
    const contents = fakeWindow.webContents
    fakeWindow.isDestroyed.mockReturnValue(true)
    Object.defineProperty(fakeWindow, 'webContents', { get: () => { throw new TypeError('Object has been destroyed') } })
    expect(() => fakeWindow.emit('closed')).not.toThrow()
    expect(w2.close).toHaveBeenCalledOnce()
    expect(contents.listenerCount('destroyed')).toBe(0)
  })
})

describe('workspace media source snapshots', () => {
  const createdRoots: string[] = []

  function createWorkspace(accessMode: 'read-only' | 'workspace-write' = 'read-only') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-media-source-authority-'))
    createdRoots.push(root)
    const workspace = Object.freeze({ id: `workspace-${path.basename(root)}`, name: 'Media source authority test', path: fs.realpathSync.native(root), branch: 'main' })
    const dependencies = { loadWorkspaces: () => [workspace] }
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode, actor: 'system', persistence: 'workspace' })
    return { root: workspace.path, context, port: createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies) }
  }

  function createMediaOperationsHost(input: { root: string; sourcePath: string; snapshotPath: string; dispose: () => void; rejectSnapshot?: Error }): WorkspaceMediaOperationsHost {
    const normalize = (value: string) => path.resolve(value).toLocaleLowerCase()
    return {
      codec: {
        readFileSample: (absolutePath) => { expect(absolutePath).toBe(input.snapshotPath); return Buffer.from('video-snapshot') },
        detectMimeType: () => 'video/mp4',
        inferFileKind: () => 'video',
      },
      paths: {
        resolveWorkspacePath: () => input.sourcePath,
        normalizeAbsolutePathForCompare: normalize,
        isPathEqualOrDescendant: (parentPath, candidatePath) =>
          normalize(candidatePath) === normalize(parentPath) || normalize(candidatePath).startsWith(`${normalize(parentPath)}${path.sep}`),
      },
      resources: {
        upsertWorkspaceSourceResource: (_folderPath, _relativePath, absolutePath) => { expect(absolutePath).toBe(input.sourcePath); return 'resource-1' },
        getResourceIndexStore: () => ({ getLatestDerivedArtifact: () => null, upsertDerivedArtifact: vi.fn(), upsertExtractionJob: vi.fn() }),
      },
      authority: {
        ensureWorkspaceSidecarDirectorySync: vi.fn(),
        resolveWorkspaceSidecarMutationPath: vi.fn(),
        revalidateWorkspaceSidecarMutationPath: vi.fn(),
        resolveHostWorkspaceWriteContext: vi.fn(),
        resolvePathWithinToolExecutionContext: vi.fn(),
        revalidateResolvedToolExecutionMutationPath: vi.fn(),
        captureHostReadableFileIdentity: vi.fn(),
        createHostReadableFileSnapshot: async () => {
          if (input.rejectSnapshot) throw input.rejectSnapshot
          return { absolutePath: input.snapshotPath, byteLength: fs.statSync(input.snapshotPath).size, dispose: input.dispose }
        },
      },
    } as WorkspaceMediaOperationsHost
  }

  const fakeAuthorizedSource = (root: string, relativePath: string, absolutePath: string, byteLength: number | string) => ({
    context: {} as never,
    target: { relativePath, absolutePath, insideWorkspace: true, scopeRoot: root, scopeRelativePath: relativePath, displayPath: relativePath },
    expectedIdentity: { deviceId: '1', fileId: relativePath, birthtimeNs: '1', modifiedAtNs: '1', byteLength: String(byteLength), linkCount: '1', kind: 'file' as const },
  })

  afterEach(() => {
    vi.restoreAllMocks()
    for (const root of createdRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  it('cancels compatible checks during pending probe and reports published success when index or cleanup fails', async () => {
    const h = createWorkspace('workspace-write')
    const sourcePath = path.join(h.root, 'clip.mp4')
    fs.writeFileSync(sourcePath, 'authorized media source')
    const host = createMediaOperationsHost({ root: h.root, sourcePath, snapshotPath: '', dispose: () => {} })
    host.codec.readFileSample = () => Buffer.from('video')
    host.authority = { ...host.authority, ...h.port }
    const controller = new AbortController()
    const probe = vi.spyOn(MediaToolingService.prototype, 'probeMediaFile').mockImplementation(async (_src, _kind, signal) => {
      expect(signal).toBe(controller.signal)
      controller.abort(new Error('owner closed during probe'))
      return { source: 'runtime', ffprobeAvailable: true, ffmpegAvailable: true }
    })
    const convert = vi.spyOn(MediaToolingService.prototype, 'transcodeCompatibleCopy')
    const ops = new WorkspaceMediaOperations(host)
    try {
      const source = ops.authorizeSource(h.context, h.port.resolvePathWithinToolExecutionContext(h.context, 'clip.mp4', 'read'), controller.signal)
      await expect(ops.ensureMediaCompatible(h.root, 'clip.mp4', { source, outputContext: h.context })).rejects.toThrow('owner closed during probe')
      expect(probe).toHaveBeenCalledOnce()
      expect(convert).not.toHaveBeenCalled()
    } finally { h.port.releaseContext(h.context) }
    vi.restoreAllMocks()

    for (const failure of ['index', 'cleanup'] as const) {
      const ws = createWorkspace('workspace-write')
      const sp = path.join(ws.root, 'clip.mp4')
      fs.writeFileSync(sp, 'authorized media source')
      const h2 = createMediaOperationsHost({ root: ws.root, sourcePath: sp, snapshotPath: '', dispose: () => {} })
      h2.codec.readFileSample = () => Buffer.from('video')
      h2.authority = { ...h2.authority, ...ws.port }
      if (failure === 'index') {
        const indexErr = new Error('resource index unavailable')
        h2.resources.upsertWorkspaceSourceResource = () => { throw indexErr }
        h2.resources.getResourceIndexStore = () => ({ getLatestDerivedArtifact: () => null, upsertDerivedArtifact: () => { throw indexErr }, upsertExtractionJob: vi.fn() })
      }
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const remove = fs.rmSync.bind(fs)
      const tempDirs = new Set<string>()
      vi.spyOn(MediaToolingService.prototype, 'transcodeCompatibleCopy').mockImplementation(async (_snap, _kind, output) => {
        for (const tf of [_snap, output!]) tempDirs.add(path.resolve(path.dirname(tf)))
        fs.writeFileSync(output!, 'compatible media fixture')
        return { ok: true, outputAbsolutePath: output }
      })
      const cleanupSpy = failure === 'cleanup' ? vi.spyOn(fs, 'rmSync').mockImplementation((target, opts) => {
        if (typeof target === 'string' && tempDirs.has(path.resolve(target))) throw Object.assign(new Error('busy'), { code: 'EPERM' })
        remove(target, opts)
      }) : undefined
      if (cleanupSpy) syncBuiltinESMExports()
      const ops2 = new WorkspaceMediaOperations(h2)
      try {
        const src = ops2.authorizeSource(ws.context, ws.port.resolvePathWithinToolExecutionContext(ws.context, 'clip.mp4', 'read'))
        const result = await ops2.transcodeMediaCompatibleCopy(ws.root, 'clip.mp4', { source: src, outputContext: ws.context })
        expect(result).toMatchObject({ ok: true, outputRelativePath: 'clip.workbench-compatible.mp4' })
        expect(fs.readFileSync(result.outputAbsolutePath!, 'utf8')).toBe('compatible media fixture')
        expect(warnings).toHaveBeenCalledTimes(2)
      } finally {
        ws.port.releaseContext(ws.context)
        if (cleanupSpy) { cleanupSpy.mockRestore(); syncBuiltinESMExports() }
        for (const d of tempDirs) remove(d, { recursive: true, force: true })
        vi.restoreAllMocks()
      }
    }
  })

  it('pins descriptor snapshots, ignores statfs telemetry errors, cleans up write errors, and rejects cancellation, rebinding, junctions, and byte overflows', async () => {
    for (const condition of ['EIO', 'EACCES', 'estimated-full'] as const) {
      const { root, context, port } = createWorkspace()
      const body = 'authorized readable media'
      fs.writeFileSync(path.join(root, 'clip.mp4'), body)
      const source = port.resolvePathWithinToolExecutionContext(context, 'clip.mp4', 'read')
      const id = port.captureHostReadableFileIdentity({ context, target: source })
      const telemetry = vi.spyOn(fs.promises, 'statfs')
      if (condition === 'estimated-full') telemetry.mockResolvedValue({ bavail: 0n, bsize: 4096n } as never)
      else telemetry.mockRejectedValue(Object.assign(new Error('unavailable'), { code: condition }))
      try {
        const snap = await port.createHostReadableFileSnapshot({ context, source, expectedSourceIdentity: id, fileExtension: '.mp4', maxBytes: Buffer.byteLength(body) })
        const snapDir = path.dirname(snap.absolutePath)
        expect(fs.readFileSync(snap.absolutePath, 'utf8')).toBe(body)
        snap.dispose()
        expect(fs.existsSync(snapDir)).toBe(false)
      } finally { releaseMainWorkspaceToolExecutionContext(context); telemetry.mockRestore() }
    }

    for (const code of ['ENOSPC', 'EACCES'] as const) {
      const { root, context, port } = createWorkspace()
      fs.writeFileSync(path.join(root, 'clip.mp4'), 'source intact')
      const source = port.resolvePathWithinToolExecutionContext(context, 'clip.mp4', 'read')
      const id = port.captureHostReadableFileIdentity({ context, target: source })
      const open = fs.openSync
      let snapDir = ''
      const spy = vi.spyOn(fs, 'openSync').mockImplementation((filename, ...args) => {
        if (typeof filename === 'string' && path.basename(filename) === 'source.mp4') { snapDir = path.dirname(filename); throw Object.assign(new Error('fail'), { code }) }
        return open(filename, ...args)
      })
      try {
        await expect(port.createHostReadableFileSnapshot({ context, source, expectedSourceIdentity: id, fileExtension: '.mp4', maxBytes: 32 })).rejects.toMatchObject({ code })
        expect(fs.existsSync(snapDir)).toBe(false)
      } finally { releaseMainWorkspaceToolExecutionContext(context); spy.mockRestore() }
    }

    const { root, context, port } = createWorkspace()
    const clipPath = path.join(root, 'clip.mp4')
    fs.writeFileSync(clipPath, Buffer.alloc(32, 1))
    const source = port.resolvePathWithinToolExecutionContext(context, 'clip.mp4', 'read')
    const expectedSourceIdentity = port.captureHostReadableFileIdentity({ context, target: source })
    const aborted = new AbortController()
    aborted.abort(new Error('Stopped by user'))
    const mkdtempSpy = vi.spyOn(fs, 'mkdtempSync')
    try {
      await expect(port.createHostReadableFileSnapshot({ context, source, expectedSourceIdentity, fileExtension: '.mp4', maxBytes: 32, signal: aborted.signal })).rejects.toThrow('Stopped by user')
      expect(mkdtempSpy).not.toHaveBeenCalled()
      await expect(port.createHostReadableFileSnapshot({ context, source, expectedSourceIdentity, fileExtension: '.mp4', maxBytes: 16 })).rejects.toThrow('host_readable_snapshot_bytes_exceeded')
      fs.renameSync(clipPath, path.join(root, 'clip.prev.mp4'))
      fs.writeFileSync(clipPath, 'replacement')
      await expect(port.createHostReadableFileSnapshot({ context, source, expectedSourceIdentity, fileExtension: '.mp4', maxBytes: 1024 })).rejects.toThrow(/no longer matches the expected mutation identity/)
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-media-outside-'))
      createdRoots.push(outside)
      fs.writeFileSync(path.join(outside, 'secret.mp4'), 'outside')
      fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
      expect(() => port.resolvePathWithinToolExecutionContext(context, path.join('linked', 'secret.mp4'), 'read')).toThrow(/workspace_path_reparse_escape/)
    } finally { releaseMainWorkspaceToolExecutionContext(context) }
  })

  it('passes only Main-owned snapshot paths to helpers, aborts on snapshot rejection, and revalidates every batch item', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-media-helper-'))
    createdRoots.push(root)
    const sourcePath = path.join(root, 'clip.mp4')
    const snapshotPath = path.join(root, 'snapshot.mp4')
    fs.writeFileSync(sourcePath, 'workspace-media')
    fs.writeFileSync(snapshotPath, 'snapshot-media')
    const dispose = vi.fn()
    const helper = vi.spyOn(MediaToolingService.prototype, 'probeMediaFile').mockResolvedValue({ source: 'runtime', ffprobeAvailable: false, ffmpegAvailable: false })
    const host = createMediaOperationsHost({ root, sourcePath, snapshotPath, dispose })
    const snapshotPort = vi.spyOn(host.authority, 'createHostReadableFileSnapshot')
    const ops = new WorkspaceMediaOperations(host)
    const sourceBytes = 8 * 1024 ** 3 + 1
    const src = fakeAuthorizedSource(root, 'clip.mp4', sourcePath, sourceBytes)

    await expect(ops.probeMediaFile(root, 'clip.mp4', src)).resolves.toMatchObject({ source: 'runtime' })
    expect(helper).toHaveBeenCalledWith(snapshotPath, 'video', undefined)
    expect(snapshotPort).toHaveBeenCalledWith(expect.objectContaining({ maxBytes: sourceBytes }))
    expect(dispose).toHaveBeenCalledOnce()

    helper.mockClear()
    const rejectOps = new WorkspaceMediaOperations(createMediaOperationsHost({ root, sourcePath, snapshotPath, dispose: vi.fn(), rejectSnapshot: new Error('host_readable_file_changed') }))
    await expect(rejectOps.probeMediaFile(root, 'clip.mp4', src)).rejects.toThrow('host_readable_file_changed')
    expect(helper).not.toHaveBeenCalled()

    const firstSrc = path.join(root, 'first.mp4')
    const secondSrc = path.join(root, 'second.mp4')
    fs.writeFileSync(firstSrc, 'first')
    fs.writeFileSync(secondSrc, 'second')
    const batchHost = createMediaOperationsHost({ root, sourcePath: firstSrc, snapshotPath, dispose: vi.fn() })
    const createSnap = vi.fn(async (input: { source: { scopeRelativePath: string } }) => {
      if (input.source.scopeRelativePath === 'second.mp4') throw new Error('host_readable_file_changed')
      return { absolutePath: snapshotPath, byteLength: fs.statSync(snapshotPath).size, dispose: vi.fn() }
    })
    batchHost.authority.createHostReadableFileSnapshot = createSnap as never
    const batchRes = await new WorkspaceMediaOperations(batchHost).batchProcessResources(
      root,
      [{ relativePath: 'first.mp4', source: fakeAuthorizedSource(root, 'first.mp4', firstSrc, 5) }, { relativePath: 'second.mp4', source: fakeAuthorizedSource(root, 'second.mp4', secondSrc, 6) }],
      'ensure-media-compatible',
      {},
    )
    expect(createSnap).toHaveBeenCalledTimes(2)
    expect(helper).toHaveBeenCalledOnce()
    expect(batchRes.items).toEqual([
      expect.objectContaining({ sourcePath: 'first.mp4', ok: true }),
      expect.objectContaining({ sourcePath: 'second.mp4', ok: false, message: 'host_readable_file_changed' }),
    ])
  })
})
