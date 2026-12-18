// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import { isUntrackedWorkspaceGeneratedFile } from '../sidecars/workspace-generated-files'
import { randomUUID } from 'node:crypto'
import type { WorkspaceGitCommitRequest, WorkspaceGitReviewFile, WorkspaceGitReviewMutationRequest, WorkspaceGitReviewMutationResult, WorkspaceGitReviewSnapshot, WorkspaceGitSummary, WorkspaceGitSyncInput, WorkspaceGitSyncResult } from '@shared/workspace/workspaceGitReview'
import { WORKSPACE_NOT_A_GIT_REPOSITORY } from '@shared/workspace/workspaceGitReview'
import { isWorkspaceGitNotRepository, runWorkspaceGit, type WorkspaceGitOptions, type WorkspaceGitResult } from '../registry/workspace-git-process'
import { createBinaryUntrackedGitDiff, createUntrackedGitDiff, describeGitReviewPart, gitReviewDigest, MAX_GIT_REVIEW_INLINE_BUFFER_BYTES, sampleOversizedGitFileDigest, splitWorkspaceGitDiff } from './workspace-git-review-patch'
import { runAgentLifecycleHooks } from '../../harness/hooks/agent-hook-runtime'
import { WorkspaceGitSyncService, redactGitRemoteText } from './workspace-git-sync'

type GitRunner = (cwd: string, args: string[], options?: WorkspaceGitOptions) => Promise<WorkspaceGitResult>
type WorkspaceGitCommitMessageGenerator = (snapshot: WorkspaceGitReviewSnapshot) => Promise<string>

export interface WorkspaceGitDiscardRecovery {
  finish(): Promise<string | null> | string | null
}

export interface WorkspaceGitReviewAccess {
  signal?: AbortSignal
  sessionId?: string
  /** Pull/continue/abort can update the whole repository, including files outside a selected subdirectory. */
  authorizeRepository?: (repositoryPath: string) => void
  /** Main revalidates each displayed path in the selected workspace authority. */
  authorizePath?: (relativePath: string, mode: 'read' | 'write') => void
  beforeDiscard?: (relativePath: string, expectedFingerprint: string | null) => Promise<WorkspaceGitDiscardRecovery>
  removeUntrackedFile?: (relativePath: string) => Promise<void>
  replaceWorkingFile?: (relativePath: string, bytes: Buffer) => Promise<void>
}

interface RepositoryScope { root: string; prefix: string; indexPath: string }
interface ChangedFile { repoPath: string; path: string; indexStatus: string; worktreeStatus: string; untracked: boolean; status: WorkspaceGitReviewFile['status']; unmerged: boolean }

function inScope(repoPath: string, scope: RepositoryScope): boolean {
  return !scope.prefix || repoPath.startsWith(`${scope.prefix}/`)
}
function toRepoPath(relativePath: string, scope: RepositoryScope): string {
  return scope.prefix ? `${scope.prefix}/${relativePath}` : relativePath
}
function pathspec(paths: string[]): string { return paths.map((entry) => `${entry}\0`).join('') }
function failureMessage(error: unknown): string { return redactGitRemoteText(error instanceof Error ? error.message : String(error)) }

/** Git's index owns acceptance. The UI never keeps a second accepted-hunk list. */
export class WorkspaceGitReviewService {
  constructor(
    private readonly runGit: GitRunner = runWorkspaceGit,
    readonly maxInlineFileBytes: number = MAX_GIT_REVIEW_INLINE_BUFFER_BYTES,
  ) {}

  private async readWorktreeFileEntry(absolutePath: string): Promise<{
    readonly fingerprint: string | null
    readonly inlineBytes: Buffer | null
    readonly oversized: boolean
  }> {
    try {
      const stat = await fs.lstat(absolutePath)
      if (stat.isSymbolicLink()) {
        const bytes = Buffer.from(await fs.readlink(absolutePath))
        return { fingerprint: gitReviewDigest(bytes), inlineBytes: bytes, oversized: false }
      }
      if (!stat.isFile()) {
        const bytes = Buffer.from(`directory:${stat.mtimeMs}`)
        return { fingerprint: gitReviewDigest(bytes), inlineBytes: bytes, oversized: false }
      }
      if (stat.size > this.maxInlineFileBytes) {
        const fingerprint = await sampleOversizedGitFileDigest(absolutePath, stat.size, stat.mtimeMs)
        return { fingerprint, inlineBytes: null, oversized: true }
      }
      try {
        const bytes = await fs.readFile(absolutePath)
        return { fingerprint: gitReviewDigest(bytes), inlineBytes: bytes, oversized: false }
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === 'ERR_FS_FILE_TOO_LARGE') {
          const fingerprint = await sampleOversizedGitFileDigest(absolutePath, stat.size, stat.mtimeMs)
          return { fingerprint, inlineBytes: null, oversized: true }
        }
        throw readError
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { fingerprint: null, inlineBytes: null, oversized: false }
      }
      throw error
    }
  }

  async getSyncState(workspacePath: string, access: WorkspaceGitReviewAccess = {}) {
    const scope = await this.scope(workspacePath)
    const state = await new WorkspaceGitSyncService(this.runGit).read(workspacePath, scope.root)
    for (const file of state.conflicts) access.authorizePath?.(file, 'read')
    return state
  }

  async synchronize(workspacePath: string, request: WorkspaceGitSyncInput, access: WorkspaceGitReviewAccess = {}): Promise<WorkspaceGitSyncResult> {
    const sync = new WorkspaceGitSyncService(this.runGit)
    let failure: unknown, remoteReadable: boolean | undefined, completedAction: WorkspaceGitSyncInput['action'] | undefined
    let pushOutcome: WorkspaceGitReviewMutationResult['pushOutcome']
    try {
      const scope = await this.scope(workspacePath)
      await this.verify(workspacePath, scope, request.expectedRevision, access)
      const state = await sync.read(workspacePath, scope.root)
      if (state.revision !== request.expectedSyncRevision) throw new Error('分支、远端或同步状态已变化，请刷新后重试。')
      if (request.action !== 'check-remote') access.authorizeRepository?.(scope.root)
      const execution = await sync.execute(scope.root, state, request)
      if (execution) {
        pushOutcome = execution.outcome
        if (execution.error) throw new Error(execution.error)
      }
      completedAction = request.action
      if (request.action === 'check-remote') remoteReadable = true
    } catch (error) { failure = new Error(redactGitRemoteText(failureMessage(error))) }
    const result = await this.result(workspacePath, access, failure, pushOutcome ? { pushOutcome, pushed: pushOutcome.remote === 'succeeded' } : {})
    try { return { ...result, syncState: await this.getSyncState(workspacePath, access), completedAction, ...(remoteReadable ? { remoteReadable } : {}) } }
    catch (error) { return { ...result, ok: false, syncState: null, completedAction, error: [result.error, redactGitRemoteText(failureMessage(error))].filter(Boolean).join('\n') } }
  }

  private async git(root: string, args: string[], options: WorkspaceGitOptions = {}): Promise<WorkspaceGitResult> {
    const result = await this.runGit(root, ['--literal-pathspecs', ...args], { configuration: 'user-action', ...options })
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `Git exited with code ${result.exitCode}`)
    return result
  }

  private async scope(workspacePath: string): Promise<RepositoryScope> {
    // An ordinary folder used as a workspace is a supported setup, so "not a
    // repository" must reach the caller as a recognisable case rather than as
    // Git's own localized prose.
    const toplevel = await this.runGit(workspacePath, ['--literal-pathspecs', 'rev-parse', '--show-toplevel'], { configuration: 'user-action' })
    if (isWorkspaceGitNotRepository(toplevel)) throw new Error(WORKSPACE_NOT_A_GIT_REPOSITORY)
    if (toplevel.exitCode !== 0) throw new Error(toplevel.stderr.trim() || toplevel.stdout.trim() || `Git exited with code ${toplevel.exitCode}`)
    const root = toplevel.stdout.trim()
    const index = (await this.git(root, ['rev-parse', '--git-path', 'index'])).stdout.trim()
    return { root, prefix: path.relative(root, workspacePath).replace(/\\/gu, '/'), indexPath: path.resolve(root, index) }
  }

  private async changedFiles(scope: RepositoryScope, access: WorkspaceGitReviewAccess, indexFile?: string): Promise<ChangedFile[]> {
    const status = await this.git(scope.root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', scope.prefix || '.'], { indexFile, configuration: 'user-read' })
    const statuses = new Map<string, { indexStatus: string; worktreeStatus: string; untracked: boolean }>()
    for (const record of status.stdout.split('\0').filter(Boolean)) {
      const previous = statuses.get(record.slice(3))
      statuses.set(record.slice(3), {
        indexStatus: record.startsWith('??') ? previous?.indexStatus ?? ' ' : record[0],
        worktreeStatus: record.startsWith('??') ? '?' : previous?.worktreeStatus === '?' ? '?' : record[1],
        untracked: record.startsWith('??') || previous?.untracked === true,
      })
    }
    const result: ChangedFile[] = []
    for (const [repoPath, { indexStatus, worktreeStatus, untracked }] of statuses) {
      const relativePath = scope.prefix ? repoPath.slice(scope.prefix.length + 1) : repoPath
      // Recovery payloads are generated by HBS; tracked user files remain visible.
      if (untracked && indexStatus === ' ' && isUntrackedWorkspaceGeneratedFile(relativePath)) continue
      access.authorizePath?.(relativePath, 'read')
      result.push({ repoPath, path: relativePath, indexStatus, worktreeStatus, untracked, status: untracked || indexStatus === 'A' ? 'added' : worktreeStatus === 'D' || indexStatus === 'D' ? 'deleted' : 'modified', unmerged: ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(`${indexStatus}${worktreeStatus}`) })
    }
    return result
  }

  async getSummary(workspacePath: string, access: WorkspaceGitReviewAccess = {}): Promise<WorkspaceGitSummary> {
    const scope = await this.scope(workspacePath)
    const branch = await this.readBranch(scope.root)
    const files = await this.changedFiles(scope, access)
    return { workspacePath, repositoryPath: scope.root, branch, files: files.map(({ path, status, indexStatus, worktreeStatus }) => ({ path, status, indexStatus, worktreeStatus })) }
  }

  private async readBranch(root: string): Promise<string | null> {
    const result = await this.runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { configuration: 'user-action' })
    if (result.exitCode === 1) return null // Detached HEAD is a valid repository state.
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `Git exited with code ${result.exitCode}`)
    return result.stdout.trim()
  }

  private async read(workspacePath: string, scope: RepositoryScope, access: WorkspaceGitReviewAccess, indexFile?: string): Promise<WorkspaceGitReviewSnapshot> {
    const options: WorkspaceGitOptions = { indexFile, configuration: 'user-read' }
    const headResult = await this.runGit(scope.root, ['rev-parse', '--verify', 'HEAD'], { configuration: 'user-action', ...options })
    const head = headResult.exitCode === 0 ? headResult.stdout.trim() : null
    const branch = await this.readBranch(scope.root)
    const configuration = await this.runGit(scope.root, ['config', '--null', '--get-regexp', '^(remote\\..*|branch\\..*|push\\..*|url\\..*)$'], { configuration: 'user-action' })
    if (configuration.exitCode !== 0 && configuration.exitCode !== 1) throw new Error(failureMessage(configuration.stderr || configuration.stdout))
    const statuses = await this.changedFiles(scope, access, indexFile)
    const readParts = async (staged: boolean) => {
      if (!statuses.some((file) => !file.unmerged && (staged ? file.indexStatus !== ' ' : !file.untracked && file.worktreeStatus !== ' '))) return new Map<string, string>()
      const result = await this.git(scope.root, ['diff', ...(staged ? ['--cached'] : []), '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=u', '--unified=3', '--', scope.prefix || '.'], options)
      return splitWorkspaceGitDiff(result.stdout)
    }
    const [stagedParts, unstagedParts] = await Promise.all([readParts(true), readParts(false)])
    const files: WorkspaceGitReviewFile[] = [], fingerprints: string[] = []
    for (const { repoPath, path: relativePath, indexStatus, worktreeStatus, untracked, unmerged, status } of statuses) {
      const absolute = path.join(workspacePath, relativePath)
      const entry = await this.readWorktreeFileEntry(absolute)
      fingerprints.push(`${relativePath}\0${entry.fingerprint ?? 'missing'}`)
      // Combined/unmerged patches retain Git's per-file output instead of being split as ordinary patches.
      const staged = indexStatus !== ' ' ? describeGitReviewPart(unmerged || !stagedParts.has(repoPath) ? (await this.git(scope.root, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', '--', repoPath], options)).stdout : stagedParts.get(repoPath)!) : null
      const unstaged = worktreeStatus !== ' '
        ? describeGitReviewPart(untracked && entry.oversized
          ? createBinaryUntrackedGitDiff(repoPath)
          : untracked && entry.inlineBytes
            ? createUntrackedGitDiff(repoPath, entry.inlineBytes)
            : unmerged || !unstagedParts.has(repoPath) ? (await this.git(scope.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', '--', repoPath], options)).stdout : unstagedParts.get(repoPath)!)
        : null
      files.push({ path: relativePath, indexStatus, worktreeStatus, worktreeFingerprint: entry.fingerprint, staged, unstaged, status })
    }
    const stagedPaths = (await this.git(scope.root, ['diff', '--cached', '--name-only', '-z', '--no-renames'], options)).stdout.split('\0').filter(Boolean)
    return {
      // A reviewed selection also belongs to a branch and its configured push destination.
      // Configuration is hashed only: credential-bearing remote URLs never leave the Host.
      revision: gitReviewDigest(JSON.stringify({ head, branch, configuration: configuration.stdout, files, fingerprints })),
      workspacePath, repositoryPath: scope.root, head, branch, files,
      outsideWorkspaceStagedFiles: stagedPaths.filter((entry) => !inScope(entry, scope)).length,
    }
  }

  async getSnapshot(workspacePath: string, access: WorkspaceGitReviewAccess = {}): Promise<WorkspaceGitReviewSnapshot> {
    return this.read(workspacePath, await this.scope(workspacePath), access)
  }

  private async withIndex<T>(scope: RepositoryScope, operation: (indexFile: string, publish: () => Promise<void>) => Promise<T>): Promise<T> {
    const lockPath = `${scope.indexPath}.lock`
    let lock
    try { lock = await fs.open(lockPath, 'wx') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Git 暂存区正在被其他操作使用，请等待该操作结束后重试。')
      throw error
    }
    const indexFile = path.join(path.dirname(scope.indexPath), `hbs-review-index-${randomUUID()}`)
    try {
      try { await fs.copyFile(scope.indexPath, indexFile) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        await this.git(scope.root, ['read-tree', '--empty'], { indexFile })
      }
      return await operation(indexFile, () => fs.rename(indexFile, scope.indexPath))
    } finally {
      await lock.close()
      await fs.rm(lockPath, { force: true })
      await fs.rm(indexFile, { force: true })
      await fs.rm(`${indexFile}.lock`, { force: true })
    }
  }

  private async verify(workspacePath: string, scope: RepositoryScope, revision: string, access: WorkspaceGitReviewAccess, indexFile?: string) {
    const snapshot = await this.read(workspacePath, scope, access, indexFile)
    if (snapshot.revision !== revision) throw new Error('变更已在其他位置更新，请刷新并重新选择要处理的内容。')
    return snapshot
  }

  private async result(workspacePath: string, access: WorkspaceGitReviewAccess, error?: unknown, extra: Partial<WorkspaceGitReviewMutationResult> = {}): Promise<WorkspaceGitReviewMutationResult> {
    try { return { ok: error === undefined, snapshot: await this.getSnapshot(workspacePath, access), ...(error === undefined ? {} : { error: failureMessage(error) }), ...extra } }
    catch (readError) { return { ok: false, snapshot: null, error: [error === undefined ? '' : failureMessage(error), `无法刷新 Git 状态：${failureMessage(readError)}`].filter(Boolean).join('\n'), ...extra } }
  }

  private async discardFromIndex(workspacePath: string, scope: RepositoryScope, file: WorkspaceGitReviewFile, indexFile: string, access: WorkspaceGitReviewAccess): Promise<string | null> {
    const repoPath = toRepoPath(file.path, scope)
    const entry = (await this.git(scope.root, ['ls-files', '--stage', '--', repoPath], { indexFile })).stdout
    const desired = entry ? await this.git(scope.root, ['cat-file', '--filters', `:${repoPath}`], { indexFile }) : null
    const recovery = await access.beforeDiscard?.(file.path, file.worktreeFingerprint)
    const currentEntry = await this.readWorktreeFileEntry(path.join(workspacePath, file.path))
    if (currentEntry.fingerprint !== file.worktreeFingerprint) throw new Error('文件已在其他位置更新，未丢弃新的修改。')
    if (!desired) {
      if (access.removeUntrackedFile) await access.removeUntrackedFile(file.path)
      else await fs.unlink(path.join(workspacePath, file.path))
    } else if (entry.startsWith('120000 ') || entry.startsWith('160000 ')) {
      // Git owns symlink/gitlink materialization; ordinary file writes cannot reproduce these modes.
      await this.git(scope.root, ['restore', '--worktree', '--', repoPath], { indexFile })
    } else {
      const bytes = desired.stdoutBytes ?? Buffer.from(desired.stdout)
      if (access.replaceWorkingFile) await access.replaceWorkingFile(file.path, bytes)
      else { await fs.mkdir(path.dirname(path.join(workspacePath, file.path)), { recursive: true }); await fs.writeFile(path.join(workspacePath, file.path), bytes) }
    }
    return await recovery?.finish() ?? null
  }

  async mutate(workspacePath: string, request: Pick<WorkspaceGitReviewMutationRequest, 'expectedRevision' | 'action' | 'path' | 'hunkId'>, access: WorkspaceGitReviewAccess = {}): Promise<WorkspaceGitReviewMutationResult> {
    const recoveryIds: string[] = []
    try {
      const scope = await this.scope(workspacePath)
      await this.withIndex(scope, async (indexFile, publish) => {
        const snapshot = await this.verify(workspacePath, scope, request.expectedRevision, access, indexFile)
        const files = request.path === undefined ? snapshot.files : snapshot.files.filter((file) => file.path === request.path)
        if (files.length === 0) throw new Error('所选变更已不存在，请刷新后重试。')
        if (request.hunkId && files.length !== 1) throw new Error('请选择一个文件中的变更块。')
        const selected = files.filter((file) => request.action === 'unstage' ? file.staged : file.unstaged)
        if (!selected.length) throw new Error(request.action === 'unstage' ? '没有可撤销采纳的变更。' : '没有未采纳的变更。')
        for (const file of selected) access.authorizePath?.(file.path, 'write')
        if (request.hunkId) {
          const file = selected[0]
          const part = request.action === 'unstage' ? file.staged : file.unstaged
          const hunk = part?.hunks.find((item) => item.id === request.hunkId)
          if (!hunk) throw new Error('所选变更块已不存在，请刷新后重试。')
          const wholeUntrackedFile = file.worktreeStatus === '?' && request.action !== 'unstage'
          if (wholeUntrackedFile && request.action === 'stage') {
            // The only hunk of an untracked file also owns its executable/symlink mode.
            await this.git(scope.root, ['add', '--all', '--', toRepoPath(file.path, scope)], { indexFile })
          } else if (wholeUntrackedFile) {
            const recoveryId = await this.discardFromIndex(workspacePath, scope, file, indexFile, access)
            if (recoveryId) recoveryIds.push(recoveryId)
          } else {
            if (request.action === 'discard') {
              await this.git(scope.root, ['add', '--all', '--', toRepoPath(file.path, scope)], { indexFile })
              await this.verify(workspacePath, scope, request.expectedRevision, access)
            }
            const args = ['apply', '--cached', ...(request.action === 'stage' ? [] : ['--reverse'])]
            await this.git(scope.root, [...args, '--check', '-'], { indexFile, stdin: hunk.patch })
            await this.git(scope.root, [...args, '-'], { indexFile, stdin: hunk.patch })
            const recoveryId = request.action === 'discard' ? await this.discardFromIndex(workspacePath, scope, file, indexFile, access) : null
            if (recoveryId) recoveryIds.push(recoveryId)
          }
        } else if (request.action === 'stage') {
          await this.git(scope.root, ['add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'], { indexFile, stdin: pathspec(selected.map((file) => toRepoPath(file.path, scope))) })
        } else if (request.action === 'unstage') {
          await this.git(scope.root, snapshot.head
            ? ['restore', '--staged', '--source=HEAD', '--pathspec-from-file=-', '--pathspec-file-nul']
            : ['rm', '--cached', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { indexFile, stdin: pathspec(selected.map((file) => toRepoPath(file.path, scope))) })
        } else {
          for (const file of selected) {
            const recoveryId = await this.discardFromIndex(workspacePath, scope, file, indexFile, access)
            if (recoveryId) recoveryIds.push(recoveryId)
          }
        }
        if (request.action !== 'discard') {
          await this.verify(workspacePath, scope, request.expectedRevision, access)
          await publish()
        }
      })
      return this.result(workspacePath, access, undefined, { recoveryIds })
    } catch (error) { return this.result(workspacePath, access, error, { recoveryIds }) }
  }

  private async prepareCommitSummary(workspacePath: string, scope: RepositoryScope, request: Pick<WorkspaceGitCommitRequest, 'expectedRevision' | 'includeUnstaged'>, access: WorkspaceGitReviewAccess): Promise<WorkspaceGitReviewSnapshot> {
    return this.withIndex(scope, async (indexFile) => {
      const snapshot = await this.verify(workspacePath, scope, request.expectedRevision, access, indexFile)
      const pending = snapshot.files.filter((file) => file.unstaged)
      if (request.includeUnstaged && pending.length) {
        for (const file of pending) access.authorizePath?.(file.path, 'write')
        await this.git(scope.root, ['add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'], { indexFile, stdin: pathspec(pending.map((file) => toRepoPath(file.path, scope))) })
      }
      const prepared = await this.read(workspacePath, scope, access, indexFile)
      await this.verify(workspacePath, scope, request.expectedRevision, access)
      const files = prepared.files.filter((file) => file.staged).map((file) => ({ ...file, unstaged: null, worktreeStatus: ' ' }))
      if (!files.length) throw new Error('没有可提交的已采纳变更。')
      return { ...prepared, files }
    })
  }

  async commit(workspacePath: string, request: Pick<WorkspaceGitCommitRequest, 'expectedRevision' | 'message' | 'includeUnstaged' | 'push'>, access: WorkspaceGitReviewAccess = {}, generateMessage?: WorkspaceGitCommitMessageGenerator): Promise<WorkspaceGitReviewMutationResult> {
    let commitHash: string | undefined
    let pushed = false
    let pushOutcome: WorkspaceGitReviewMutationResult['pushOutcome']
    try {
      const scope = await this.scope(workspacePath)
      let message = request.message
      if (!message.trim()) {
        if (!generateMessage) throw new Error('AI 提交摘要不可用，请填写提交信息后重试。')
        // The model reads an exact prospective index after releasing its lock.
        // The original revision is checked again before the actual commit.
        message = (await generateMessage(await this.prepareCommitSummary(workspacePath, scope, request, access))).trim()
        if (!message) throw new Error('AI 未返回提交摘要，请重试或填写提交信息。')
      }
      access.signal?.throwIfAborted()
      await runAgentLifecycleHooks({ event: 'before-commit', cwd: workspacePath, sessionId: access.sessionId, signal: access.signal,
        details: { message, includeUnstaged: request.includeUnstaged, push: request.push } })
      access.signal?.throwIfAborted()
      await this.withIndex(scope, async (indexFile, publish) => {
        const snapshot = await this.verify(workspacePath, scope, request.expectedRevision, access, indexFile)
        const syncState = await new WorkspaceGitSyncService(this.runGit).read(workspacePath, scope.root)
        if (syncState.operation) throw new Error('当前 Git 操作尚未结束，请先解决冲突，再使用“继续”完成操作。')
        const pending = snapshot.files.filter((file) => file.unstaged)
        if (request.includeUnstaged && pending.length) {
          for (const file of pending) access.authorizePath?.(file.path, 'write')
          await this.git(scope.root, ['add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'], { indexFile, stdin: pathspec(pending.map((file) => toRepoPath(file.path, scope))) })
          await this.verify(workspacePath, scope, request.expectedRevision, access)
        }
        const staged = (await this.git(scope.root, ['diff', '--cached', '--name-only', '-z', '--no-renames'], { indexFile })).stdout.split('\0').filter(Boolean)
        if (!staged.some((entry) => inScope(entry, scope))) throw new Error('没有可提交的已采纳变更。')
        const outside = staged.filter((entry) => !inScope(entry, scope))
        const outsideSet = new Set(outside)
        const outsideEntries = outside.length ? (await this.git(scope.root, ['ls-files', '--stage', '-z'], { indexFile })).stdout.split('\0')
          .filter((entry) => outsideSet.has(entry.slice(entry.indexOf('\t') + 1))).map((entry) => `${entry}\0`).join('') : ''
        if (outside.length) {
          await this.git(scope.root, snapshot.head
            ? ['restore', '--staged', '--source=HEAD', '--pathspec-from-file=-', '--pathspec-file-nul']
            : ['rm', '--cached', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { indexFile, stdin: pathspec(outside) })
        }
        await this.git(scope.root, ['commit', '--file=-'], { indexFile, stdin: message })
        commitHash = (await this.git(scope.root, ['rev-parse', 'HEAD'])).stdout.trim()
        if (outside.length) {
          await this.git(scope.root, ['update-index', '--force-remove', '-z', '--stdin'], { indexFile, stdin: pathspec(outside) })
          if (outsideEntries) await this.git(scope.root, ['update-index', '-z', '--index-info'], { indexFile, stdin: outsideEntries })
        }
        await publish()
      })
      if (request.push) {
        const execution = await new WorkspaceGitSyncService(this.runGit).push(scope.root)
        pushOutcome = execution.outcome
        pushed = pushOutcome.remote === 'succeeded'
        if (execution.error) throw new Error(execution.error)
      }
      return this.result(workspacePath, access, undefined, { commitHash, pushed, pushOutcome })
    } catch (error) {
      return this.result(workspacePath, access, commitHash ? new Error(`提交 ${commitHash.slice(0, 12)} 已创建；${failureMessage(error)}`) : error, { commitHash, pushed, pushOutcome })
    }
  }

  async push(workspacePath: string, expectedRevision: string, access: WorkspaceGitReviewAccess = {}): Promise<WorkspaceGitReviewMutationResult> {
    let pushOutcome: WorkspaceGitReviewMutationResult['pushOutcome']
    try {
      const scope = await this.scope(workspacePath)
      await this.verify(workspacePath, scope, expectedRevision, access)
      const execution = await new WorkspaceGitSyncService(this.runGit).push(scope.root)
      pushOutcome = execution.outcome
      return this.result(workspacePath, access, execution.error, { pushed: pushOutcome.remote === 'succeeded', pushOutcome })
    } catch (error) { return this.result(workspacePath, access, error, { pushed: pushOutcome?.remote === 'succeeded', pushOutcome }) }
  }
}
