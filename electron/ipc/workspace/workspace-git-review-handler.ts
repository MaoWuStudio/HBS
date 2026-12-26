// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { isWorkspaceNotAGitRepositoryFailure, WORKSPACE_GIT_COMMIT_CHANNEL, WORKSPACE_GIT_PUSH_CHANNEL, WORKSPACE_GIT_REVIEW_CHANNEL, WORKSPACE_GIT_REVIEW_MUTATE_CHANNEL, WORKSPACE_GIT_SUMMARY_CHANNEL, WORKSPACE_GIT_SYNC_CHANNEL, WORKSPACE_GIT_SYNC_STATE_CHANNEL, type WorkspaceGitReadChannelResult, type WorkspaceGitSyncAction } from '@shared/workspace/workspaceGitReview'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import type { WorkspaceManager } from '../../services/workspace/workspace-manager'
import type { HostAuthorizedPathIdentity, WorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import { WorkspaceGitReviewService, type WorkspaceGitReviewAccess } from '../../services/workspace/git/workspace-git-review-service'
import { gitReviewDigest, MAX_GIT_REVIEW_INLINE_BUFFER_BYTES, sampleOversizedGitFileDigestSync } from '../../services/workspace/git/workspace-git-review-patch'
import { generateWorkspaceGitCommitMessage } from '../../services/harness/sessions/workspace-git-commit-message'
import { installExtensionWorkbenchDomain } from '../../services/extensions/extension-workbench-domain'
import { runWorkspaceGit } from '../../services/workspace/registry/workspace-git-process'

interface WorkspaceInvocation {
  record: Record<string, unknown>
  workspace: { path: string }
  context: ToolExecutionContext
  requestContext: WorkspaceFileOperationContext | null
}
interface WorkspaceGitReviewHandlerHost {
  handle: (channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown) => unknown
  withWorkspace: <T>(payload: unknown, mode: 'read-only' | 'workspace-write', keys: readonly string[], operation: (input: WorkspaceInvocation) => T) => Promise<Awaited<T>>
  manager: Pick<WorkspaceManager, 'createRecoverySnapshot' | 'finishGitDiscardRecovery'> & Partial<Pick<WorkspaceManager, 'readTextFileWindowAuthorized' | 'getBranches' | 'switchBranch' | 'createBranch'>>
  filesystemAuthority: WorkspaceFilesystemAuthorityPort
  review?: WorkspaceGitReviewService
  generateCommitMessage?: typeof generateWorkspaceGitCommitMessage
}

function revision(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw new Error('workspace_git_revision_invalid')
  return value
}
function optionalPath(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('workspace_git_path_invalid')
  return value
}
function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error('workspace_git_request_invalid')
  return value
}

async function resolveGitReadChannel<T>(operation: () => Promise<T>): Promise<WorkspaceGitReadChannelResult<T>> {
  try {
    return await operation()
  } catch (error) {
    if (isWorkspaceNotAGitRepositoryFailure(error)) return { notGitRepository: true }
    throw error
  }
}

export function registerWorkspaceGitReviewHandlers(host: WorkspaceGitReviewHandlerHost) {
  // Shared Git services also serve Files and the commit popup. Disabling the
  // Diff package removes its app grant, not those independent Host consumers.
  const handle = host.handle
  const operations = createGitReviewOperations(host)
  handle(WORKSPACE_GIT_REVIEW_CHANNEL, (_event, payload) => resolveGitReadChannel(() => operations.read(payload)))
  handle(WORKSPACE_GIT_SUMMARY_CHANNEL, (_event, payload) => resolveGitReadChannel(() => operations.summary(payload)))
  handle(WORKSPACE_GIT_REVIEW_MUTATE_CHANNEL, (_event, payload) => operations.mutate(payload))
  handle(WORKSPACE_GIT_COMMIT_CHANNEL, async (event, payload) => {
    const contents = event.sender
    const controller = new AbortController()
    const cancel = () => controller.abort(new Error('workspace_git_commit_cancelled'))
    contents?.once?.('destroyed', cancel)
    contents?.once?.('render-process-gone', cancel)
    if (contents?.isDestroyed?.()) cancel()
    try { return await operations.commit(payload, controller.signal) }
    finally {
      contents?.removeListener?.('destroyed', cancel)
      contents?.removeListener?.('render-process-gone', cancel)
    }
  })
  handle(WORKSPACE_GIT_PUSH_CHANNEL, (_event, payload) => operations.push(payload))
  handle(WORKSPACE_GIT_SYNC_STATE_CHANNEL, (_event, payload) => resolveGitReadChannel(() => operations.syncState(payload)))
  handle(WORKSPACE_GIT_SYNC_CHANNEL, (_event, payload) => operations.sync(payload))
  installExtensionWorkbenchDomain('gitReviewV1', {
    async request(scope, value) {
      scope.assertCurrent()
      if (!scope.workspacePath || !scope.workspaceId) throw new Error('extension_git_workspace_required')
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('extension_git_request_invalid')
      const request = value as Record<string, unknown>
      if (request.input !== undefined && (!request.input || typeof request.input !== 'object' || Array.isArray(request.input))) throw new Error('extension_git_request_invalid')
      const input = request.input as Record<string, unknown> | undefined ?? {}
      if ('folderPath' in input || 'context' in input || 'workspaceId' in input || 'sessionId' in input) throw new Error('extension_git_target_is_bound')
      const read = request.method === 'read' || request.method === 'summary' || request.method === 'syncState' || request.method === 'sync' && input.action === 'check-remote' || request.method === 'readTextWindow' || request.method === 'branches' || request.method === 'resolveFile'
      if (!read && scope.access !== 'read-write') throw new Error('extension_git_read_only')
      const payload = { ...input, folderPath: scope.workspacePath, context: { workspaceId: scope.workspaceId, workspaceRoot: scope.workspacePath,
        ...(scope.sessionId ? { sessionId: scope.sessionId } : {}), actor: 'user', source: 'diff-view' } }
      const bound = createGitReviewOperations({ ...host, review: new WorkspaceGitReviewService(async (cwd, args, options) => {
        scope.assertCurrent()
        const result = await runWorkspaceGit(cwd, args, options)
        scope.assertCurrent()
        return result
      }) }, scope.assertCurrent, scope.signal)
      let result: unknown
      if (request.method === 'read' || request.method === 'summary' || request.method === 'mutate' || request.method === 'commit' || request.method === 'push' || request.method === 'syncState' || request.method === 'sync') result = await bound[request.method](payload)
      else if (request.method === 'resolveFile') result = await host.withWorkspace(payload, 'read-only', ['folderPath', 'context', 'path'], invocation => {
        scope.assertCurrent()
        const relativePath = optionalPath(input.path)
        if (!relativePath) throw new Error('extension_git_path_required')
        const target = host.filesystemAuthority.resolvePathWithinToolExecutionContext(invocation.context, path.resolve(scope.workspacePath!, relativePath), 'read')
        return { path: target.scopeRelativePath, workspacePath: scope.workspacePath }
      })
      else if (request.method === 'readTextWindow') result = await host.withWorkspace(payload, 'read-only', ['folderPath', 'context', 'path', 'startLine', 'maxLines'], invocation => {
        scope.assertCurrent()
        const relativePath = optionalPath(input.path)
        if (!relativePath || !host.manager.readTextFileWindowAuthorized) throw new Error('extension_git_path_required')
        for (const key of ['startLine', 'maxLines']) if (input[key] !== undefined && (typeof input[key] !== 'number' || !Number.isSafeInteger(input[key]) || input[key] < 1)) throw new Error('extension_git_window_invalid')
        const target = host.filesystemAuthority.resolvePathWithinToolExecutionContext(invocation.context, path.resolve(scope.workspacePath!, relativePath), 'read')
        return host.manager.readTextFileWindowAuthorized(invocation.context, target, { startLine: input.startLine as number | undefined, maxLines: input.maxLines as number | undefined })
      })
      else if (request.method === 'branches' && host.manager.getBranches) result = await host.manager.getBranches(scope.workspacePath)
      else if ((request.method === 'switchBranch' || request.method === 'createBranch') && host.manager[request.method]) {
        if (typeof input.branch !== 'string' || !input.branch.trim()) throw new Error('workspace_branch_invalid')
        scope.assertCurrent()
        result = await host.manager[request.method]!(scope.workspacePath, input.branch)
      } else throw new Error('extension_git_method_unsupported')
      scope.assertCurrent()
      return result
    },
  })
}

/** IPC and installed apps share the same validated operations and recovery owner. */
function createGitReviewOperations(host: WorkspaceGitReviewHandlerHost, assertCurrent: () => void = () => {}, signal?: AbortSignal) {
  const review = host.review ?? new WorkspaceGitReviewService()
  const accessFor = ({ workspace, context, requestContext }: WorkspaceInvocation): WorkspaceGitReviewAccess => {
    const expectedByPath = new Map<string, HostAuthorizedPathIdentity | null>()
    const authority = host.filesystemAuthority
    const resolve = (relativePath: string, mode: 'read' | 'write') => {
      assertCurrent()
      return authority.resolvePathWithinToolExecutionContext(context, path.resolve(workspace.path, relativePath), mode)
    }
    return {
      ...(requestContext?.sessionId ? { sessionId: context.sessionId } : {}),
      authorizeRepository: (repositoryPath) => {
        assertCurrent()
        authority.resolvePathWithinToolExecutionContext(context, repositoryPath, 'write')
      },
      authorizePath: (relativePath, mode) => { resolve(relativePath, mode) },
      beforeDiscard: async (relativePath, expectedFingerprint) => {
        const target = resolve(relativePath, 'write')
        const identity = fs.existsSync(target.absolutePath) ? authority.captureHostAuthorizedPathIdentity({ context, target, allowedKinds: ['file'] }) : null
        const maxInlineBytes = review.maxInlineFileBytes ?? MAX_GIT_REVIEW_INLINE_BUFFER_BYTES
        let observedFingerprint: string | null = null
        if (identity) {
          const byteLen = Number(identity.byteLength)
          if (byteLen > maxInlineBytes) {
            const stat = fs.lstatSync(target.absolutePath)
            observedFingerprint = sampleOversizedGitFileDigestSync(target.absolutePath, stat.size, stat.mtimeMs)
          } else {
            const bytes = authority.readHostReadableFile({ context, target, expectedIdentity: identity, maxBytes: byteLen })
            observedFingerprint = gitReviewDigest(bytes)
          }
        }
        if (observedFingerprint !== expectedFingerprint) throw new Error('文件已在其他位置更新，未丢弃新的修改。')
        const record = identity && Number(identity.byteLength) <= maxInlineBytes
          ? host.manager.createRecoverySnapshot(workspace.path, relativePath, 'write', { ...requestContext, actor: 'user', source: 'diff-view' })
          : null
        if (identity) {
          const current = authority.captureHostAuthorizedPathIdentity({ context, target, allowedKinds: ['file'] })
          if (JSON.stringify(current) !== JSON.stringify(identity)) throw new Error('文件在创建恢复快照时发生变化，未丢弃修改。')
        }
        expectedByPath.set(relativePath, identity)
        return { finish: () => host.manager.finishGitDiscardRecovery(workspace.path, relativePath, record, { ...requestContext, actor: 'user', source: 'diff-view' }) }
      },
      removeUntrackedFile: async (relativePath) => {
        const identity = expectedByPath.get(relativePath)
        if (!identity) throw new Error('workspace_git_discard_preimage_missing')
        authority.removeHostAuthorizedPath({ context, target: resolve(relativePath, 'write'), expectedIdentity: identity })
      },
      replaceWorkingFile: async (relativePath, bytes) => {
        if (!expectedByPath.has(relativePath)) throw new Error('workspace_git_discard_preimage_missing')
        const segments = relativePath.replace(/\\/gu, '/').split('/').slice(0, -1)
        let directory = ''
        for (const segment of segments) {
          directory = directory ? `${directory}/${segment}` : segment
          const parent = resolve(directory, 'write')
          if (!fs.existsSync(parent.absolutePath)) authority.createHostAuthorizedDirectory({ context, target: parent })
        }
        authority.writeHostAuthorizedFile({ context, target: resolve(relativePath, 'write'), expectedIdentity: expectedByPath.get(relativePath) ?? null, content: bytes })
      },
    }
  }

  const read = (payload: unknown) => host.withWorkspace(payload, 'read-only', ['folderPath', 'context'], (input) => review.getSnapshot(input.workspace.path, accessFor(input)))
  const summary = (payload: unknown) => host.withWorkspace(payload, 'read-only', ['folderPath', 'context'], (input) => review.getSummary(input.workspace.path, accessFor(input)))
  const mutate = (payload: unknown) => host.withWorkspace(payload, 'workspace-write', ['folderPath', 'context', 'expectedRevision', 'action', 'path', 'hunkId'], (input) => {
    const { record } = input
    if (record.action !== 'stage' && record.action !== 'unstage' && record.action !== 'discard') throw new Error('workspace_git_action_invalid')
    const selectedPath = optionalPath(record.path)
    const hunkId = record.hunkId === undefined ? undefined : revision(record.hunkId)
    if (hunkId && !selectedPath) throw new Error('workspace_git_hunk_path_required')
    return review.mutate(input.workspace.path, { action: record.action, expectedRevision: revision(record.expectedRevision), path: selectedPath, hunkId }, accessFor(input))
  })
  const commit = (payload: unknown, commitSignal = signal) => host.withWorkspace(payload, 'workspace-write', ['folderPath', 'context', 'expectedRevision', 'message', 'includeUnstaged', 'push'], (input) => {
    if (typeof input.record.message !== 'string') throw new Error('workspace_git_commit_message_invalid')
    return review.commit(input.workspace.path, { expectedRevision: revision(input.record.expectedRevision), message: input.record.message, includeUnstaged: optionalBoolean(input.record.includeUnstaged), push: optionalBoolean(input.record.push) }, { ...accessFor(input), signal: commitSignal }, (snapshot) => (host.generateCommitMessage ?? generateWorkspaceGitCommitMessage)({ snapshot, sessionId: input.context.sessionId }))
  })
  const push = (payload: unknown) => host.withWorkspace(payload, 'workspace-write', ['folderPath', 'context', 'expectedRevision'], (input) => review.push(input.workspace.path, revision(input.record.expectedRevision), accessFor(input)))
  const syncState = (payload: unknown) => host.withWorkspace(payload, 'read-only', ['folderPath', 'context'], input => review.getSyncState(input.workspace.path, accessFor(input)))
  const sync = (payload: unknown) => {
    const candidate = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null
    return host.withWorkspace(payload, candidate?.action === 'check-remote' ? 'read-only' : 'workspace-write', ['folderPath', 'context', 'expectedRevision', 'expectedSyncRevision', 'action', 'remote', 'url', 'strategy'], input => {
      const record = input.record
      const text = (value: unknown): string => {
        if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/u.test(value)) throw new Error('workspace_git_sync_request_invalid')
        return value.trim()
      }
      let operation: WorkspaceGitSyncAction
      if (record.action === 'fetch' || record.action === 'check-remote' || record.action === 'publish' || record.action === 'set-upstream') operation = { action: record.action, remote: text(record.remote) }
      else if (record.action === 'add-remote') operation = { action: record.action, remote: text(record.remote), url: text(record.url) }
      else if (record.action === 'continue' || record.action === 'abort') operation = { action: record.action }
      else if (record.action === 'pull' && (record.strategy === 'configured' || record.strategy === 'merge' || record.strategy === 'rebase' || record.strategy === 'ff-only')) operation = { action: record.action, strategy: record.strategy }
      else throw new Error('workspace_git_sync_request_invalid')
      return review.synchronize(input.workspace.path, { ...operation, expectedRevision: revision(record.expectedRevision), expectedSyncRevision: revision(record.expectedSyncRevision) }, accessFor(input))
    })
  }
  return { read, summary, mutate, commit, push, syncState, sync }
}
