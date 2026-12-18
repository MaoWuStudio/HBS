// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../../host/platform-composition'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { ManagedWorktree, WorktreeManagementSnapshot, WorktreePreferences } from '@shared/workspace/worktreeManagement'
import type { TrashItemDto, TrashListPayload, TrashListResultPayload, TrashMutationResultPayload } from '@shared/chat/workbenchProtocol'
import type { GitStatus, WorkspaceEntry } from './workspace-registry-service'
import { createSessionWorktreeCoordinates, isWorkspaceGitNotRepository, runWorkspaceGit, assertWorkspaceGitMutationConfigurationSafe, type WorkspaceGitOptions, type WorkspaceGitResult } from './workspace-git-process'
import { isWorktreePathPinnedByTaskOrService } from './task-worktree-lifecycle-service'
import { WorktreeStateStore, type ManagedWorktreeRecord, type WorktreeSnapshotRecord } from './worktree-state-store'

type Git = (cwd: string, args: string[], options?: WorkspaceGitOptions) => Promise<WorkspaceGitResult>
interface ListedWorktree { path: string; head: string; branch: string; main: boolean; locked?: string }
interface Dependencies {
  store: WorktreeStateStore
  defaultRoot: () => string
  snapshotRoot: () => string
  loadWorkspaces: () => WorkspaceEntry[]
  publishWorkspace: (workspace: WorkspaceEntry) => void
  removeWorkspace: (workspace: WorkspaceEntry) => void
  retireWorkspace: (workspace: WorkspaceEntry) => void
  workspaceBusy: (workspace: ManagedWorktreeRecord) => boolean
  acquireWorkspaceLease: (workspace: ManagedWorktreeRecord) => () => void
  openConfiguration: (filename: string) => Promise<void>
  getStatus: (directory: string) => Promise<GitStatus>
  runGit?: Git
}
const { absoluteKey: key } = workspacePlatform
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const contains = (root: string, value: string) => { const relative = path.relative(root, value); return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) }
function directory(value: string): string {
  const absolute = path.resolve(value), stat = fs.lstatSync(absolute)
  const canonical = fs.realpathSync.native(absolute)
  if (!stat.isDirectory() || stat.isSymbolicLink() || key(absolute) !== key(canonical)) throw new Error('工作树目录身份已经变化，请重新读取列表。')
  return canonical
}
function identity(value: string): string { const stat = fs.lstatSync(value, { bigint: true }); return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` }
function requireSame(value: string, expected: string): void { if (identity(directory(value)) !== expected) throw new Error('工作树目录身份已经变化，操作已停止。') }

/** Git owns branches and worktree membership. Main owns lifecycle policy and retained state. */
export class WorktreeManagementService {
  private queue: Promise<void> = Promise.resolve()
  private readonly runGit: Git
  constructor(private readonly dependencies: Dependencies) { this.runGit = dependencies.runGit ?? runWorkspaceGit }
  openConfiguration(): Promise<void> { return this.dependencies.openConfiguration(this.dependencies.store.prepareConfigurationFile()) }
  private serialize<T>(operation: () => Promise<T>): Promise<T> { const result = this.queue.then(operation, operation); this.queue = result.then(() => undefined, () => undefined); return result }
  private async git(cwd: string, args: string[], automatic = false): Promise<WorkspaceGitResult> {
    // A checkout can run for as long as the repository needs. Keep the
    // hardened environment for automatic creation and wait for the one Git run.
    const result = await this.runGit(cwd, ['--literal-pathspecs', ...args], automatic
      ? { configuration: 'registry', timeoutMs: 0 }
      : { configuration: 'user-action' })
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `Git exited with ${result.exitCode}`)
    return result
  }
  preferences(): WorktreePreferences & { resolvedRootPath: string } {
    return this.presentPreferences(this.dependencies.store.readPreferences())
  }
  private presentPreferences(saved: WorktreePreferences): WorktreePreferences & { resolvedRootPath: string } {
    const preferences: WorktreePreferences = { rootPath: saved.rootPath, fetchBeforeCreate: saved.fetchBeforeCreate, autoCleanup: saved.autoCleanup, keepCount: saved.keepCount }
    return { ...preferences, resolvedRootPath: path.resolve(preferences.rootPath ?? this.dependencies.defaultRoot()) }
  }
  setPreferences(input: Partial<WorktreePreferences>): WorktreePreferences & { resolvedRootPath: string } {
    if (input.rootPath !== undefined && input.rootPath !== null && !path.isAbsolute(input.rootPath)) throw new Error('工作树根目录需要绝对路径，留空使用默认位置。')
    if (input.keepCount !== undefined && (!Number.isSafeInteger(input.keepCount) || input.keepCount < 0)) throw new Error('保留数量需要非负整数。')
    this.dependencies.store.update((state) => ({ ...state, preferences: { ...state.preferences, ...input } }))
    return this.preferences()
  }
  private async repository(cwd: string, observe = false) {
    const source = directory(cwd)
    const listed = await this.git(source, ['worktree', 'list', '--porcelain', '-z'])
    const worktrees: ListedWorktree[] = []
    let current: Partial<ListedWorktree> = {}
    const finish = () => { if (current.path) worktrees.push({ path: path.resolve(current.path), head: current.head ?? '', branch: current.branch ?? 'HEAD', main: worktrees.length === 0, ...(current.locked ? { locked: current.locked } : {}) }); current = {} }
    for (const line of listed.stdout.split('\0')) {
      if (!line) { finish(); continue }
      if (line.startsWith('worktree ')) { finish(); current.path = line.slice(9) }
      else if (line.startsWith('HEAD ')) current.head = line.slice(5)
      else if (line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//u, '')
      else if (line === 'locked' || line.startsWith('locked ')) current.locked = line.slice(7) || 'Git worktree lock'
    }
    finish()
    const primary = worktrees[0]
    if (!primary) throw new Error('Git 没有返回工作树列表。')
    const commonRaw = (await this.git(source, ['rev-parse', '--git-common-dir'])).stdout.trim()
    const commonDirectory = directory(path.resolve(source, commonRaw))
    if (!worktrees.some((entry) => contains(entry.path, source))) throw new Error('请求的目录与 Git 工作树身份不匹配。')
    return { source, basePath: observe ? primary.path : directory(primary.path), commonDirectory, worktrees }
  }
  private entryProjection(entry: ListedWorktree, repository: Awaited<ReturnType<WorktreeManagementService['repository']>>, records: readonly ManagedWorktreeRecord[], registeredWorkspaces: readonly WorkspaceEntry[]): ManagedWorktree {
    const matches = records.filter(record => key(record.path) === key(entry.path) && key(record.commonDirectory) === key(repository.commonDirectory))
    const record = matches.length === 1 ? matches[0] : undefined
    const registered = registeredWorkspaces.find(item => key(item.path) === key(entry.path))
    return { id: record?.id ?? registered?.id ?? `git-worktree:${digest(`${repository.commonDirectory}\0${entry.path}`)}`, name: record?.name ?? registered?.name ?? path.basename(entry.path), path: entry.path, branch: entry.branch, basePath: repository.basePath, baseWorkspaceId: record?.baseWorkspaceId ?? registered?.baseWorkspaceId, sessionId: record?.sessionId ?? registered?.sessionId, main: entry.main, managed: Boolean(record), dirtyCount: null, createdAt: record?.createdAt ?? fs.statSync(entry.path).birthtimeMs, ...(entry.locked ? { locked: entry.locked } : {}) }
  }
  private async observeStatus(target: string): Promise<GitStatus> {
    try { return await this.dependencies.getStatus(target) }
    catch (error) { return { isGitRepo: true, hasChanges: false, changedFiles: 0, stagedFiles: 0, ahead: 0, behind: 0, gitStatusError: error instanceof Error ? error.message : String(error) } }
  }
  private async present(entry: ListedWorktree, repository: Awaited<ReturnType<WorktreeManagementService['repository']>>, records: readonly ManagedWorktreeRecord[], registered: readonly WorkspaceEntry[]): Promise<ManagedWorktree> {
    const target = directory(entry.path), expected = identity(target)
    const common = await this.runGit(target, ['rev-parse', '--git-common-dir'], { configuration: 'user-read' })
    if (common.exitCode !== 0 || key(directory(path.resolve(target, common.stdout.trim()))) !== key(repository.commonDirectory)) {
      throw new Error('worktree_git_entry_unavailable')
    }
    const projected = this.entryProjection(entry, repository, records, registered)
    const status = await this.observeStatus(target)
    requireSame(target, expected)
    return { ...projected, dirtyCount: status.gitStatusError || status.workspaceAvailability === 'offline' ? null : status.changedFiles }
  }
  async list(workspacePath: string): Promise<WorktreeManagementSnapshot> {
    const source = directory(workspacePath)
    const probe = await this.runGit(source, ['rev-parse', '--git-dir'], { configuration: 'user-action', sourceEnvironment: { ...process.env, LC_ALL: 'C', LANG: 'C' } })
    const metadataIssues: string[] = []
    const snapshot: Omit<WorktreeManagementSnapshot, 'isGitRepo' | 'worktrees'> = { metadataIssues }
    let records: ManagedWorktreeRecord[] = [], registered: WorkspaceEntry[] = []
    try {
      const observed = this.dependencies.store.observe()
      records = observed.state.worktrees
      metadataIssues.push(...observed.metadataIssues)
      if (!observed.metadataIssues.includes('worktree_preferences_invalid')) {
        const { resolvedRootPath, ...preferences } = this.presentPreferences(observed.state.preferences)
        Object.assign(snapshot, { preferences, resolvedRootPath })
      }
    } catch (error) { metadataIssues.push(error instanceof Error ? error.message : String(error)) }
    // An ordinary folder is a valid workspace. Other failures (configuration, access, missing Git)
    // still surface as errors instead of being mistaken for an empty repository.
    if (probe.exitCode !== 0) {
      if (isWorkspaceGitNotRepository(probe)) return { ...snapshot, isGitRepo: false, worktrees: [] }
      throw new Error(probe.stderr.trim() || probe.stdout.trim() || `Git exited with ${probe.exitCode}`)
    }
    try { registered = this.dependencies.loadWorkspaces() }
    catch { metadataIssues.push('worktree_workspace_registry_unavailable') }
    const repository = await this.repository(source, true)
    const results = await Promise.allSettled(repository.worktrees.map(entry => this.present(entry, repository, records, registered)))
    if (results.some(result => result.status === 'rejected')) metadataIssues.push('worktree_git_entry_unavailable')
    return { ...snapshot, isGitRepo: true, worktrees: results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []) }
  }
  private remember(record: ManagedWorktreeRecord): void {
    this.dependencies.store.assertWorktreeTarget(record)
    this.dependencies.store.update((state) => { const previous = state.worktrees.find((entry) => entry.id === record.id); return { ...state, worktrees: [...state.worktrees.filter((entry) => entry.id !== record.id), { ...previous, ...record, createdAt: previous?.createdAt ?? record.createdAt }] } })
    this.dependencies.publishWorkspace(record)
  }
  private async creationBase(repository: Awaited<ReturnType<WorktreeManagementService['repository']>>, baseRef: string): Promise<string> {
    let selectedRef = baseRef
    if (this.preferences().fetchBeforeCreate) {
      await this.git(repository.source, ['fetch'])
      const reference = await this.runGit(repository.source, ['rev-parse', '--symbolic-full-name', baseRef], { configuration: 'user-action' })
      if (reference.exitCode === 0 && reference.stdout.trim().startsWith('refs/heads/')) {
        const branch = reference.stdout.trim().slice('refs/heads/'.length)
        const upstream = await this.runGit(repository.source, ['rev-parse', '--symbolic-full-name', `${branch}@{upstream}`], { configuration: 'user-action' })
        // Explicit commits/tags and local branches without an upstream remain valid Git starting points.
        if (upstream.exitCode === 0 && upstream.stdout.trim()) selectedRef = upstream.stdout.trim()
      }
    }
    // HEAD and relative revisions belong to the selected worktree, while worktree add runs in the primary checkout.
    return (await this.git(repository.source, ['rev-parse', '--verify', '--end-of-options', `${selectedRef}^{commit}`])).stdout.trim()
  }
  async create(workspacePath: string, branch: string, baseRef = 'HEAD'): Promise<ManagedWorktree> {
    return this.serialize(async () => {
      const repository = await this.repository(workspacePath)
      await this.git(repository.basePath, ['check-ref-format', '--branch', branch])
      const root = this.preferences().resolvedRootPath
      fs.mkdirSync(root, { recursive: true }); directory(root)
      const target = path.join(root, `${path.basename(repository.basePath)}-${digest(repository.commonDirectory).slice(0, 12)}`, `manual-${randomUUID()}`)
      const id = `worktree:${randomUUID()}`
      this.dependencies.store.assertWorktreeTarget({ id, path: target, commonDirectory: repository.commonDirectory })
      const baseWorkspaceId = this.dependencies.loadWorkspaces().find((entry) => key(entry.path) === key(workspacePath))?.id ?? null
      const base = await this.creationBase(repository, baseRef)
      fs.mkdirSync(path.dirname(target), { recursive: true }); directory(path.dirname(target))
      const branchExists = await this.runGit(repository.basePath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { configuration: 'user-action' })
      if (branchExists.exitCode !== 0 && branchExists.exitCode !== 1) throw new Error(branchExists.stderr.trim() || 'worktree_branch_unavailable')
      await this.git(repository.basePath, branchExists.exitCode === 0 ? ['worktree', 'add', target, branch] : ['worktree', 'add', '-b', branch, target, base])
      const canonical = directory(target)
      const current = await this.repository(canonical)
      const entry = current.worktrees.find(entry => key(entry.path) === key(canonical))
      if (!entry || entry.branch !== branch || key(current.commonDirectory) !== key(repository.commonDirectory)) throw new Error('worktree_created_identity_unavailable')
      const record: ManagedWorktreeRecord = { id, name: `${path.basename(repository.basePath)} · ${branch}`, path: canonical, branch, kind: 'worktree', basePath: repository.basePath, baseWorkspaceId, commonDirectory: repository.commonDirectory, createdAt: Date.now() }
      this.remember(record)
      await this.cleanup(id)
      const status = await this.observeStatus(canonical)
      return { ...this.entryProjection(entry, repository, [record], []), dirtyCount: status.gitStatusError ? null : status.changedFiles }
    })
  }
  async ensureSessionWorktree(folderPath: string, sessionId: string, workspaceId?: string | null): Promise<{ created: boolean; workspace: WorkspaceEntry & GitStatus }> {
    return this.serialize(async () => {
      const repository = await this.repository(folderPath)
      const coordinates = createSessionWorktreeCoordinates({ repositoryIdentityPath: repository.commonDirectory, repoName: path.basename(repository.basePath), sessionId, baseWorkspaceId: workspaceId })
      const owned = this.dependencies.store.read().worktrees.filter((entry) => entry.sessionId === sessionId && key(entry.commonDirectory) === key(repository.commonDirectory))
      if (owned.length > 1) throw new Error('managed_worktree_identity_conflict')
      const previous = owned[0]
      const registered = this.dependencies.loadWorkspaces().find((entry) => entry.kind === 'worktree' && entry.sessionId === sessionId && entry.basePath && key(entry.basePath) === key(repository.basePath))
      const live = (candidate: string | undefined): candidate is string => Boolean(candidate && fs.existsSync(candidate)
        && repository.worktrees.some(entry => key(entry.path) === key(candidate)))
      let existing = [previous?.path, registered?.path].find(live)
      let target = existing
      if (!target) {
        const next = path.join(this.preferences().resolvedRootPath, coordinates.repositoryDirectoryName, coordinates.sessionDirectoryName)
        let oldDefault: string | undefined
        try { oldDefault = path.join(this.dependencies.defaultRoot(), coordinates.repositoryDirectoryName, coordinates.sessionDirectoryName) }
        catch { /* A configured root does not depend on the legacy default location. */ }
        existing = [oldDefault, next].find(live)
        target = existing ?? next
      }
      const id = previous?.id ?? registered?.id ?? coordinates.workspaceId
      this.dependencies.store.assertWorktreeTarget({ id, path: target, commonDirectory: repository.commonDirectory, sessionId })
      let created = false
      if (!existing) {
        fs.mkdirSync(path.dirname(target), { recursive: true }); directory(path.dirname(target))
        await assertWorkspaceGitMutationConfigurationSafe((cwd, args) => this.runGit(cwd, args), repository.basePath)
        const base = await this.creationBase(repository, 'HEAD')
        const branchExists = await this.runGit(repository.basePath, ['show-ref', '--verify', '--quiet', `refs/heads/${coordinates.branch}`])
        if (branchExists.exitCode !== 0 && branchExists.exitCode !== 1) throw new Error(branchExists.stderr.trim() || 'worktree_branch_unavailable')
        await this.git(repository.basePath, branchExists.exitCode === 0 ? ['worktree', 'add', target, coordinates.branch] : ['worktree', 'add', '-b', coordinates.branch, target, base], true)
        created = true
      }
      const canonical = directory(target)
      const currentRepository = await this.repository(canonical)
      if (key(currentRepository.commonDirectory) !== key(repository.commonDirectory)) throw new Error('工作树仓库身份不匹配。')
      const current = currentRepository.worktrees.find((entry) => key(entry.path) === key(canonical))
      if (!current || current.main || !previous && !registered && current.branch !== coordinates.branch) throw new Error('工作树目录已被其他分支占用。')
      const record: ManagedWorktreeRecord = { ...previous, id, name: `${path.basename(repository.basePath)} · worktree`, path: canonical, branch: current.branch, kind: 'worktree', basePath: repository.basePath, baseWorkspaceId: workspaceId ?? previous?.baseWorkspaceId ?? null, sessionId, commonDirectory: repository.commonDirectory, createdAt: previous?.createdAt ?? Date.now() }
      this.remember(record)
      if (created) await this.cleanup(record.id)
      return { created, workspace: { ...record, ...await this.observeStatus(canonical) } }
    })
  }
  private async cleanup(keepId: string): Promise<void> {
    let preferences: WorktreePreferences
    let records: ManagedWorktreeRecord[]
    try {
      preferences = this.dependencies.store.readPreferences()
      if (!preferences.autoCleanup) return
      records = this.dependencies.store.read().worktrees.filter((entry) => fs.existsSync(entry.path)).sort((left, right) => left.createdAt - right.createdAt)
    } catch (error) { console.warn('[Worktrees] Automatic cleanup is unavailable:', error); return }
    let excess = records.length - preferences.keepCount
    for (const record of records) {
      if (excess <= 0) break
      if (record.id === keepId || this.dependencies.workspaceBusy(record) || isWorktreePathPinnedByTaskOrService(record.path)) continue
      try { await this.removeRecord(record); excess -= 1 }
      catch (failure) { console.warn('[Worktrees] Automatic cleanup retained a worktree:', record.path, failure) }
    }
  }
  async remove(workspacePath: string, worktreeId: string): Promise<TrashListResultPayload> {
    return this.serialize(async () => {
      const repository = await this.repository(workspacePath)
      const { worktrees } = this.dependencies.store.read(), registered = this.dependencies.loadWorkspaces()
      const listed = repository.worktrees.flatMap(entry => {
        try { directory(entry.path); return [this.entryProjection(entry, repository, worktrees, registered)] }
        catch { return [] }
      }).filter(entry => entry.id === worktreeId)
      if (listed.length !== 1 || listed[0].main) throw new Error('主工作区不能移除，或工作树身份不可用。')
      const [entry] = listed
      const existing = worktrees.find(record => record.id === entry.id)
      const record: ManagedWorktreeRecord = { ...existing, id: entry.id, name: entry.name, path: entry.path, branch: entry.branch, kind: 'worktree', basePath: entry.basePath, baseWorkspaceId: entry.baseWorkspaceId, sessionId: entry.sessionId, commonDirectory: repository.commonDirectory, createdAt: entry.createdAt }
      await this.removeRecord(record)
      return this.listTrash()
    })
  }
  private async removeRecord(record: ManagedWorktreeRecord): Promise<void> {
    if (this.dependencies.workspaceBusy(record)) throw new Error('该工作树仍有会话或终端在运行，请先停止相关任务。')
    const release = this.dependencies.acquireWorkspaceLease(record)
    try { await this.removeLeasedRecord(record) } finally { release() }
  }
  private async removeLeasedRecord(record: ManagedWorktreeRecord): Promise<void> {
    const repository = await this.repository(record.path)
    const entry = repository.worktrees.find((entry) => key(entry.path) === key(record.path))
    if (!entry || entry.main || entry.locked || key(repository.commonDirectory) !== key(record.commonDirectory)) throw new Error('工作树不能移除：主工作区、锁定状态或仓库身份已变化。')
    this.dependencies.store.assertWorktreeTarget(record, true)
    const root = directory(record.path), expected = identity(root)
    requireSame(root, expected)
    this.dependencies.retireWorkspace(record)
    await this.git(repository.basePath, ['worktree', 'remove', '--force', root])
    this.dependencies.store.assertWorktreeTarget(record)
    this.dependencies.store.update((state) => ({ ...state, worktrees: state.worktrees.filter((entry) => entry.id !== record.id) }))
    this.dependencies.removeWorkspace(record)
  }
  listTrash(input?: TrashListPayload): TrashListResultPayload {
    const { state, metadataIssues } = this.dependencies.store.observe()
    const items: TrashItemDto[] = state.snapshots.filter((snapshot) => !input?.projectPath || key(snapshot.workspace.basePath) === key(input.projectPath)).map((snapshot) => ({ id: `worktree-snapshot:${snapshot.id}`, entityId: snapshot.id, kind: 'worktree', title: snapshot.workspace.name, deletedAt: snapshot.deletedAt, projectPath: snapshot.workspace.basePath, status: snapshot.state, recordAvailable: fs.existsSync(snapshot.directory), summary: `${snapshot.workspace.path} · 分支 ${snapshot.workspace.branch} 保留`, metadata: { workspacePath: snapshot.workspace.path, branch: snapshot.workspace.branch, sessionId: snapshot.workspace.sessionId } }))
    return { items: items.sort((left, right) => right.deletedAt.localeCompare(left.deletedAt)),
      ...(metadataIssues.includes('worktree_snapshot_invalid') ? { sourceIssues: [{ kind: 'worktree', message: 'worktree_snapshot_invalid' }] } : {}),
    }
  }
  private snapshot(id: string): WorktreeSnapshotRecord { const value = this.dependencies.store.read().snapshots.find((entry) => entry.id === id.replace(/^worktree-snapshot:/u, '')); if (!value) throw new Error('工作树快照不存在。'); if (key(value.directory) !== key(path.join(this.dependencies.snapshotRoot(), value.id))) throw new Error('工作树快照路径无效。'); directory(value.directory); return value }
  private async restoreObjects(snapshot: WorktreeSnapshotRecord, basePath: string, commonDirectory: string): Promise<() => Promise<void>> {
    if (!snapshot.objectPacks?.length) return async () => undefined
    const packDirectory = path.join(directory(path.join(commonDirectory, 'objects')), 'pack')
    fs.mkdirSync(packDirectory, { recursive: true }); directory(packDirectory)
    const expected = identity(packDirectory)
    const ownedKeepFiles: string[] = []
    const release = async () => { for (const filename of ownedKeepFiles) await fs.promises.rm(filename, { force: true }) }
    const verify = async (filename: string) => {
      const result = await this.runGit(basePath, ['index-pack', '--verify', filename], { configuration: 'user-action', timeoutMs: 0 })
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || 'Git 对象快照无法校验，快照仍保留。')
    }
    try {
      for (const hash of snapshot.objectPacks) {
        const sourceBase = path.join(snapshot.directory, 'git-objects', `pack-${hash}`), targetBase = path.join(packDirectory, `pack-${hash}`)
        // As with Git fetch, a temporary keep protects imported objects until HEAD and index own them.
        requireSame(packDirectory, expected)
        try { await fs.promises.writeFile(`${targetBase}.keep`, `HBS worktree restore ${snapshot.id}\n`, { flag: 'wx' }); ownedKeepFiles.push(`${targetBase}.keep`) }
        catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure }
        if (fs.existsSync(`${targetBase}.pack`) && fs.existsSync(`${targetBase}.idx`)) { await verify(`${targetBase}.pack`); continue }
        await verify(`${sourceBase}.pack`)
        // Git discovers the content-addressed pack only after its index is installed.
        for (const extension of ['pack', 'idx']) {
          if (fs.existsSync(`${targetBase}.${extension}`)) continue
          const temporary = path.join(packDirectory, `.hbs-worktree-${randomUUID()}.tmp`)
          try {
            await fs.promises.copyFile(`${sourceBase}.${extension}`, temporary)
            requireSame(packDirectory, expected)
            await fs.promises.rename(temporary, `${targetBase}.${extension}`)
          } finally { await fs.promises.rm(temporary, { force: true }) }
        }
        await verify(`${targetBase}.pack`)
      }
      return release
    } catch (failure) { await release(); throw failure }
  }
  async restore(id: string): Promise<TrashMutationResultPayload> {
    return this.serialize(async () => {
      const snapshot = this.snapshot(id), target = snapshot.workspace.path
      this.dependencies.store.assertWorktreeTarget(snapshot.workspace)
      if (fs.existsSync(target)) throw new Error('原工作树路径已经存在，未覆盖现有文件。请先移动该目录后再恢复。')
      const sourceFiles = directory(path.join(snapshot.directory, 'files'))
      const administrative = directory(path.join(snapshot.directory, 'git-metadata'))
      const snapshotIdentity = identity(snapshot.directory), filesIdentity = identity(sourceFiles), adminIdentity = identity(administrative)
      const repository = await this.repository(snapshot.workspace.basePath)
      if (key(repository.commonDirectory) !== key(snapshot.workspace.commonDirectory)) throw new Error('原仓库身份已变化，快照仍保留在回收站。')
      const releaseObjects = await this.restoreObjects(snapshot, repository.basePath, repository.commonDirectory)
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true }); directory(path.dirname(target))
        const branch = snapshot.workspace.branch
        const reference = branch === 'HEAD' ? null : await this.runGit(repository.basePath, ['rev-parse', '--verify', `refs/heads/${branch}`], { configuration: 'user-action' })
        const attachBranch = reference?.exitCode === 0 && reference.stdout.trim() === snapshot.head && !repository.worktrees.some((entry) => entry.branch === branch)
        requireSame(sourceFiles, filesIdentity); requireSame(administrative, adminIdentity)
        if (JSON.stringify(this.snapshot(id)) !== JSON.stringify(snapshot)) throw new Error('worktree_snapshot_identity_conflict')
        this.dependencies.store.assertWorktreeTarget(snapshot.workspace)
        await this.git(repository.basePath, ['worktree', 'add', '--no-checkout', ...(attachBranch ? [] : ['--detach']), target, attachBranch ? branch : snapshot.head])
        const canonical = directory(target), expected = identity(canonical)
        const gitDirectory = directory((await this.git(target, ['rev-parse', '--absolute-git-dir'])).stdout.trim())
        requireSame(sourceFiles, filesIdentity); requireSame(administrative, adminIdentity)
        await fs.promises.cp(sourceFiles, canonical, { recursive: true, dereference: false, verbatimSymlinks: true, force: true })
        await fs.promises.cp(administrative, gitDirectory, { recursive: true, dereference: false, verbatimSymlinks: true, force: true, filter: (source) => !['HEAD', 'gitdir', 'commondir', 'locked'].includes(path.relative(administrative, source)) })
        requireSame(canonical, expected)
        await this.git(repository.basePath, ['worktree', 'repair', canonical])
        const record: ManagedWorktreeRecord = { ...snapshot.workspace, path: canonical, branch: attachBranch ? branch : 'HEAD' }
        this.remember(record)
        requireSame(snapshot.directory, snapshotIdentity)
        await this.discardSnapshot(snapshot)
        return { item: null, items: this.listTrash().items }
      } finally { await releaseObjects() }
    })
  }
  async deleteSnapshot(id: string): Promise<TrashMutationResultPayload> {
    return this.serialize(async () => {
      const snapshot = this.snapshot(id)
      await this.discardSnapshot(snapshot)
      return { item: null, items: this.listTrash().items }
    })
  }
  private async discardSnapshot(snapshot: WorktreeSnapshotRecord): Promise<void> {
    const unchanged = (current: WorktreeSnapshotRecord | undefined) => JSON.stringify(current) === JSON.stringify(snapshot)
    if (!unchanged(this.snapshot(snapshot.id))) throw new Error('worktree_snapshot_identity_conflict')
    await fs.promises.rm(directory(snapshot.directory), { recursive: true, force: true })
    this.dependencies.store.update((state) => {
      if (!unchanged(state.snapshots.find(entry => entry.id === snapshot.id))) throw new Error('worktree_snapshot_identity_conflict')
      return { ...state, snapshots: state.snapshots.filter(entry => entry.id !== snapshot.id) }
    })
  }
}
