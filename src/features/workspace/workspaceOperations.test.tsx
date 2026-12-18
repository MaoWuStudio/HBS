// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { WorkspaceDirectoryPage, WorkspaceFileChangeBatch, WorkspaceFileNode, WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import { initialState, useWorkbenchStore, type Workspace } from '@/store'
import {
  findOutlineItemByHeading,
  normalizeHeadingLookup,
  safeDecodeHeadingFragment,
  slugifyHeadingLookup,
} from '../documents/documentOutlineNavigation'
import { openDocumentReferenceSource } from '../documents/documentReferenceNavigation'
import {
  buildOfficialLongDocumentExecutionMetadata,
  createOfficialLongDocumentExecutionDraft,
} from '../documents/officialLongDocumentWorkflow'
import { QuickOpenFileIndex, scanQuickOpenFiles } from './quickOpenFileSearch'
import { refreshWorktreeRegistry } from './useWorktreeRegistryBridge'
import { resolveWorkspaceListCurrentWorkspace } from './workspaceBootstrap'
import { resolveRegisteredWorkspaceDisplayLabel, resolveSessionProjectContext, setWorkspaceDisplayName } from './workspaceDisplayNames'
import { acquireWorkspaceFileWatch } from './workspaceFileWatch'
import { resolveRegisteredWorkspaceSystemPathRequest } from './workspaceSystemPathRequest'
import {
  applyWorkspaceDirectoryListings,
  MAX_INCREMENTAL_WORKSPACE_WATCH_DIRECTORIES,
  planWorkspaceDirectoryRefresh,
  readWorkspaceDirectoryListings,
} from './workspaceTreeRefresh'

describe('QuickOpen complete workspace traversal and index', () => {
  it('continues filtered empty pages and descends beyond the legacy tree depth', async () => {
    const paths: string[] = []
    const readPage = vi.fn(async (path: string, cursor: string | null): Promise<WorkspaceDirectoryPage> => {
      if (path === '' && cursor === null) return { nodes: [], nextCursor: 'next' }
      const depth = path ? path.split('/').length : 0
      return depth < 18
        ? { nodes: [{ name: 'nested', path: path ? `${path}/nested` : 'nested', isFolder: true }], nextCursor: null }
        : { nodes: [{ name: 'target.ts', path: `${path}/target.ts`, isFolder: false }], nextCursor: null }
    })
    await scanQuickOpenFiles({ readPage, signal: new AbortController().signal, onFiles: (nodes) => paths.push(...nodes.map((node) => node.path)) })
    expect(paths).toEqual([`${Array(18).fill('nested').join('/')}/target.ts`])
    expect(readPage).toHaveBeenCalledWith('', 'next')
  })

  it('stops traversal and discards a pending page after cancellation', async () => {
    const controller = new AbortController()
    const onFiles = vi.fn()
    const closePage = vi.fn(async () => {})
    const readPage = vi.fn(async (): Promise<WorkspaceDirectoryPage> => {
      controller.abort()
      return { nodes: [{ name: 'stale.ts', path: 'stale.ts', isFolder: false }], nextCursor: 'later' }
    })
    await scanQuickOpenFiles({ readPage, closePage, signal: controller.signal, onFiles })
    expect(closePage).toHaveBeenCalledExactlyOnceWith('later')
    expect(readPage).toHaveBeenCalledOnce()
    expect(onFiles).not.toHaveBeenCalled()
  })

  it('retains the Host failure instead of reporting a completed empty search', async () => {
    await expect(scanQuickOpenFiles({ readPage: async () => { throw new Error('workspace authority expired') }, signal: new AbortController().signal, onFiles: vi.fn() })).rejects.toThrow('workspace authority expired')
  })

  it('closes a suspended Host cursor immediately when a continuation is pending', async () => {
    const controller = new AbortController()
    let continueRead!: () => void
    let secondPage!: () => void
    const entered = new Promise<void>(resolve => { secondPage = resolve })
    const closed = new Promise<void>(resolve => { continueRead = resolve })
    const closePage = vi.fn(async () => { continueRead() })
    const scan = scanQuickOpenFiles({ signal: controller.signal, onFiles: vi.fn(), closePage, async readPage(_path, cursor) {
      if (!cursor) return { nodes: [], nextCursor: 'second' }
      secondPage()
      await closed
      throw new Error('cursor closed')
    } })
    await entered
    controller.abort()
    expect(closePage).toHaveBeenCalledWith('second')
    await expect(scan).resolves.toEqual([])
  })

  it('reports unreadable entries and directories while continuing to healthy siblings', async () => {
    const found: string[] = []
    const readPage = vi.fn(async (relativePath: string, _cursor: string | null): Promise<WorkspaceDirectoryPage> => {
      if (relativePath === 'denied') throw Object.assign(new Error('access denied'), { code: 'EACCES' })
      if (relativePath === 'healthy') return { nodes: [{ name: 'later.md', path: 'healthy/later.md', isFolder: false }], nextCursor: null }
      return {
        nodes: [{ name: 'denied', path: 'denied', isFolder: true }, { name: 'healthy', path: 'healthy', isFolder: true }],
        unreadablePaths: ['denied-entry.md'],
        nextCursor: null,
      }
    })
    await expect(scanQuickOpenFiles({ readPage, signal: new AbortController().signal, onFiles: nodes => found.push(...nodes.map(node => node.path)) }))
      .resolves.toEqual(['denied-entry.md', 'denied'])
    expect(readPage.mock.calls).toEqual([['', null], ['denied', null], ['healthy', null]])
    expect(found).toEqual(['healthy/later.md'])
  })

  it('continues an overview query into the full file tab, with exact totals and original discovery order', () => {
    const index = new QuickOpenFileIndex()
    const files = Array.from({ length: 530 }, (_, i) => ({ path: `ROOT/${i}.md`, name: `${i}.md`, isFolder: false }))
    const first = index.append(files.slice(0, 250))
    expect(index.window('root/', first, 5, false)).toEqual({ files: files.slice(0, 5), total: undefined })
    const count = index.append(files.slice(250))
    expect(index.window('root/', count, 400, true)).toEqual({ files: files.slice(0, 400), total: files.length })
    expect(index.window('499.md root', count, 200, true)).toEqual({ files: [files[499]], total: 1 })
    expect(index.window('root\\499.md', count, 200, true)).toEqual({ files: [files[499]], total: 1 })
    expect(index.window('root/', first, 200, true)).toEqual({ files: files.slice(0, 200), total: first })
    expect(index.window('', count, 200, true)).toEqual({ files: files.slice(0, 200), total: count })
  })
})

describe('Main worktree registry projection', () => {
  const base: Workspace = { id: 'base', name: 'Repository', path: 'F:/repo', branch: 'main' }
  const tree: Workspace = { id: 'tree', name: 'Task', path: 'F:/trees/task', branch: 'feature/task', kind: 'worktree', basePath: base.path, baseWorkspaceId: base.id, sessionId: 'session-a' }
  const read = vi.fn()

  beforeEach(() => {
    read.mockReset()
    Object.defineProperty(window, 'workbench', { configurable: true, value: { loadWorkspaces: read } })
    useWorkbenchStore.setState({ ...initialState, workspaces: [base, tree], currentWorkspace: tree, sessionWorktrees: { 'session-a': tree } })
  })

  afterEach(() => {
    useWorkbenchStore.setState(initialState)
    Reflect.deleteProperty(window, 'workbench')
  })

  it('clears a removed session tree, returns the selected workspace to its base, and rebuilds restored session ownership', async () => {
    read.mockResolvedValue([base]); await refreshWorktreeRegistry()
    expect(useWorkbenchStore.getState().sessionWorktrees).toEqual({}); expect(useWorkbenchStore.getState().currentWorkspace).toEqual(base)
    read.mockResolvedValue([base, tree]); await refreshWorktreeRegistry()
    expect(useWorkbenchStore.getState().sessionWorktrees).toEqual({ 'session-a': tree }); expect(useWorkbenchStore.getState().currentWorkspace).toEqual(base)
  })

  it('does not resurrect a removed tree when an older registry request resolves later', async () => {
    let finish!: (value: Workspace[]) => void
    read.mockImplementationOnce(() => new Promise<Workspace[]>((resolve) => { finish = resolve })).mockResolvedValueOnce([base])
    const old = refreshWorktreeRegistry(); await refreshWorktreeRegistry(); finish([base, tree]); await old
    expect(useWorkbenchStore.getState().workspaces).toEqual([base]); expect(useWorkbenchStore.getState().sessionWorktrees).toEqual({})
  })
})

describe('workspace bootstrap and display names', () => {
  function workspace(id: string, workspacePath: string): Workspace {
    return { id, name: id, path: workspacePath, branch: 'main' }
  }

  const defaultWorkspace = workspace('workspace-default-local', 'C:\\workspace\\default')
  const selectedWorkspace = workspace('workspace-selected', 'D:\\workspace\\selected')

  beforeEach(() => {
    window.localStorage.clear()
  })

  it('restores the Main-persisted active project instead of the first registry entry', () => {
    expect(resolveWorkspaceListCurrentWorkspace({
      workspaces: [defaultWorkspace, selectedWorkspace],
      activeProjectPath: 'd:/workspace/selected/',
      currentWorkspace: defaultWorkspace,
      hasActiveSession: false,
    })).toBe(selectedWorkspace)
  })

  it('refreshes the active session workspace without replacing it with the global startup selection', () => {
    const refreshedDefaultWorkspace: Workspace = {
      ...defaultWorkspace,
      branch: '',
      isGitRepo: false,
      workspaceAvailability: 'offline',
      workspaceUnavailableReason: 'workspace_path_unavailable',
    }
    const result = resolveWorkspaceListCurrentWorkspace({
      workspaces: [refreshedDefaultWorkspace, selectedWorkspace],
      activeProjectPath: selectedWorkspace.path,
      currentWorkspace: defaultWorkspace,
      hasActiveSession: true,
    })
    expect(result).toBe(refreshedDefaultWorkspace)
    expect(result).toMatchObject({ isGitRepo: false, workspaceAvailability: 'offline', workspaceUnavailableReason: 'workspace_path_unavailable' })
  })

  it('groups an inactive session without loading its full metadata', () => {
    const session: SessionInfo = { id: 'session-a', title: 'Session A', createdAt: 1, updatedAt: 1, messageCount: 0, workspacePath: 'D:/workspace/project-a' }
    expect(resolveSessionProjectContext(session, [], {})).toMatchObject({ projectPath: 'D:/workspace/project-a', defaultName: 'project-a' })
  })

  it('preserves the custom display name stored for the canonical workspace and falls back when unprojected', () => {
    const ws: Workspace = { id: 'main-authoritative-id', name: 'Raw directory name', path: 'D:\\projects\\custom-workspace', branch: 'main', isGitRepo: false }
    setWorkspaceDisplayName(ws.path, 'My custom workspace')
    expect(resolveRegisteredWorkspaceDisplayLabel({ id: ws.id, name: ws.name }, [ws])).toBe('My custom workspace')
    expect(resolveRegisteredWorkspaceDisplayLabel({ id: 'not-yet-projected', name: 'Registered workspace' }, [])).toBe('Registered workspace')
  })
})

describe('shared workspace watch consumers', () => {
  function bridgeFixture() {
    const subscribers = new Set<(batch: WorkspaceFileChangeBatch) => void>()
    return {
      watchWorkspaceFiles: vi.fn(async (folderPath: string, _context?: WorkspaceFileOperationContext | null, watchId?: string) => ({ workspacePath: folderPath, recursive: true, watchId })),
      unwatchWorkspaceFiles: vi.fn(async (folderPath: string, _context?: WorkspaceFileOperationContext | null, _watchId?: string) => ({ workspacePath: folderPath, stopped: true })),
      onWorkspaceFileChanged: (callback: (batch: WorkspaceFileChangeBatch) => void) => { subscribers.add(callback); return () => { subscribers.delete(callback) } },
      emit: (batch: WorkspaceFileChangeBatch) => { for (const callback of subscribers) callback(batch) },
    }
  }
  const context: WorkspaceFileOperationContext = { workspaceId: 'workspace-a', workspaceRoot: 'C:/repo', sessionId: 'session-a', actor: 'user', source: 'files-view' }

  it('keeps watching after Files or Documents releases its shared same-context lease', async () => {
    const bridge = bridgeFixture()
    const filesChanged = vi.fn()
    const docsChanged = vi.fn()
    const files = acquireWorkspaceFileWatch({ bridge, folderPath: 'C:/repo', context, onChange: filesChanged })
    const documents = acquireWorkspaceFileWatch({ bridge, folderPath: 'C:/repo', context: { ...context, source: 'documents-view' }, onChange: docsChanged })
    await Promise.all([files.ready, documents.ready])
    expect(bridge.watchWorkspaceFiles).toHaveBeenCalledTimes(1)
    const watchId = bridge.watchWorkspaceFiles.mock.calls[0][2]
    files.release()
    await Promise.resolve()
    expect(bridge.unwatchWorkspaceFiles).not.toHaveBeenCalled()
    bridge.emit({ workspacePath: 'C:/repo', watchId, events: [], createdAt: 'now' })
    expect(filesChanged).not.toHaveBeenCalled()
    expect(docsChanged).toHaveBeenCalledOnce()
    documents.release()
    await Promise.resolve()
    expect(bridge.unwatchWorkspaceFiles).toHaveBeenCalledExactlyOnceWith('C:/repo', context, watchId)
  })

  it('isolates different session bindings even for the same path', async () => {
    const bridge = bridgeFixture()
    const firstChanged = vi.fn()
    const secondChanged = vi.fn()
    const first = acquireWorkspaceFileWatch({ bridge, folderPath: 'C:/repo', context, onChange: firstChanged })
    const second = acquireWorkspaceFileWatch({ bridge, folderPath: 'C:/repo', context: { ...context, sessionId: 'session-b' }, onChange: secondChanged })
    await Promise.all([first.ready, second.ready])
    expect(bridge.watchWorkspaceFiles).toHaveBeenCalledTimes(2)
    const firstId = bridge.watchWorkspaceFiles.mock.calls[0][2]
    const secondId = bridge.watchWorkspaceFiles.mock.calls[1][2]
    expect(firstId).not.toBe(secondId)
    bridge.emit({ workspacePath: 'C:/repo', watchId: secondId, events: [], createdAt: 'now' })
    expect(firstChanged).not.toHaveBeenCalled()
    expect(secondChanged).toHaveBeenCalledOnce()
    first.release(); second.release()
    await Promise.resolve()
    expect(bridge.unwatchWorkspaceFiles).toHaveBeenCalledTimes(2)
  })

  it('releases a pending obsolete watch by id without closing a newly acquired lease', async () => {
    const bridge = bridgeFixture()
    let start!: (value: { workspacePath: string; recursive: boolean; watchId: string | undefined }) => void
    bridge.watchWorkspaceFiles.mockImplementationOnce(() => new Promise((resolve) => { start = resolve }))
    const handler = vi.fn()
    const first = acquireWorkspaceFileWatch({ bridge, folderPath: 'C:/repo', context, onChange: handler })
    await Promise.resolve()
    first.release()
    const next = acquireWorkspaceFileWatch({ bridge, folderPath: 'C:/repo', context, onChange: handler })
    await next.ready
    const firstId = bridge.watchWorkspaceFiles.mock.calls[0][2]
    const nextId = bridge.watchWorkspaceFiles.mock.calls[1][2]
    start({ workspacePath: 'C:/repo', recursive: true, watchId: firstId })
    await first.ready
    await Promise.resolve()
    expect(bridge.unwatchWorkspaceFiles).toHaveBeenCalledExactlyOnceWith('C:/repo', context, firstId)
    bridge.emit({ workspacePath: 'C:/repo', watchId: nextId, events: [], createdAt: 'now' })
    expect(handler).toHaveBeenCalledOnce()
    next.release()
  })
})

describe('workspace system path requests and tree watch refresh', () => {
  function loadedFolder(path: string, children: WorkspaceFileNode[] = []): WorkspaceFileNode {
    return { name: path.split('/').at(-1) ?? path, path, isFolder: true, children }
  }

  it('resolves exact, nested, and UNC registered workspace paths while rejecting escapes and siblings', () => {
    expect(resolveRegisteredWorkspaceSystemPathRequest([{ path: String.raw`D:\Projects\HBS` }], 'd:\\projects\\hbs\\')).toEqual({
      folderPath: String.raw`D:\Projects\HBS`,
      relativePath: '.',
    })
    expect(resolveRegisteredWorkspaceSystemPathRequest([{ path: String.raw`D:\Projects` }], String.raw`D:\Projects\HBS\docs\RFC.md`)).toEqual({
      folderPath: String.raw`D:\Projects`,
      relativePath: 'HBS/docs/RFC.md',
    })
    expect(resolveRegisteredWorkspaceSystemPathRequest([{ path: '/srv/projects' }, { path: '/srv/projects/hbs' }], '/srv/projects/hbs/docs')).toEqual({
      folderPath: '/srv/projects/hbs',
      relativePath: 'docs',
    })
    expect(resolveRegisteredWorkspaceSystemPathRequest([{ path: String.raw`\\Server\Share\Projects` }], String.raw`\\server\share\projects\HBS`)).toEqual({
      folderPath: String.raw`\\Server\Share\Projects`,
      relativePath: 'HBS',
    })
    const workspaces = [{ path: '/srv/projects/hbs' }]
    expect(resolveRegisteredWorkspaceSystemPathRequest(workspaces, '/srv/projects/hbs-copy')).toBeNull()
    expect(resolveRegisteredWorkspaceSystemPathRequest(workspaces, 'docs/readme.md')).toBeNull()
    expect(resolveRegisteredWorkspaceSystemPathRequest(workspaces, '/srv/projects/hbs/../secret')).toBeNull()
    expect(resolveRegisteredWorkspaceSystemPathRequest(workspaces, '/srv/projects/HBS')).toBeNull()
  })

  it('filters a 300-directory event burst to directories that are already loaded and bounds bursts to full refresh', () => {
    const tree = Array.from({ length: 20 }, (_, index) => loadedFolder(`loaded-${index}`))
    const candidates = [
      ...Array.from({ length: 20 }, (_, index) => `loaded-${index}`),
      ...Array.from({ length: 280 }, (_, index) => `unloaded-${index}`),
    ]
    expect(planWorkspaceDirectoryRefresh(tree, candidates)).toEqual({
      fullRefresh: false,
      relativePaths: Array.from({ length: 20 }, (_, index) => `loaded-${index}`),
    })

    const overflow = Array.from({ length: MAX_INCREMENTAL_WORKSPACE_WATCH_DIRECTORIES + 1 }, (_, index) => loadedFolder(`folder-${index}`))
    expect(planWorkspaceDirectoryRefresh(overflow, overflow.map((node) => node.path))).toEqual({
      fullRefresh: true,
      relativePaths: [],
    })
  })

  it('uses one batch bridge call for many directory snapshots and preserves loaded sibling subtrees', async () => {
    const relativePaths = Array.from({ length: 120 }, (_, index) => `folder-${index}`)
    const listWorkspaceDirectories = vi.fn(async (_workspacePath, paths: string[]) => paths.map((relativePath) => ({ relativePath, nodes: [] })))
    const listWorkspaceDirectory = vi.fn()
    const listings = await readWorkspaceDirectoryListings({
      bridge: { listWorkspaceDirectories, listWorkspaceDirectory },
      workspacePath: 'D:\\large-workspace',
      relativePaths,
    })
    expect(listings).toHaveLength(120)
    expect(listWorkspaceDirectories).toHaveBeenCalledOnce()
    expect(listWorkspaceDirectory).not.toHaveBeenCalled()

    const tree = [loadedFolder('src', [
      loadedFolder('src/kept', [{ name: 'old.ts', path: 'src/kept/old.ts', isFolder: false }]),
      loadedFolder('src/replaced', [{ name: 'stale.ts', path: 'src/replaced/stale.ts', isFolder: false }]),
    ])]
    const next = applyWorkspaceDirectoryListings(tree, [{
      relativePath: 'src',
      nodes: [{ name: 'kept', path: 'src/kept', isFolder: true }, { name: 'replaced', path: 'src/replaced', isFolder: true }],
    }], ['src/replaced'])
    expect(next[0]?.children?.[0]?.children).toEqual([{ name: 'old.ts', path: 'src/kept/old.ts', isFolder: false }])
    expect(next[0]?.children?.[1]?.children).toBeUndefined()
  })
})

describe('documentOutlineNavigation', () => {
  const outline = [
    { id: 'intro', label: 'Getting Started', level: 1 },
    { id: 'install', label: '安装 步骤', level: 2 },
    { id: 'api', label: 'API_reference', level: 2 },
  ]

  it.each([
    ['Getting%20Started', 'Getting Started'],
    ['安装+步骤', '安装 步骤'],
    ['broken%2', 'broken%2'],
  ])('decodes heading fragment %j', (value, expected) => {
    expect(safeDecodeHeadingFragment(value)).toBe(expected)
  })

  it.each([
    ['# Getting-Started!', 'getting started', 'getting-started'],
    ['安装_步骤', '安装 步骤', '安装_步骤'],
  ])('normalizes and slugifies %j', (value, normalized, slug) => {
    expect(normalizeHeadingLookup(value)).toBe(normalized)
    expect(slugifyHeadingLookup(value)).toBe(slug)
  })

  it.each([
    ['Getting%20Started', 'intro'],
    ['安装-步骤', 'install'],
    ['api reference', 'api'],
    ['missing', null],
  ])('finds heading %j', (heading, expectedId) => {
    expect(findOutlineItemByHeading(outline, heading)?.id ?? null).toBe(expectedId)
  })
})

describe('documentReferenceNavigation', () => {
  const source = { workspacePath: 'F:/workspace', relativePath: 'old.md', document: { workspaceId: 'workspace', documentId: 'document', referenceId: 'reference' } }
  const openWorkbenchSurface = vi.fn()
  const addToast = vi.fn()
  const release = vi.fn()
  const navigation = vi.fn()
  const extensions = vi.fn()
  const request = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(useWorkbenchStore, 'getState').mockReturnValue({
      ...useWorkbenchStore.getState(),
      openWorkbenchSurface,
      addToast,
    })
    vi.stubGlobal('workbench', {
      documentsPrepare: vi.fn().mockResolvedValue({ ok: true, value: { bindingId: 'binding' } }),
      documentsRequest: request,
      documentsRelease: release.mockResolvedValue(undefined),
      extensionsList: extensions,
    })
    request.mockResolvedValue({ ok: true, value: { reference: { documentId: 'document', source }, entry: { path: 'moved/new.md' }, status: 'changed', location: { status: 'changed' } } })
    window.addEventListener('hbs:document-navigation', navigation)
  })

  afterEach(() => {
    window.removeEventListener('hbs:document-navigation', navigation)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('passes the original reference identity to the enabled workspace app for bound source resolution', async () => {
    extensions.mockResolvedValue({ ok: true, value: { extensions: [{ id: 'installed', enabled: true, contributes: { apps: [{ id: 'notes', placement: 'workspace', capabilities: { documentsV1: 'read-write' } }] } }] } })
    await openDocumentReferenceSource(source)
    expect(navigation).toHaveBeenCalledOnce()
    expect(navigation.mock.calls[0][0].detail).toEqual({ extensionId: 'installed', appId: 'notes', workspaceId: 'workspace', documentId: 'document', referenceId: 'reference' })
    expect(release).toHaveBeenCalledExactlyOnceWith({ bindingId: 'binding' })
  })

  it('opens the resolved current file when the document plugin is disabled', async () => {
    extensions.mockResolvedValue({ ok: true, value: { extensions: [{ id: 'installed', enabled: false, contributes: { apps: [{ id: 'notes', placement: 'workspace', capabilities: { documentsV1: 'read-write' } }] } }] } })
    await openDocumentReferenceSource(source)
    expect(navigation).not.toHaveBeenCalled()
    expect(openWorkbenchSurface).toHaveBeenCalledExactlyOnceWith('files', { path: 'moved/new.md', workspacePath: 'F:/workspace' })
    expect(release).toHaveBeenCalledExactlyOnceWith({ bindingId: 'binding' })
  })

  it('reports an unavailable source without opening the captured stale path', async () => {
    request.mockResolvedValue({ ok: true, value: { reference: { documentId: 'document', source }, entry: null, status: 'unavailable' } })
    await openDocumentReferenceSource(source)
    expect(navigation).not.toHaveBeenCalled()
    expect(openWorkbenchSurface).not.toHaveBeenCalled()
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('引用原文仍保留') }))
    expect(release).toHaveBeenCalledExactlyOnceWith({ bindingId: 'binding' })
  })
})

describe('official long-document Workflow execution input', () => {
  it('turns the Renderer form draft into typed, normalized start metadata', () => {
    expect(buildOfficialLongDocumentExecutionMetadata({
      ...createOfficialLongDocumentExecutionDraft(),
      sourceFilePath: 'books\\novel.txt',
      outputDirectory: 'exports\\novel',
      chapterRangesJson: JSON.stringify([
        { title: '第一章', startLine: 1, endLine: 20 },
        { title: '第二章', startLine: 21, endLine: 40 },
      ]),
    })).toEqual({
      sourceFilePath: 'books/novel.txt',
      outputDirectory: 'exports/novel',
      chapterRanges: [
        { title: '第一章', startLine: 1, endLine: 20 },
        { title: '第二章', startLine: 21, endLine: 40 },
      ],
      registerWithDocuments: true,
      overwriteExistingOutputs: false,
    })
  })

  it('rejects invalid JSON and workspace escapes before IPC', () => {
    expect(() => buildOfficialLongDocumentExecutionMetadata({
      ...createOfficialLongDocumentExecutionDraft(),
      sourceFilePath: 'novel.txt',
      chapterRangesJson: '[',
    })).toThrow('有效的 JSON 数组')
    expect(() => buildOfficialLongDocumentExecutionMetadata({
      ...createOfficialLongDocumentExecutionDraft(),
      sourceFilePath: '../outside.txt',
    })).toThrow('工作区相对路径')
  })
})
