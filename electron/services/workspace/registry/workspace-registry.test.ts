// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRuntimeOutputDecoder, createRuntimeProcessLocaleGuard } from '../../harness/runtime-control/runtime-locale-guard'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'
import { installWorkspaceRuntimeLocaleGuardPort } from './runtime-locale-guard-port'
import { initializeGitFixture } from './test-support/git-fixture'

const mocks = vi.hoisted(() => ({
  showOpenDialog: vi.fn<(...args: unknown[]) => Promise<{ canceled: boolean; filePaths: string[] }>>(),
  savePlanProjectPath: vi.fn(),
  removePlanProjectPathHistoryEntry: vi.fn(),
  updateConfig: vi.fn<(updates: unknown) => unknown>(),
  loadConfig: vi.fn<() => unknown>(),
  describeDefaultLocalSpace: vi.fn(),
  ensureDefaultLocalSpace: vi.fn(),
  state: {
    workspaces: [] as Array<Record<string, unknown>>,
    localSpace: {} as Record<string, unknown>,
    workspaceCollections: undefined as unknown,
    projectMemoryPreferences: undefined as unknown,
  },
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  dialog: { showOpenDialog: mocks.showOpenDialog },
}).electronMock)
vi.mock('../../config/config-store', () => ({
  loadConfig: mocks.loadConfig,
  updateConfig: mocks.updateConfig,
  savePlanProjectPath: mocks.savePlanProjectPath,
  removePlanProjectPathHistoryEntry: mocks.removePlanProjectPathHistoryEntry,
}))
vi.mock('../local-space/local-space', () => ({
  describeDefaultLocalSpace: mocks.describeDefaultLocalSpace,
  ensureDefaultLocalSpace: mocks.ensureDefaultLocalSpace,
}))
vi.mock('../preferences/file-preferences-store', () => ({
  WorkspaceFilePreferencesStore: class {},
}))
vi.mock('./workspace-work-context', () => ({
  resolveWorkspaceWorkContext: vi.fn(),
}))

import { WorkspaceCollectionEditor } from './workspace-collection-editor'
import {
  prepareWorkspaceCollectionDeletion,
  pruneWorkspaceIdsFromCollections,
  readWorkspaceCollections,
  saveWorkspaceCollection,
} from './workspace-collections'
import { createSessionWorktreeCoordinates } from './workspace-git-process'
import { WorkspaceRegistryService } from './workspace-registry-service'

beforeAll(() => installWorkspaceRuntimeLocaleGuardPort({ createRuntimeOutputDecoder, createRuntimeProcessLocaleGuard }))

function resetRegistryMocks() {
  mocks.state = {
    workspaces: [],
    localSpace: {},
    workspaceCollections: undefined,
    projectMemoryPreferences: undefined,
  }
  mocks.showOpenDialog.mockReset()
  mocks.savePlanProjectPath.mockReset()
  mocks.removePlanProjectPathHistoryEntry.mockReset()
  mocks.describeDefaultLocalSpace.mockReset()
  mocks.ensureDefaultLocalSpace.mockReset()
  mocks.loadConfig.mockReset().mockImplementation(() => mocks.state)
  mocks.updateConfig.mockReset().mockImplementation((updates) => {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      throw new Error('invalid test config update')
    }
    const record = updates as Partial<typeof mocks.state>
    mocks.state = {
      ...mocks.state,
      ...record,
      workspaces: Array.isArray(record.workspaces)
        ? record.workspaces.map((workspace) => ({ ...workspace }))
        : mocks.state.workspaces,
    }
    return mocks.state
  })
}

describe('Main-owned workspace registry operations', () => {
  const runRoots: string[] = []

  function createRunRoot() {
    const parent = path.join(process.cwd(), '.tmp', 'test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, 'workspace-registry-service-'))
    runRoots.push(root)
    return root
  }

  function createService() {
    const service = new WorkspaceRegistryService({
      normalizeFilesystemPathForComparison: (value) => (
        path.resolve(value).replace(/[\\/]+$/gu, '').toLowerCase()
      ),
    })
    vi.spyOn(service, 'detectGitInfo').mockResolvedValue({
      isGitRepo: true,
      branch: 'main',
      repoName: 'example',
    })
    vi.spyOn(service, 'getStatus').mockResolvedValue({
      isGitRepo: true,
      branch: 'main',
      hasChanges: false,
      changedFiles: 0,
      stagedFiles: 0,
      ahead: 0,
      behind: 0,
    })
    return service
  }

  beforeEach(() => {
    resetRegistryMocks()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    while (runRoots.length > 0) {
      const root = runRoots.pop()
      if (root) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('projects a missing registered path as an explicit offline Git status', async () => {
    const service = new WorkspaceRegistryService({
      normalizeFilesystemPathForComparison: (value) => path.resolve(value).toLowerCase(),
    })
    const missingPath = path.join(createRunRoot(), 'disconnected-workspace')

    await expect(service.getStatus(missingPath)).resolves.toEqual({
      workspaceAvailability: 'offline',
      workspaceUnavailableReason: 'workspace_path_unavailable',
      isGitRepo: false,
      hasChanges: false,
      changedFiles: 0,
      stagedFiles: 0,
      ahead: 0,
      behind: 0,
    })
  })

  it('creates and selects the requested Git branch while preserving uncommitted file contents', async () => {
    const root = createRunRoot()
    const git = initializeGitFixture(root)
    git(['config', 'core.hooksPath', path.join(root, 'empty-hooks')])
    git(['config', 'core.fsmonitor', 'false'])
    fs.writeFileSync(path.join(root, 'note.txt'), 'saved\n')
    git(['add', 'note.txt'])
    git(['commit', '-m', 'Initial'])
    fs.writeFileSync(path.join(root, 'note.txt'), 'unsaved worktree change\n')
    const service = createService()
    expect(await service.createBranch(root, 'codex/user-requested')).toMatchObject({ success: true })
    expect(git(['branch', '--show-current'])).toBe('codex/user-requested')
    expect(fs.readFileSync(path.join(root, 'note.txt'), 'utf8')).toBe('unsaved worktree change\n')
    expect(await service.createBranch(root, 'codex/user-requested')).toMatchObject({ success: false })
    expect(git(['branch', '--show-current'])).toBe('codex/user-requested')
  })

  it('reports the actual branch of a newly initialized repository before its first commit', async () => {
    const root = createRunRoot()
    initializeGitFixture(root)
    const service = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison: value => path.resolve(value).toLowerCase() })
    await expect(service.detectGitInfo(root)).resolves.toMatchObject({ isGitRepo: true, branch: 'main' })
    await expect(service.getStatus(root)).resolves.toMatchObject({ isGitRepo: true, branch: 'main', hasChanges: false })
  })

  it('does not turn ownership or configuration failures into a plain folder', async () => {
    const root = createRunRoot()
    const service = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison: value => path.resolve(value).toLowerCase() })
    const git = vi.spyOn(service, 'git')
    for (const stderr of ['fatal: detected dubious ownership in repository', 'fatal: bad config line 1']) {
      git.mockResolvedValue({ stdout: '', stderr, exitCode: 128 })
      await expect(service.detectGitInfo(root)).rejects.toThrow(stderr)
      await expect(service.getStatus(root)).rejects.toThrow(stderr)
    }
    git.mockResolvedValue({ stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git', exitCode: 128 })
    await expect(service.detectGitInfo(root)).resolves.toMatchObject({ isGitRepo: false })
    await expect(service.getStatus(root)).resolves.toMatchObject({ isGitRepo: false })
  })

  it('runs the configured checkout hook for an explicit branch switch', async () => {
    const root = createRunRoot()
    const git = initializeGitFixture(root)
    const hooks = path.join(root, 'custom-hooks')
    fs.mkdirSync(hooks)
    git(['config', 'core.hooksPath', hooks])
    git(['config', 'core.fsmonitor', 'false'])
    fs.writeFileSync(path.join(root, 'note.txt'), 'saved\n')
    git(['add', 'note.txt'])
    git(['commit', '-m', 'Initial'])
    git(['branch', 'feature'])
    fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\nprintf "%s\\n" "$3" > .git/checkout-observed\n', { mode: 0o755 })

    expect(await createService().switchBranch(root, 'feature')).toMatchObject({ success: true })
    expect(git(['branch', '--show-current'])).toBe('feature')
    expect(fs.readFileSync(path.join(root, '.git', 'checkout-observed'), 'utf8')).toBe('1\n')
  })

  it('preserves local file bytes when switching branches would overwrite them', async () => {
    const root = createRunRoot()
    const git = initializeGitFixture(root)
    git(['config', 'core.hooksPath', path.join(root, 'empty-hooks')])
    git(['config', 'core.fsmonitor', 'false'])
    const file = path.join(root, 'note.txt')
    fs.writeFileSync(file, 'saved\n')
    git(['add', 'note.txt']); git(['commit', '-m', 'Initial'])
    git(['switch', '-c', 'feature'])
    fs.writeFileSync(file, 'feature version\n')
    git(['add', 'note.txt']); git(['commit', '-m', 'Feature'])
    git(['switch', 'main'])
    const localBytes = Buffer.from('\ufeff未提交修改\r\n', 'utf8')
    fs.writeFileSync(file, localBytes)
    const head = git(['rev-parse', 'HEAD'])

    expect(await createService().switchBranch(root, 'feature')).toMatchObject({ success: false })
    expect(git(['branch', '--show-current'])).toBe('main')
    expect(git(['rev-parse', 'HEAD'])).toBe(head)
    expect(fs.readFileSync(file)).toEqual(localBytes)
  })

  it('excludes only untracked generated records from automatic workspace status', async () => {
    const service = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison: (value) => path.resolve(value).toLowerCase() })
    const git = vi.spyOn(service, 'git').mockResolvedValue({
      stdout: [
        '## main...origin/main [ahead 1]',
        '?? .hongbaoshu/file-annotations/file-key/thread.json',
        '?? sub/.hongbaoshu/annotation-attachments/image-hash.png',
        '?? .hongbaoshu/file-recovery/items/recovery.json',
        '?? .hongbaoshu/recent-work/ledger.json',
        '?? .hongbaoshu/recent-work/entries/one.json',
        '?? "project space/.hongbaoshu/recent-work/ledger.json"',
        '?? "project space/.hongbaoshu/recent-work/entries/one.json"',
        ' M .hongbaoshu/file-annotations/versioned.json',
        'A  .hongbaoshu/annotation-attachments/versioned.png',
        '?? .hongbaoshu/user-notes.md',
      ].join('\n'), stderr: '', exitCode: 0,
    })
    expect(await service.getStatus(createRunRoot())).toMatchObject({ hasChanges: true, changedFiles: 3, stagedFiles: 1, ahead: 1 })
    expect(git.mock.calls[0][1]).toContain('--untracked-files=all')
  })

  it('coalesces concurrent Git status scans for the same canonical workspace only', async () => {
    const service = new WorkspaceRegistryService({
      normalizeFilesystemPathForComparison: (value) => path.resolve(value).toLowerCase(),
    })
    const workspacePath = path.join(createRunRoot(), 'coalesced-status')
    let resolveStatus!: (status: {
      isGitRepo: boolean
      hasChanges: boolean
      changedFiles: number
      stagedFiles: number
      ahead: number
      behind: number
    }) => void
    const pendingStatus = new Promise<Parameters<typeof resolveStatus>[0]>((resolve) => {
      resolveStatus = resolve
    })
    const readStatus = vi.spyOn(
      service as unknown as { readStatus: (folderPath: string) => typeof pendingStatus },
      'readStatus',
    ).mockReturnValue(pendingStatus)

    const first = service.getStatus(workspacePath)
    const second = service.getStatus(workspacePath.toUpperCase())

    expect(readStatus).toHaveBeenCalledTimes(1)
    resolveStatus({
      isGitRepo: true,
      hasChanges: false,
      changedFiles: 0,
      stagedFiles: 0,
      ahead: 0,
      behind: 0,
    })
    const [firstStatus, secondStatus] = await Promise.all([first, second])
    expect(firstStatus).toEqual(secondStatus)
    expect(firstStatus).not.toBe(secondStatus)

    await service.getStatus(workspacePath)
    expect(readStatus).toHaveBeenCalledTimes(2)
  })

  it('registers only the canonical directory returned by the native dialog and reuses its Main id', async () => {
    const root = createRunRoot()
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [root] })
    const service = createService()

    const first = await service.selectAndRegisterWorkspace(null)
    const second = await service.selectAndRegisterWorkspace(null)

    expect(first).toMatchObject({
      id: expect.stringMatching(/^ws-/u),
      name: 'example',
      path: fs.realpathSync.native(root),
      branch: 'main',
      isGitRepo: true,
    })
    expect(second?.id).toBe(first?.id)
    expect(second?.path).toBe(fs.realpathSync.native(root))
    expect(mocks.state.workspaces).toHaveLength(1)
    expect(mocks.state.workspaces[0]).toMatchObject({ id: first?.id, path: first?.path })
  })

  it('registers an ordinary directory without inventing or retaining a branch', async () => {
    const root = createRunRoot()
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [root] })
    mocks.state.workspaces = [{ id: 'plain-workspace', name: 'My documents', path: root, branch: 'main' }]
    const service = createService()
    vi.mocked(service.detectGitInfo).mockResolvedValue({ isGitRepo: false })
    vi.mocked(service.getStatus).mockResolvedValue({ isGitRepo: false, hasChanges: false, changedFiles: 0, stagedFiles: 0, ahead: 0, behind: 0 })
    expect(await service.selectAndRegisterWorkspace(null)).toMatchObject({ id: 'plain-workspace', name: 'My documents', path: root, branch: '', isGitRepo: false })
    expect(mocks.state.workspaces).toEqual([expect.objectContaining({ id: 'plain-workspace', name: 'My documents', path: root, branch: '' })])
  })

  it('falls back to the root path when registering or inspecting a filesystem root without a basename', async () => {
    const driveRoot = path.parse(process.cwd()).root
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [driveRoot] })
    const service = new WorkspaceRegistryService({
      normalizeFilesystemPathForComparison: (value) => path.resolve(value).toLowerCase(),
    })
    vi.spyOn(service, 'git').mockImplementation(async (_cwd, args) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'remote') return { stdout: '', stderr: 'No such remote', exitCode: 2 }
      throw new Error(`Unexpected git args: ${args.join(' ')}`)
    })
    expect(await service.detectGitInfo(driveRoot)).toEqual({
      isGitRepo: true,
      branch: 'main',
      repoName: driveRoot,
    })

    vi.spyOn(service, 'detectGitInfo').mockResolvedValue({ isGitRepo: false })
    vi.spyOn(service, 'getStatus').mockResolvedValue({
      isGitRepo: false,
      hasChanges: false,
      changedFiles: 0,
      stagedFiles: 0,
      ahead: 0,
      behind: 0,
    })
    const registered = await service.selectAndRegisterWorkspace(null)
    expect(registered).toMatchObject({
      name: fs.realpathSync.native(driveRoot),
      path: fs.realpathSync.native(driveRoot),
      branch: '',
      isGitRepo: false,
    })
    expect(registered?.name.length).toBeGreaterThan(0)
  })

  it('treats native cancel as a side-effect-free result', async () => {
    mocks.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
    const service = createService()

    await expect(service.selectAndRegisterWorkspace(null)).resolves.toBeNull()
    expect(service.detectGitInfo).not.toHaveBeenCalled()
    expect(service.getStatus).not.toHaveBeenCalled()
    expect(mocks.updateConfig).not.toHaveBeenCalled()
    expect(mocks.state.workspaces).toEqual([])
  })

  it('hides the default workspace through local-space control without using generic removal', () => {
    mocks.state.workspaces = [
      { id: 'workspace-default-local', name: 'Default workspace', path: 'C:\\workspace\\default', branch: 'main' },
      { id: 'workspace-external', name: 'External workspace', path: 'D:\\workspace\\external', branch: 'main' },
    ]
    const service = createService()

    service.updateDefaultLocalSpace({ defaultWorkspaceHidden: true })

    expect(mocks.state.localSpace).toMatchObject({ defaultWorkspaceHidden: true })
    expect(mocks.state.workspaces).toEqual([
      expect.objectContaining({ id: 'workspace-external' }),
    ])
    expect(mocks.ensureDefaultLocalSpace).not.toHaveBeenCalled()
  })

  it('rejects a selected file before git inspection or registry persistence', async () => {
    const root = createRunRoot()
    const file = path.join(root, 'not-a-directory.txt')
    fs.writeFileSync(file, 'x')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const service = createService()

    await expect(service.selectAndRegisterWorkspace(null)).rejects.toThrow(
      'workspace_selected_path_not_real_directory',
    )
    expect(service.detectGitInfo).not.toHaveBeenCalled()
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('fails closed when the selected directory identity changes during inspection', async () => {
    const root = createRunRoot()
    const selected = path.join(root, 'selected')
    const displaced = path.join(root, 'selected-old')
    fs.mkdirSync(selected)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })
    const service = createService()
    let releaseGit!: () => void
    vi.mocked(service.detectGitInfo).mockImplementation(() => new Promise((resolve) => {
      releaseGit = () => resolve({ isGitRepo: false })
    }))

    const pending = service.selectAndRegisterWorkspace(null)
    await vi.waitFor(() => expect(service.detectGitInfo).toHaveBeenCalledOnce())
    fs.renameSync(selected, displaced)
    fs.mkdirSync(selected)
    releaseGit()

    await expect(pending).rejects.toThrow('workspace_selected_path_identity_changed')
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('activates and removes only exact Main registry ids', async () => {
    const root = createRunRoot()
    mocks.state.workspaces = [{
      id: 'workspace-1',
      name: 'Workspace',
      path: root,
      branch: 'main',
    }]
    const service = createService()

    expect(service.activateWorkspace('workspace-1')).toMatchObject({
      id: 'workspace-1',
      path: fs.realpathSync.native(root),
    })
    expect(mocks.savePlanProjectPath).toHaveBeenCalledWith(fs.realpathSync.native(root))
    expect(() => service.activateWorkspace('forged')).toThrow('workspace_registry_id_not_found')

    await expect(service.removeWorkspace('workspace-1')).resolves.toEqual([])
    expect(mocks.state.workspaces).toEqual([])
    expect(mocks.removePlanProjectPathHistoryEntry).toHaveBeenCalledWith(root)
  })

  it('creates a session worktree at its collision-resistant Host-owned target', async () => {
    const root = createRunRoot()
    const repository = path.join(root, 'repository')
    const commonDir = path.join(repository, '.git')
    const localWorkspaces = path.join(root, 'local-workspaces')
    fs.mkdirSync(commonDir, { recursive: true })
    fs.mkdirSync(localWorkspaces, { recursive: true })
    mocks.ensureDefaultLocalSpace.mockReturnValue({
      paths: { workspacesPath: localWorkspaces },
    } as never)
    const coordinates = createSessionWorktreeCoordinates({
      repositoryIdentityPath: commonDir,
      repoName: 'repository',
      sessionId: 'session a',
      baseWorkspaceId: 'workspace-1',
    })
    const service = new WorkspaceRegistryService({
      normalizeFilesystemPathForComparison: (value) => path.resolve(value).toLowerCase(),
    })
    vi.spyOn(service, 'detectGitInfo').mockImplementation(async (folderPath) => ({
      isGitRepo: true,
      branch: path.resolve(folderPath) === path.resolve(repository) ? 'main' : coordinates.branch,
      repoName: 'repository',
    }))
    vi.spyOn(service, 'getStatus').mockImplementation(async (folderPath) => ({
      isGitRepo: true,
      branch: path.resolve(folderPath) === path.resolve(repository) ? 'main' : coordinates.branch,
      hasChanges: false,
      changedFiles: 0,
      stagedFiles: 0,
      ahead: 0,
      behind: 0,
    }))
    vi.spyOn(service, 'git').mockImplementation(async (cwd, args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { stdout: `${path.resolve(cwd)}\n`, stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return { stdout: `${commonDir}\n`, stderr: '', exitCode: 0 }
      if (args[0] === 'config') return { stdout: '', stderr: '', exitCode: 1 }
      if (args[0] === 'show-ref') return { stdout: '', stderr: '', exitCode: 1 }
      if (args[0] === 'worktree' && args[1] === 'add') {
        const targetPath = args[4]
        fs.mkdirSync(targetPath, { recursive: true })
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      throw new Error(`Unexpected git invocation: ${args.join(' ')}`)
    })

    await expect(service.ensureSessionWorktree(repository, 'session a', 'workspace-1')).resolves.toMatchObject({
      created: true,
      workspace: {
        id: coordinates.workspaceId,
        branch: coordinates.branch,
        path: path.join(
          localWorkspaces,
          '.hongbaoshu-worktrees',
          coordinates.repositoryDirectoryName,
          coordinates.sessionDirectoryName,
        ),
        sessionId: 'session a',
      },
    })
  })

  it('does not adopt an existing worktree path owned by another repository', async () => {
    const root = createRunRoot()
    const repository = path.join(root, 'repository')
    const commonDir = path.join(repository, '.git')
    const otherCommonDir = path.join(root, 'other-repository', '.git')
    const localWorkspaces = path.join(root, 'local-workspaces')
    fs.mkdirSync(commonDir, { recursive: true })
    fs.mkdirSync(otherCommonDir, { recursive: true })
    fs.mkdirSync(localWorkspaces, { recursive: true })
    mocks.ensureDefaultLocalSpace.mockReturnValue({
      paths: { workspacesPath: localWorkspaces },
    } as never)
    const coordinates = createSessionWorktreeCoordinates({
      repositoryIdentityPath: commonDir,
      repoName: 'example',
      sessionId: 'session-1',
      baseWorkspaceId: 'workspace-1',
    })
    const targetPath = path.join(
      localWorkspaces,
      '.hongbaoshu-worktrees',
      coordinates.repositoryDirectoryName,
      coordinates.sessionDirectoryName,
    )
    fs.mkdirSync(targetPath, { recursive: true })
    const service = createService()
    vi.spyOn(service, 'git').mockImplementation(async (cwd, args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { stdout: `${path.resolve(cwd)}\n`, stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
        return {
          stdout: `${path.resolve(cwd) === path.resolve(targetPath) ? otherCommonDir : commonDir}\n`,
          stderr: '',
          exitCode: 0,
        }
      }
      throw new Error(`Unexpected git invocation: ${args.join(' ')}`)
    })

    await expect(service.ensureSessionWorktree(repository, 'session-1', 'workspace-1'))
      .rejects.toThrow('workspace_session_worktree_path_collision')
  })
})

describe('WorkspaceRegistryService Main-owned selection admission and collection editor', () => {
  const createdRoots: string[] = []

  function createRegistry() {
    const service = new WorkspaceRegistryService({
      normalizeFilesystemPathForComparison: (value) => {
        const normalized = path.resolve(value).replace(/[\\/]+$/gu, '')
        return process.platform === 'win32' ? normalized.toLowerCase() : normalized
      },
    })
    const detectGitInfo = vi.spyOn(service, 'detectGitInfo').mockResolvedValue({ isGitRepo: false })
    const getStatus = vi.spyOn(service, 'getStatus').mockResolvedValue({
      isGitRepo: false,
      branch: undefined,
      hasChanges: false,
      changedFiles: 0,
      stagedFiles: 0,
      ahead: 0,
      behind: 0,
    })
    return { service, detectGitInfo, getStatus }
  }

  function temporaryRoot(label: string): string {
    const parent = path.resolve('.tmp/test-artifacts'); fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, `workspace-collection-${label}-`))
    createdRoots.push(root)
    return root
  }

  beforeEach(() => {
    resetRegistryMocks()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const root of createdRoots.splice(0)) {
      const parent = path.resolve('.tmp/test-artifacts')
      if (!path.resolve(root).startsWith(`${parent}${path.sep}`)) throw new Error('test_cleanup_path_invalid')
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('registers the selected directory with a diagnostic when Git cannot inspect it', async () => {
    const directory = temporaryRoot('git-unavailable')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const service = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison })
    vi.spyOn(service, 'git').mockResolvedValue({ stdout: '', stderr: 'git not found', exitCode: -1 })

    const workspace = await service.selectAndRegisterWorkspace(null)

    expect(workspace).toMatchObject({ path: fs.realpathSync.native(directory), branch: '', gitStatusError: 'git not found' })
    expect(service.activateWorkspace(workspace!.id)?.path).toBe(workspace?.path)
    expect(mocks.state.workspaces[0]).not.toHaveProperty('gitStatusError')
    await expect(service.getStatus(directory)).rejects.toThrow('git not found')
  })

  it('rejects transient and reparse selections before Git inspection or persistence', async () => {
    const parentRoot = temporaryRoot('rejected')
    const transientRoot = path.join(parentRoot, 'hbs-workspace-files-transient')
    const canonicalRoot = path.join(parentRoot, 'canonical')
    const linkedRoot = path.join(parentRoot, 'linked')
    fs.mkdirSync(transientRoot)
    fs.mkdirSync(canonicalRoot)
    fs.symlinkSync(canonicalRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir')
    mocks.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: [transientRoot] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [linkedRoot] })
    const { service, detectGitInfo, getStatus } = createRegistry()

    await expect(service.selectAndRegisterWorkspace(null)).rejects.toThrow('workspace_selected_path_transient')
    await expect(service.selectAndRegisterWorkspace(null)).rejects.toThrow(/workspace_selected_path_(?:not_real_directory|reparse_alias)/u)

    expect(detectGitInfo).not.toHaveBeenCalled()
    expect(getStatus).not.toHaveBeenCalled()
    expect(mocks.updateConfig).not.toHaveBeenCalled()
    expect(mocks.state.workspaces).toEqual([])
  })

  it('discards newly selected collection paths without registering them when the editor is cancelled', async () => {
    const directory = temporaryRoot('cancelled-collection'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const { editId } = editor.begin(1), selected = await editor.selectPath(1, { editId }, null)
    expect(selected?.path).toBe(fs.realpathSync.native(directory)); expect(mocks.updateConfig).not.toHaveBeenCalled()
    editor.cancel(1, { editId })
    expect(mocks.state.workspaces).toEqual([]); expect(mocks.state.workspaceCollections).toBeUndefined()
    expect(() => editor.commit(1, { editId, name: 'Cancelled', roots: [{ selectionId: selected!.selectionId }] })).toThrow('edit_unavailable')
  })

  it('validates scoped capability edits before committing and keeps unknown rows and fields on subsequent changes', () => {
    const editor = new WorkspaceCollectionEditor(createRegistry().service)
    const id = 'capabilities'
    const saved = { kind: 'skill', surface: 'chat', id: 'review', enabled: false, timing: 'lookup' }
    const future = { kind: 'future', id: 'opaque', other: true }
    mocks.state.workspaceCollections = { schemaVersion: 1, collections: [{
      id, name: 'Original', workspaceIds: [], capabilityRules: [future, { ...saved, custom: 'preserved' }],
    }] }
    const edit = { ...editor.begin(1), id, name: 'Renamed', roots: [] }
    for (const invalid of [[saved, saved], [{ ...saved, kind: 'mcp' }], [{ ...saved, kind: 'tool', timing: 'manual' }], [{ ...saved, id: '' }]]) {
      expect(() => editor.commit(1, { ...edit, capabilityRules: invalid })).toThrow('capability_rule_invalid')
    }
    expect(mocks.updateConfig).not.toHaveBeenCalled()
    const { timing: _ignored, ...disabled } = saved
    Object.assign(mocks.state, { capabilityScopes: [future, { kind: 'skill', id: 'review', collectionIds: ['other'] }] })
    expect(() => editor.commit(1, { ...edit, includeSkillIds: [false] })).toThrow('capability_scope_invalid')
    const result = editor.commit(1, { ...edit, capabilityRules: [disabled], includeSkillIds: ['review'] })
    expect(mocks.state).toMatchObject({ capabilityScopes: [future, { kind: 'skill', id: 'review', collectionIds: ['other', id] }] })
    expect(result.snapshot.collections[0].capabilityRules).toEqual([future, { ...disabled, custom: 'preserved' }])
    expect(mocks.updateConfig).toHaveBeenCalledOnce()
    const renamed = editor.commit(1, { ...edit, ...editor.begin(1), name: 'Again' })
    expect(renamed.snapshot.collections[0].capabilityRules).toEqual(result.snapshot.collections[0].capabilityRules)
  })

  it('commits only the selected rows together with their named collection in one config write', async () => {
    const first = temporaryRoot('kept-path'), removed = temporaryRoot('removed-draft-path'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [first] }).mockResolvedValueOnce({ canceled: false, filePaths: [removed] })
    const { editId } = editor.begin(1), kept = await editor.selectPath(1, { editId }, null)
    await editor.selectPath(1, { editId }, null)
    expect(mocks.updateConfig).not.toHaveBeenCalled()
    const result = editor.commit(1, { editId, name: 'Saved', roots: [{ selectionId: kept!.selectionId }] })
    expect(result.workspaces).toHaveLength(1); expect(result.workspaces[0].path).toBe(fs.realpathSync.native(first))
    expect(result.snapshot.collections[0]).toMatchObject({ name: 'Saved', workspaceIds: [result.workspaces[0].id] })
    expect(mocks.updateConfig).toHaveBeenCalledOnce()
    expect(mocks.updateConfig).toHaveBeenCalledWith({ workspaces: [expect.objectContaining({ id: result.workspaces[0].id, path: result.workspaces[0].path })], workspaceCollections: result.snapshot })
    expect(mocks.state.workspaces.some((entry) => entry.path === removed)).toBe(false)
  })

  it('reuses a registration created by another owner while the native path was still a draft', async () => {
    const directory = temporaryRoot('concurrent-registration'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const { editId } = editor.begin(1), selected = await editor.selectPath(1, { editId }, null)
    const existing = await service.selectAndRegisterWorkspace(null)
    mocks.state.workspaces[0] = { ...mocks.state.workspaces[0], name: 'Owned elsewhere', branch: 'changed-elsewhere' }
    Object.assign(mocks.state.workspaces[0], { workspaceAvailability: 'offline', workspaceUnavailableReason: 'workspace_path_unavailable' })
    mocks.updateConfig.mockClear()
    const result = editor.commit(1, { editId, name: 'Collection', roots: [{ selectionId: selected!.selectionId }] })
    expect(result.workspaces).toEqual([expect.objectContaining({ id: existing!.id, name: 'Owned elsewhere', branch: 'changed-elsewhere' })])
    expect(result.snapshot.collections[0].workspaceIds).toEqual([existing!.id])
    expect(result.workspaces[0]).toMatchObject({ workspaceAvailability: 'available', workspaceUnavailableReason: undefined })
    expect(mocks.updateConfig).toHaveBeenCalledOnce()
  })

  it('keeps a registration owned elsewhere when its path is selected and the collection editor is cancelled', async () => {
    const directory = temporaryRoot('existing-cancel'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const existing = await service.selectAndRegisterWorkspace(null); mocks.updateConfig.mockClear()
    const { editId } = editor.begin(1); await editor.selectPath(1, { editId }, null); editor.cancel(1, { editId })
    expect(mocks.state.workspaces).toEqual([expect.objectContaining({ id: existing!.id })]); expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('rejects an unrelated owner, raw Renderer paths and changed directory identities before persistence', async () => {
    const parent = temporaryRoot('changed-selection'), directory = path.join(parent, 'selected')
    fs.mkdirSync(directory)
    const { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const { editId } = editor.begin(1), selected = await editor.selectPath(1, { editId }, null)
    editor.begin(2)
    expect(() => editor.commit(2, { editId, name: 'Foreign', roots: [{ selectionId: selected!.selectionId }] })).toThrow('edit_unavailable')
    expect(() => editor.commit(1, { editId, name: 'Raw path', roots: [{ path: directory }] })).toThrow('field_unknown')
    fs.renameSync(directory, path.join(parent, 'original')); fs.mkdirSync(directory)
    expect(() => editor.commit(1, { editId, name: 'Changed', roots: [{ selectionId: selected!.selectionId }] })).toThrow('identity_changed')
    expect(mocks.updateConfig).not.toHaveBeenCalled(); expect(mocks.state.workspaces).toEqual([])
  })

  it('does not leak registrations on a validation or write failure, and allows retrying the same draft', async () => {
    const directory = temporaryRoot('failed-save'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const { editId } = editor.begin(1), selected = await editor.selectPath(1, { editId }, null)
    const request = { editId, name: 'Saved later', roots: [{ selectionId: selected!.selectionId }] }
    mocks.state.workspaceCollections = { schemaVersion: 2, future: 'preserve' }
    expect(() => editor.commit(1, request)).toThrow('version_unsupported'); expect(mocks.state.workspaces).toEqual([])
    mocks.state.workspaceCollections = undefined
    mocks.updateConfig.mockImplementationOnce(() => { throw new Error('write failed') })
    expect(() => editor.commit(1, request)).toThrow('write failed'); expect(mocks.state.workspaces).toEqual([])
    expect(editor.commit(1, request).workspaces).toHaveLength(1)
  })

  it('drops an in-flight native selection when its editor closes', async () => {
    const directory = temporaryRoot('closed-picker'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    let finish!: (value: { canceled: boolean; filePaths: string[] }) => void
    mocks.showOpenDialog.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const { editId } = editor.begin(1), pending = editor.selectPath(1, { editId }, null)
    editor.closeOwner(1); finish({ canceled: false, filePaths: [directory] })
    await expect(pending).resolves.toBeNull(); expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('saves a new directory memory preference with its workspace in one atomic update and creates no file', async () => {
    const directory = temporaryRoot('new-memory'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const { editId } = editor.begin(1), selected = await editor.selectPath(1, { editId }, null)
    expect(selected?.projectMemoryEnabled).toBe(true)
    editor.commit(1, { editId, name: 'Memory off', roots: [{ selectionId: selected!.selectionId, projectMemoryEnabled: false }] })
    expect(mocks.updateConfig).toHaveBeenCalledOnce()
    expect(mocks.state.projectMemoryPreferences).toEqual({ [normalizeFilesystemPathForComparison(fs.realpathSync.native(directory))]: { enabled: false } })
    expect(fs.existsSync(path.join(directory, '.hongbaoshu/memory/MEMORY.md'))).toBe(false)
  })

  it('reads existing choices, preserves unrelated preferences and does not write them on cancellation', async () => {
    const directory = temporaryRoot('retained-memory'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    const key = normalizeFilesystemPathForComparison(fs.realpathSync.native(directory))
    mocks.state.projectMemoryPreferences = { [key]: { enabled: false, future: 'keep' }, unrelated: { enabled: true } }
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const first = editor.begin(1), selected = await editor.selectPath(1, first, null)
    expect(selected?.projectMemoryEnabled).toBe(false); editor.cancel(1, first)
    expect(mocks.updateConfig).not.toHaveBeenCalled()
    const next = editor.begin(1), again = await editor.selectPath(1, next, null)
    editor.commit(1, { ...next, name: 'Memory on', roots: [{ selectionId: again!.selectionId, projectMemoryEnabled: true }] })
    expect(mocks.state.projectMemoryPreferences).toEqual({ [key]: { enabled: true, future: 'keep' }, unrelated: { enabled: true } })
  })

  it('does not commit any workspace changes when memory preference validation or worktree selection fails', async () => {
    const directory = temporaryRoot('invalid-memory'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const edit = editor.begin(1), selected = await editor.selectPath(1, edit, null)
    const request = { ...edit, name: 'Invalid', roots: [{ selectionId: selected!.selectionId, projectMemoryEnabled: false }] }
    expect(() => editor.commit(1, { ...request, roots: [{ ...request.roots[0], projectMemoryEnabled: 'false' }] })).toThrow('project_memory_enabled_invalid')
    expect(() => editor.commit(1, { ...request, worktreeMemory: [{ workspaceId: 'foreign', sessionId: 'expired', enabled: false }] })).toThrow('project_memory_worktree_selector_not_bound')
    mocks.state.projectMemoryPreferences = { [normalizeFilesystemPathForComparison(fs.realpathSync.native(directory))]: { unrecognized: true } }
    expect(() => editor.commit(1, request)).toThrow('project_memory_preference_invalid')
    expect(mocks.updateConfig).not.toHaveBeenCalled(); expect(mocks.state.workspaces).toEqual([])
  })

  it('keeps directory registration usable when memory preferences cannot be read, preserving the unknown value', async () => {
    const directory = temporaryRoot('unreadable-memory'), { service } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    mocks.state.projectMemoryPreferences = 'unrecognized'
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const edit = editor.begin(1), selected = await editor.selectPath(1, edit, null)
    expect(selected).toMatchObject({ projectMemoryError: 'project_memory_preferences_invalid' })
    expect(selected).not.toHaveProperty('projectMemoryEnabled')
    editor.commit(1, { ...edit, name: 'Independent registration', roots: [{ selectionId: selected!.selectionId }] })
    expect(mocks.state.workspaces).toHaveLength(1)
    expect(mocks.state.projectMemoryPreferences).toBe('unrecognized')
  })

  it('preserves raw legacy registrations and returns inspected Git capability without persisting presentation fields', async () => {
    const directory = temporaryRoot('git-selection'), { service, detectGitInfo, getStatus } = createRegistry(), editor = new WorkspaceCollectionEditor(service)
    detectGitInfo.mockResolvedValue({ isGitRepo: true, branch: 'feature/git' })
    getStatus.mockResolvedValue({ isGitRepo: true, branch: 'feature/git', hasChanges: true, changedFiles: 2, stagedFiles: 1, ahead: 0, behind: 0 })
    const retained = Object.assign({ id: 'legacy-hidden', name: 'Legacy', path: path.join(directory, 'hbs-workspace-files-old'), branch: 'main' }, { futureState: { retained: true } })
    mocks.state.workspaces = [retained]
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] })
    const { editId } = editor.begin(1), selected = await editor.selectPath(1, { editId }, null)
    const result = editor.commit(1, { editId, name: 'Git project', roots: [{ selectionId: selected!.selectionId }] })
    expect(result.workspaces).toEqual([expect.objectContaining({ isGitRepo: true, hasChanges: true, changedFiles: 2, stagedFiles: 1 })])
    expect(mocks.state.workspaces[0]).toEqual(retained)
    expect(mocks.state.workspaces[1]).not.toHaveProperty('isGitRepo')
  })
})

describe('workspace collection persistence', () => {
  const roots = [
    { id: 'first', name: 'First', path: 'F:/first', branch: 'main' },
    { id: 'second', name: 'Second', path: 'F:/second', branch: 'main' },
  ]

  beforeEach(() => {
    resetRegistryMocks()
  })

  it('leaves legacy single-directory registrations intact and saves ordered directory identities', () => {
    expect(readWorkspaceCollections()).toEqual({ schemaVersion: 1, collections: [] })
    const result = saveWorkspaceCollection({ name: '工作区', workspaceIds: ['second', 'first'] }, roots)
    expect(result.collections[0]).toMatchObject({ name: '工作区', workspaceIds: ['second', 'first'] })
    expect(roots[0].path).toBe('F:/first')
    expect(mocks.updateConfig).toHaveBeenCalledOnce()
  })

  it('preserves unknown fields and rejects future storage versions without replacing them', () => {
    mocks.state.workspaceCollections = { schemaVersion: 1, future: 'retain', collections: [{ id: 'project', name: 'Old', workspaceIds: ['first'], extensionData: { theme: 'x' } }] }
    expect(saveWorkspaceCollection({ id: 'project', name: 'New', workspaceIds: ['first', 'second'] }, roots)).toMatchObject({ future: 'retain', collections: [{ name: 'New', extensionData: { theme: 'x' } }] })
    mocks.state.workspaceCollections = { schemaVersion: 2, collections: [] }
    mocks.updateConfig.mockClear()
    expect(() => saveWorkspaceCollection({ name: 'New', workspaceIds: [] }, roots)).toThrow('workspace_collections_version_unsupported')
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('requires current Main registrations and refuses a root owned by another session', () => {
    expect(() => saveWorkspaceCollection({ name: 'X', workspaceIds: ['F:/arbitrary'] }, roots)).toThrow('workspace_collection_root_not_registered')
    expect(() => saveWorkspaceCollection({ name: 'X', workspaceIds: ['private'] }, [...roots, { ...roots[0], id: 'private', sessionId: 'session-a' }])).toThrow('workspace_collection_root_session_owned')
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('supports an empty workspace draft and sharing an auxiliary path between named workspaces', () => {
    saveWorkspaceCollection({ id: 'a', name: 'A', workspaceIds: ['first', 'second'] }, roots)
    saveWorkspaceCollection({ id: 'b', name: 'B', workspaceIds: ['second'] }, roots)
    const snapshot = saveWorkspaceCollection({ id: 'empty', name: 'Empty', workspaceIds: [] }, roots)
    expect(snapshot.collections).toHaveLength(3)
  })

  it('persists a workspace pin without changing its directory identities', () => {
    saveWorkspaceCollection({ id: 'a', name: 'A', workspaceIds: ['first', 'second'] }, roots)
    const snapshot = saveWorkspaceCollection({ id: 'a', name: 'A', workspaceIds: ['first', 'second'], pinned: true }, roots)
    expect(snapshot.collections[0]).toMatchObject({ pinned: true, workspaceIds: ['first', 'second'] })
    expect(readWorkspaceCollections().collections[0].pinned).toBe(true)
  })

  it('deletes a workspace collection while retaining shared directories and unrelated empty drafts', () => {
    saveWorkspaceCollection({ id: 'a', name: 'A', workspaceIds: ['first', 'second'] }, roots)
    saveWorkspaceCollection({ id: 'b', name: 'B', workspaceIds: ['second'] }, roots)
    saveWorkspaceCollection({ id: 'empty', name: 'Empty', workspaceIds: [] }, roots)

    const plan = prepareWorkspaceCollectionDeletion({ id: 'a' })
    expect(plan.candidateWorkspaceIdsToRemove).toEqual(['first'])
    expect(plan.nextCollectionsSnapshot.collections.map((entry) => entry.id)).toEqual(['b', 'empty'])

    const implicitPlan = prepareWorkspaceCollectionDeletion({ id: 'standalone' })
    expect(implicitPlan.candidateWorkspaceIdsToRemove).toEqual(['standalone'])

    const pruned = pruneWorkspaceIdsFromCollections(['second'], plan.nextCollectionsSnapshot)
    expect(pruned.collections.map((entry) => entry.id)).toEqual(['empty'])
  })
})
