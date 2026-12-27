// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { WORKSPACE_GIT_CREATE_BRANCH_CHANNEL } from '@shared/workspace/workspaceGitReview'
import { issueMainSessionDirectoryContext, resolveMainSessionExecutionDirectory } from '../../services/tools/permissions/session-execution-directory'
import { readWorkspaceScene } from '../../services/workspace/files/scene-preview'
import { parseMediaEdit } from '@shared/workspace/mediaEdit'
import { registerWorkspaceOfficePreviewHandlers } from './workspace-office-preview-handler'
import { registerChatStoredAttachmentPreviewHandlers } from '../chat/composer/chat-stored-attachment-preview-handler'
import { registerWorkspaceUserFileHandlers } from './workspace-user-file-handler'
import { registerWorkspaceBrowserDevelopmentHandlers } from './workspace-browser-development-handler'
import { registerWorktreeManagementHandlers } from './worktree-management-handler'
import { registerProjectMemoryHandlers } from '../agents/project-memory-handler'
import { registerWorkspaceCollectionEditorHandlers } from './workspace-collection-editor-handler'
import { registerWorkspaceGitTrustHandlers } from './workspace-git-trust-handler'
import type { TerminalWorkbenchService } from '../../services/terminal/terminal-workbench-service'
import {
  CHAT_DIRECTORY_CAPTURE_LOCAL_CHANNEL,
  CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL,
  CHAT_FILE_CAPTURE_LOCAL_CHANNEL,
  CHAT_FILE_METADATA_CHANNEL,
  CHAT_SELECT_DIRECTORIES_CHANNEL,
  CHAT_WORKSPACE_DIRECTORY_QUOTE_CHANNEL,
} from '@shared/chat/chatAttachmentSource'
import { SELECT_DELIVERED_FILE_CHANNEL } from '@shared/chat/chatArtifactDelivery'
import {
  captureChatDirectoryQuoteFromPath,
  captureWorkspaceDirectoryQuoteAuthorized,
  retainSelectedChatFileAttachment,
} from '../../services/workspace/files/chat-file-attachment'
import type { WorkspaceMediaBatchSource } from '../../services/workspace/media/workspace-media-operations'
import {
  dialog,
  ipcMain,
  shell,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron'

import type {
  FileEditorPreferences,
  WorkspaceDirectoryListing,
  WorkspaceFileChangeBatch,
  WorkspaceFileChangeEvent,
  WorkspaceFileChangeEventType,
  WorkspaceFileOperationContext,
  WorkspacePathCollisionStrategy,
  WorkspacePathOperationJobStartParams,
  WorkspaceBatchOperation,
  WorkspaceKeyframeMode,
  WorkspaceFileNode,
} from '@shared/workspace/workspaceFiles'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import {
  WORKSPACE_OPEN_IN_SYSTEM_CHANNEL,
  WORKSPACE_REVEAL_IN_SYSTEM_CHANNEL,
  type WorkspaceSystemPathResult,
} from '@shared/workspace/workspaceSystemPath'
import {
  WorkspaceManager,
  type WorkspacePathOperationRequestOwner,
} from '../../services/workspace/workspace-manager'
import { WorkspaceRegistryService } from '../../services/workspace/registry/workspace-registry-service'
import {
  prepareWorkspaceCollectionDeletion,
  readWorkspaceCollections,
  saveWorkspaceCollection,
} from '../../services/workspace/registry/workspace-collections'
import { DEFAULT_LOCAL_WORKSPACE_ID } from '@shared/workspace/workspaceConstants'
import { WORKSPACE_COLLECTION_CHANNELS } from '@shared/workspace/workspaceCollections'
import {
  issueMainOwnedWorkspaceContext,
  resolveMainProvisionedSessionWorktreeWorkspace,
  resolveMainOwnedRegisteredWorkspace,
  resolveMainOwnedRegisteredWorkspaceForStatus,
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  type MainOwnedWorkspaceAuthorityDependencies,
} from '../../services/workspace/files/workspace-filesystem-authority-composition'
import {
  isCurrentMainWorkspaceToolExecutionContext,
  releaseMainWorkspaceToolExecutionContext,
  issueMainWorkspaceToolExecutionContext,
  resolvePathWithinToolExecutionContext,
} from '../../services/sandbox/execution-context/tool-execution-context'
import { MainPathSelectorTokenStore } from '../runtime/main-path-selector-token-store'
import {
  invalidateDocumentContextProjectionCache,
  waitForScheduledDocumentContextProjectionRefreshForWorkspace,
  type DocumentContextProjection,
} from '../../services/workspace/documents/document-context-policies'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../runtime/host-pinned-app-trust'
import type {
  HostAuthorizedPathIdentity,
  WorkspaceFilesystemAuthorityPort,
} from '../../services/workspace/files/workspace-filesystem-authority-port'
import { bindMainProvisionedSessionWorktree } from '../../services/tools/permissions/session-workspace-root-selection'
import { ignoredWorkspaceTreeEntries, WorkspaceDirectoryPageReader } from '../../services/workspace/explorer/workspace-directory-page'
import { registerWorkspaceGitReviewHandlers } from './workspace-git-review-handler'
import { registerFileAnnotationHandlers } from './file-annotation-handler'
import { isWorkbenchDomainEnabled } from '../../services/extensions/builtin-module-manager'

type WorkspaceManagerControl = Pick<
  WorkspaceManager,
  | 'getBranches'
  | 'getStatus'
  | 'listFiles'
  | 'listDirectory'
  | 'readFileAuthorized'
  | 'getChatFileMetadataAuthorized'
  | 'captureChatFileAttachmentAuthorized'
  | 'readTextFileWindowAuthorized'
  | 'searchTextFile'
  | 'searchTextFileAuthorized'
  | 'authorizeMediaSource'
  | 'probeMediaFile'
  | 'transcodeMediaCompatibleCopy'
  | 'editWorkspaceMediaCopy'
  | 'ensureMediaCompatible'
  | 'transcribeMedia'
  | 'extractOcrText'
  | 'extractKeyframes'
  | 'convertDocumentStructure'
  | 'batchProcessResources'
  | 'getResourceIndexSnapshot'
  | 'writeFileAsync'
  | 'createFile'
  | 'createFolder'
  | 'renameEntry'
  | 'deleteEntry'
  | 'moveEntry'
  | 'copyEntry'
  | 'startPathOperationJob'
  | 'startExternalImportJob'
  | 'getPathOperationJob'
  | 'listPathOperationJobs'
  | 'cancelPathOperationJob'
  | 'listFileRecoveryItems'
  | 'clearFileRecoveryItems'
  | 'deleteFileRecoveryItems'
  | 'restoreFileRecoveryItem'
  | 'redoFileRecoveryItem'
  | 'restoreFileRecoveryGroup'
  | 'getFileDiff'
  | 'createRecoverySnapshot'
  | 'finishGitDiscardRecovery'
  | 'listChangedFiles'
  | 'ensureSessionWorktree'
  | 'switchBranch'
  | 'createBranch'
  | 'detectGitInfo'
  | 'resolveWorkspaceWorkContext'
  | 'loadFileEditorPreferences'
  | 'saveFileEditorPreferences'
  | 'loadFileExplorerExpandedPaths'
  | 'saveFileExplorerExpandedPaths'
  | 'loadFileExplorerPinnedPaths'
  | 'saveFileExplorerPinnedPaths'
>

type MainWorkspaceRegistryControl = Pick<
  WorkspaceRegistryService,
  | 'selectFolderDetails'
  | 'selectAndRegisterWorkspace'
  | 'selectDirectoryForRegistration'
  | 'loadWorkspaces'
  | 'activateWorkspace'
  | 'removeWorkspace'
  | 'ensureDefaultLocalWorkspace'
  | 'getDefaultLocalSpaceInfo'
  | 'updateDefaultLocalSpace'
> & Partial<Pick<WorkspaceRegistryService, 'registerDroppedWorkspace' | 'inspectDirectoryPathForRegistration'>>

export interface WorkspaceHandlerDependencies {
  readonly getUserTerminals?: () => TerminalWorkbenchService | undefined
  readonly registry?: MainWorkspaceRegistryControl
  readonly manager?: WorkspaceManagerControl
  readonly filesystemAuthority?: WorkspaceFilesystemAuthorityPort
  readonly watchFileSystem?: (
    filename: string,
    options: Readonly<{ recursive?: boolean }>,
    listener: (eventType: string, filename: string | Buffer | null) => void,
  ) => fs.FSWatcher
  readonly loadDocumentContextPreview?: (
    workspacePath: string,
  ) => Promise<DocumentContextProjection | null>
}

function normalizeFilesystemPathForComparison(value: string): string {
  const normalized = path.resolve(value).replace(/[\\/]+$/gu, '')
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized
}

function createDefaultRegistry(): MainWorkspaceRegistryControl {
  return new WorkspaceRegistryService({ normalizeFilesystemPathForComparison })
}

function exactObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('workspace_request_invalid')
  }
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => record[key] !== undefined && !allowedKeys.includes(key))) {
    throw new Error('workspace_request_invalid')
  }
  return record
}

function plainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('workspace_request_invalid')
  }
  return value as Record<string, unknown>
}

function requiredString(value: unknown, label: string, maxLength = 32_767): string {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized || normalized.length > maxLength || normalized.includes('\0')) {
    throw new Error(`${label}_invalid`)
  }
  return normalized
}

function requiredWorkspaceSystemRelativePath(value: unknown): string {
  const relativePath = requiredString(value, 'workspace_system_relative_path')
  if (
    path.posix.parse(relativePath).root
    || path.win32.parse(relativePath).root
    || relativePath.split(/[\\/]+/u).includes('..')
  ) {
    throw new Error('workspace_system_relative_path_invalid')
  }
  return relativePath
}

function optionalContext(value: unknown): WorkspaceFileOperationContext | null {
  if (value === undefined || value === null) return null
  const context = exactObject(value, [
    'sessionId', 'workspaceId', 'workspaceRoot', 'workContext', 'actor',
    'source', 'operationGroupId', 'toolCallId',
  ]) as unknown as WorkspaceFileOperationContext
  return context
}

function selector(record: Record<string, unknown>) {
  const context = optionalContext(record.context)
  if (
    context?.workspaceId !== undefined
    && context.workspaceId !== null
    && record.workspaceId !== undefined
    && record.workspaceId !== null
    && context.workspaceId !== record.workspaceId
  ) {
    throw new Error('workspace_selector_invalid')
  }
  return {
    workspaceId: context?.workspaceId ?? record.workspaceId,
    folderPath: record.folderPath,
  }
}

function collisionStrategy(value: unknown): WorkspacePathCollisionStrategy {
  return value === 'dedupe' || value === 'replace' ? value : 'error'
}

function rendererOwnerId(event: IpcMainInvokeEvent): string {
  const id = (event.sender as { id?: unknown } | null)?.id
  return `renderer:${typeof id === 'number' || typeof id === 'string' ? String(id) : 'unknown'}`
}

function requestSessionId(context: WorkspaceFileOperationContext | null): string | undefined {
  if (context?.sessionId === undefined || context.sessionId === null) return undefined
  return requiredString(context.sessionId, 'workspace_session_id', 512)
}

function pathOperationOwner(
  event: IpcMainInvokeEvent,
  workspaceId: string,
  context: WorkspaceFileOperationContext | null,
): WorkspacePathOperationRequestOwner {
  const sessionId = requestSessionId(context)
  return Object.freeze({
    workspaceId,
    rendererId: rendererOwnerId(event),
    ...(sessionId ? { sessionId } : {}),
  })
}

function exactWorkspaceIdPayload(payload: unknown, nullable: boolean): string | null {
  try {
    const record = exactObject(payload, ['workspaceId'])
    if (nullable && record.workspaceId === null) return null
    if (!nullable && record.workspaceId === null) throw new Error('invalid')
    return requiredString(record.workspaceId, 'workspace_registry_id', 512)
  } catch {
    throw new Error('workspace_registry_request_invalid')
  }
}

type WatchState = {
  watchKey: string
  watchId?: string
  workspaceId: string
  workspacePath: string
  watcher: fs.FSWatcher
  window: BrowserWindow
  recursive: boolean
  events: Map<string, WorkspaceFileChangeEvent>
  timer: ReturnType<typeof setTimeout> | null
  context: ToolExecutionContext
  rootTarget: ResolvedToolExecutionPath
  rootIdentity: HostAuthorizedPathIdentity
  authority: WorkspaceFilesystemAuthorityPort
  disposeWindowListeners: () => void
}

const watchers = new Map<string, WatchState>()
const ignoredWatchSegments = new Set(['.git', '.config', '.claude', '.hongbaoshu', 'node_modules'])
const WORKSPACE_WATCH_MAX_PENDING_EVENTS = 250
const WORKSPACE_WATCH_FULL_REFRESH_EVENT_KEY = '\u0000full-refresh'

function stopWatch(watchKey: string): boolean {
  const state = watchers.get(watchKey)
  if (!state) return false
  watchers.delete(watchKey)
  if (state.timer) clearTimeout(state.timer)
  state.events.clear()
  state.disposeWindowListeners()
  try {
    state.watcher.close()
  } catch {
    // The lease must still be released if the platform watcher is already gone.
  } finally {
    releaseMainWorkspaceToolExecutionContext(state.context)
  }
  return true
}

function sameWatchRootIdentity(
  left: HostAuthorizedPathIdentity,
  right: HostAuthorizedPathIdentity,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.kind === 'directory'
    && right.kind === 'directory'
}

function sameDirectorySnapshotIdentity(
  left: HostAuthorizedPathIdentity,
  right: HostAuthorizedPathIdentity,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && left.kind === 'directory'
    && right.kind === 'directory'
}

function isWatchAuthorityCurrent(state: WatchState): boolean {
  if (!isCurrentMainWorkspaceToolExecutionContext(state.context)) return false
  try {
    const current = state.authority.resolvePathWithinToolExecutionContext(
      state.context,
      state.workspacePath,
      'read',
    )
    if (
      normalizeFilesystemPathForComparison(current.absolutePath)
        !== normalizeFilesystemPathForComparison(state.rootTarget.absolutePath)
      || current.scopeRelativePath !== state.rootTarget.scopeRelativePath
    ) return false
    const identity = state.authority.captureHostReadablePathIdentity({
      context: state.context,
      target: current,
      allowedKinds: ['directory'],
    })
    return sameWatchRootIdentity(state.rootIdentity, identity)
  } catch {
    return false
  }
}

function stopWatchIfAuthorityChanged(state: WatchState): boolean {
  if (watchers.get(state.watchKey) !== state || !isWatchAuthorityCurrent(state)) {
    if (watchers.get(state.watchKey) === state) stopWatch(state.watchKey)
    return true
  }
  return false
}

function flushWatch(state: WatchState): void {
  if (state.timer) clearTimeout(state.timer)
  state.timer = null
  if (stopWatchIfAuthorityChanged(state)) return
  if (state.events.size === 0) return
  const events = [...state.events.values()].slice(-250)
  state.events.clear()
  if (state.window.isDestroyed() || state.window.webContents.isDestroyed()) {
    stopWatch(state.watchKey)
    return
  }
  const batch: WorkspaceFileChangeBatch = {
    ...(state.watchId ? { watchId: state.watchId } : {}),
    workspacePath: state.workspacePath,
    events,
    createdAt: new Date().toISOString(),
  }
  try {
    if (state.window.isDestroyed?.() !== true && state.window.webContents?.isDestroyed?.() !== true) {
      state.window.webContents.send('workspace:file-changed', batch)
    }
  } catch {
    stopWatch(state.watchKey)
  }
}

function enqueueWatch(
  state: WatchState,
  eventType: WorkspaceFileChangeEventType,
  filename: string | Buffer | null | undefined,
): void {
  if (state.events.has(WORKSPACE_WATCH_FULL_REFRESH_EVENT_KEY)) return
  if (stopWatchIfAuthorityChanged(state)) return
  const raw = Buffer.isBuffer(filename) ? filename.toString('utf8') : filename ?? ''
  const relativePath = raw.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')
  if (relativePath.split('/').some((segment) => ignoredWatchSegments.has(segment))) return
  const absolutePath = path.resolve(state.workspacePath, relativePath || '.')
  if (
    normalizeFilesystemPathForComparison(absolutePath) !== normalizeFilesystemPathForComparison(state.workspacePath)
    && !normalizeFilesystemPathForComparison(absolutePath)
      .startsWith(`${normalizeFilesystemPathForComparison(state.workspacePath)}${path.sep}`)
  ) return
  let exists = false
  let kind: WorkspaceFileChangeEvent['kind'] = 'unknown'
  const processWithNoAsar = process as NodeJS.Process & { noAsar?: boolean }
  const suppressAsarMount = /(?:^|\/)[^/]+\.asar(?:$|\/)/iu.test(relativePath)
  const previousNoAsar = processWithNoAsar.noAsar
  if (suppressAsarMount) processWithNoAsar.noAsar = true
  try {
    const target = state.authority.resolvePathWithinToolExecutionContext(
      state.context,
      relativePath || '.',
      'read',
    )
    if (
      normalizeFilesystemPathForComparison(target.absolutePath)
        !== normalizeFilesystemPathForComparison(absolutePath)
    ) return
    const identity = state.authority.captureHostReadablePathIdentity({
      context: state.context,
      target,
      allowedKinds: ['file', 'directory'],
    })
    exists = true
    kind = identity.kind === 'directory' ? 'folder' : 'file'
  } catch {
    if (stopWatchIfAuthorityChanged(state)) return
  } finally {
    if (suppressAsarMount) processWithNoAsar.noAsar = previousNoAsar
  }
  const event: WorkspaceFileChangeEvent = {
    workspacePath: state.workspacePath,
    path: relativePath || null,
    parentPath: relativePath ? path.posix.dirname(relativePath).replace(/^\.$/u, '') : '',
    eventType,
    kind,
    exists,
    timestamp: Date.now(),
  }
  const eventKey = `${relativePath}:${eventType}:${exists ? '1' : '0'}`
  if (!state.events.has(eventKey) && state.events.size >= WORKSPACE_WATCH_MAX_PENDING_EVENTS) {
    state.events.clear()
    state.events.set(WORKSPACE_WATCH_FULL_REFRESH_EVENT_KEY, {
      workspacePath: state.workspacePath,
      path: null,
      parentPath: '',
      eventType: 'unknown',
      kind: 'unknown',
      exists: true,
      timestamp: Date.now(),
    })
  } else {
    state.events.set(eventKey, event)
  }
  state.timer ??= setTimeout(() => flushWatch(state), 180)
}

const WORKSPACE_TREE_MAX_NODES = 200_000
const WORKSPACE_TREE_DEFAULT_MAX_DEPTH = 64

async function readAuthorizedWorkspaceDirectory(
  authority: WorkspaceFilesystemAuthorityPort,
  context: ToolExecutionContext,
  target: ResolvedToolExecutionPath,
  expectedIdentity: HostAuthorizedPathIdentity,
  rootPath: string,
  depth: number,
  maxDepth: number,
  budget: { remaining: number } | null,
): Promise<WorkspaceFileNode[]> {
  if (depth >= maxDepth || (budget && budget.remaining <= 0)) return []
  const directorySnapshot = await authority.readHostReadableDirectorySnapshotAsync({
    context,
    target,
    expectedIdentity,
    maxEntries: budget?.remaining ?? null,
    skipUnsupportedEntries: true,
  })
  const nodes: WorkspaceFileNode[] = []
  for (const entry of directorySnapshot.entries
    .filter((item) => !ignoredWorkspaceTreeEntries.has(item.name.toLocaleLowerCase()))
    .sort((left, right) => {
      if (left.identity.kind !== right.identity.kind) {
        return left.identity.kind === 'directory' ? -1 : 1
      }
      return left.name.localeCompare(right.name)
    })) {
    if (budget) {
      if (budget.remaining <= 0) break
      budget.remaining -= 1
    }
    const relativePath = path.relative(rootPath, entry.target.absolutePath).replace(/\\/gu, '/')
    nodes.push(entry.identity.kind === 'directory'
      ? depth + 1 >= maxDepth
        ? {
            name: entry.name,
            path: relativePath,
            isFolder: true,
          }
        : {
            name: entry.name,
            path: relativePath,
            isFolder: true,
            children: await readAuthorizedWorkspaceDirectory(
              authority,
              context,
              entry.target,
              entry.identity,
              rootPath,
              depth + 1,
              maxDepth,
              budget,
            ),
          }
      : {
          name: entry.name,
          path: relativePath,
          isFolder: false,
        })
  }
  const finalTarget = authority.resolvePathWithinToolExecutionContext(
    context,
    target.absolutePath,
    'read',
  )
  if (
    normalizeFilesystemPathForComparison(finalTarget.absolutePath)
      !== normalizeFilesystemPathForComparison(target.absolutePath)
    || finalTarget.scopeRelativePath !== target.scopeRelativePath
  ) throw new Error('workspace_tree_directory_path_changed')
  const finalIdentity = authority.captureHostReadablePathIdentity({
    context,
    target: finalTarget,
    allowedKinds: ['directory'],
  })
  if (!sameDirectorySnapshotIdentity(expectedIdentity, finalIdentity)) {
    throw new Error('workspace_tree_directory_identity_changed')
  }
  return nodes
}

async function listAuthorizedWorkspaceTree(input: Readonly<{
  authority: WorkspaceFilesystemAuthorityPort
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  rootPath: string
  maxDepth?: number
}>): Promise<WorkspaceFileNode[]> {
  const maxDepth = Number.isFinite(input.maxDepth)
    ? Math.max(1, Math.trunc(input.maxDepth as number))
    : WORKSPACE_TREE_DEFAULT_MAX_DEPTH
  const expectedIdentity = input.authority.captureHostReadablePathIdentity({
    context: input.context,
    target: input.target,
    allowedKinds: ['directory'],
  })
  return readAuthorizedWorkspaceDirectory(
    input.authority,
    input.context,
    input.target,
    expectedIdentity,
    input.rootPath,
    0,
    maxDepth,
    maxDepth === 1 ? null : { remaining: WORKSPACE_TREE_MAX_NODES },
  )
}

export function registerWorkspaceHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
  dependencies: WorkspaceHandlerDependencies = {},
) {
  const registry = dependencies.registry ?? createDefaultRegistry()
  const manager = dependencies.manager ?? new WorkspaceManager()
  const selectorTokens = new MainPathSelectorTokenStore()
  const authorityDependencies: MainOwnedWorkspaceAuthorityDependencies = {
    loadWorkspaces: () => registry.loadWorkspaces(),
  }
  const filesystemAuthority = dependencies.filesystemAuthority
    ?? createMainOwnedWorkspaceFilesystemAuthorityPort(authorityDependencies)
  const directoryPages = new WorkspaceDirectoryPageReader()
  const directoryPageSenders = new WeakSet<Electron.WebContents>()
  const watchFileSystem = dependencies.watchFileSystem
    ?? ((filename, options, listener) => fs.watch(filename, options, listener))
  const loadDocumentContextPreview = dependencies.loadDocumentContextPreview
    ?? (async (workspacePath: string) => {
      const result = await waitForScheduledDocumentContextProjectionRefreshForWorkspace(workspacePath)
      if (!result.ok) {
        throw new Error(result.reason)
      }
      return result.projection
    })
  const handle = <Args extends unknown[], Result>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: Args) => Result,
  ) => ipcMain.handle(channel, (event, ...args: Args) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return listener(event, ...args)
  })

  const resolveWorkspaceInvocation = (
    record: Record<string, unknown>,
    accessMode: 'read-only' | 'workspace-write',
  ) => {
    const requestContext = optionalContext(record.context)
    const workspaceSelector = selector(record)
    let workspace: ReturnType<typeof resolveMainOwnedRegisteredWorkspace>
    let context: ToolExecutionContext
    try {
      workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, workspaceSelector)
      context = issueMainOwnedWorkspaceContext(authorityDependencies, {
        workspaceId: workspace.id,
        folderPath: workspace.path,
        accessMode,
        sessionId: requestContext?.sessionId,
        actor: requestContext?.actor ?? 'user',
        persistence: 'workspace',
      })
    } catch (registeredWorkspaceError) {
      try {
        const resolved = resolveMainProvisionedSessionWorktreeWorkspace({
          sessionId: requestContext?.sessionId,
          workspaceId: requestContext?.workspaceId,
          workspaceRoot: requestContext?.workspaceRoot,
          folderPath: record.folderPath,
          accessMode,
          actor: requestContext?.actor ?? 'user',
          persistence: 'workspace',
        })
        workspace = resolved.workspace
        context = resolved.context
      } catch {
        throw registeredWorkspaceError
      }
    }
    return { record, workspace, context, requestContext }
  }
  const withWorkspace = async <Result>(
    payload: unknown,
    accessMode: 'read-only' | 'workspace-write',
    allowedKeys: readonly string[],
    operation: (input: ReturnType<typeof resolveWorkspaceInvocation>) => Result,
  ): Promise<Awaited<Result>> => {
    const invocation = resolveWorkspaceInvocation(exactObject(payload, allowedKeys), accessMode)
    try {
      return await operation(invocation)
    } finally {
      releaseMainWorkspaceToolExecutionContext(invocation.context)
    }
  }

  registerWorkspaceOfficePreviewHandlers({ handle, withWorkspace })
  registerChatStoredAttachmentPreviewHandlers({ handle, window: windowGetter,
    assertCurrent: event => assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation),
  })
  registerWorktreeManagementHandlers({ handle, resolveWorkspace: (input) => resolveMainOwnedRegisteredWorkspace(authorityDependencies, input) })
  registerProjectMemoryHandlers({ handle })
  registerWorkspaceCollectionEditorHandlers({ handle, registry, windowGetter })
  registerWorkspaceGitTrustHandlers({
    handle,
    resolveWorkspace: input => resolveMainOwnedRegisteredWorkspace(authorityDependencies, input),
    windowGetter,
    assertCurrent: event => assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation),
  })
  handle('workspace:select-folder', () => registry.selectFolderDetails(windowGetter()))
  handle('workspace:select-and-register', () => registry.selectAndRegisterWorkspace(windowGetter()))
  handle('workspace:register-dropped', (_event, payload) => {
    const record = exactObject(payload, ['path'])
    const targetPath = requiredString(record.path, 'workspace_dropped_path')
    return registry.registerDroppedWorkspace ? registry.registerDroppedWorkspace(targetPath) : Promise.resolve(null)
  })
  handle(WORKSPACE_COLLECTION_CHANNELS.read, () => readWorkspaceCollections())
  handle(WORKSPACE_COLLECTION_CHANNELS.save, (event, input: unknown) => {
    const snapshot = saveWorkspaceCollection(input, registry.loadWorkspaces())
    try {
      if (event.sender?.isDestroyed?.() !== true) {
        event.sender?.send?.(WORKSPACE_COLLECTION_CHANNELS.changed, snapshot)
      }
    } catch {
      // Collection persistence already succeeded on disk.
    }
    return snapshot
  })
  handle(WORKSPACE_COLLECTION_CHANNELS.delete, async (event, input: unknown) => {
    const plan = prepareWorkspaceCollectionDeletion(input, readWorkspaceCollections())
    for (const workspaceId of plan.candidateWorkspaceIdsToRemove) {
      for (const state of watchers.values()) {
        if (state.workspaceId === workspaceId) stopWatch(state.watchKey)
      }
      if (workspaceId === DEFAULT_LOCAL_WORKSPACE_ID) {
        registry.updateDefaultLocalSpace({ defaultWorkspaceHidden: true })
        continue
      }
      if (registry.loadWorkspaces().some((workspace) => workspace.id === workspaceId)) {
        await registry.removeWorkspace(workspaceId)
      }
    }
    const latestCollections = readWorkspaceCollections()
    const snapshot = {
      ...latestCollections,
      collections: plan.nextCollectionsSnapshot.collections,
    }
    const { updateConfig } = await import('../../services/config/config-store')
    updateConfig({ workspaceCollections: snapshot })
    try {
      if (event.sender?.isDestroyed?.() !== true) {
        event.sender?.send?.(WORKSPACE_COLLECTION_CHANNELS.changed, snapshot)
      }
    } catch {
      // Collection persistence already succeeded on disk.
    }
    return {
      snapshot,
      workspaces: registry.loadWorkspaces(),
    }
  })
  handle('workspace:list', () => registry.loadWorkspaces())
  handle('workspace:activate', (_event, payload) => registry.activateWorkspace(
    exactWorkspaceIdPayload(payload, true),
  ))
  handle('workspace:remove', (_event, payload) => {
    const workspaceId = exactWorkspaceIdPayload(payload, false)
    if (!workspaceId) throw new Error('workspace_registry_id_invalid')
    for (const state of watchers.values()) if (state.workspaceId === workspaceId) stopWatch(state.watchKey)
    return registry.removeWorkspace(workspaceId)
  })
  handle('workspace:ensure-default-local', (_event, payload?: unknown) => {
    if (payload === undefined) return registry.ensureDefaultLocalWorkspace()
    let record: Record<string, unknown>
    try { record = exactObject(payload, ['force']) } catch {
      throw new Error('workspace_registry_request_invalid')
    }
    if (record.force !== undefined && typeof record.force !== 'boolean') {
      throw new Error('workspace_registry_request_invalid')
    }
    return registry.ensureDefaultLocalWorkspace({ force: record.force === true })
  })
  handle('workspace:local-space:get', () => registry.getDefaultLocalSpaceInfo())
  handle('workspace:external-import:select-source', async (event) => {
    const selected = await registry.selectFolderDetails(windowGetter())
    if (!selected?.path) return null
    return selectorTokens.issue({
      purpose: 'external-import-source',
      ownerId: rendererOwnerId(event),
      absolutePath: selected.path,
    })
  })
  handle('workspace:external-import:register-drop', (event, payload) => {
    const record = exactObject(payload, ['sourcePath'])
    return selectorTokens.issue({
      purpose: 'external-import-source',
      ownerId: rendererOwnerId(event),
      absolutePath: requiredString(record.sourcePath, 'workspace_external_import_source'),
    })
  })
  handle('workspace:local-space:select-root', async (event) => {
    const selected = await registry.selectFolderDetails(windowGetter())
    if (!selected?.path) return null
    return selectorTokens.issue({
      purpose: 'local-space-root',
      ownerId: rendererOwnerId(event),
      absolutePath: selected.path,
    })
  })
  handle('workspace:local-space:update', (event, payload) => {
    const record = exactObject(payload, [
      'rootSelectorToken',
      'rootWorkspaceId',
      'defaultWorkspaceId',
      'defaultWorkspaceHidden',
    ])
    const update: Parameters<MainWorkspaceRegistryControl['updateDefaultLocalSpace']>[0] = {}
    if (record.rootSelectorToken !== undefined && record.rootWorkspaceId !== undefined) {
      throw new Error('workspace_local_space_root_selector_ambiguous')
    }
    let lease: ReturnType<MainPathSelectorTokenStore['consume']> | null = null
    try {
      if (record.rootSelectorToken !== undefined) {
        lease = selectorTokens.consume({
          purpose: 'local-space-root',
          ownerId: rendererOwnerId(event),
          token: requiredString(record.rootSelectorToken, 'workspace_local_space_root_selector', 512),
        })
        if (!lease.isCurrent()) throw new Error('workspace_local_space_root_changed')
        update.rootPath = lease.absolutePath
      } else if (record.rootWorkspaceId !== undefined) {
        update.rootPath = resolveMainOwnedRegisteredWorkspace(authorityDependencies, {
          workspaceId: requiredString(record.rootWorkspaceId, 'workspace_registry_id', 512),
        }).path
      }
      if (record.defaultWorkspaceId !== undefined) {
        if (record.defaultWorkspaceId === null) {
          update.defaultWorkspacePath = null
        } else {
          update.defaultWorkspacePath = resolveMainOwnedRegisteredWorkspace(authorityDependencies, {
            workspaceId: requiredString(record.defaultWorkspaceId, 'workspace_registry_id', 512),
          }).path
        }
      }
      if (record.defaultWorkspaceHidden !== undefined) {
        if (typeof record.defaultWorkspaceHidden !== 'boolean') {
          throw new Error('workspace_local_space_visibility_invalid')
        }
        update.defaultWorkspaceHidden = record.defaultWorkspaceHidden
      }
      if (Object.keys(update).length === 0) throw new Error('workspace_local_space_update_empty')
      if (lease && !lease.isCurrent()) throw new Error('workspace_local_space_root_changed')
      return registry.updateDefaultLocalSpace(update)
    } finally {
      lease?.release()
    }
  })

  handle('workspace:get-branches', (_event, payload) => {
    const record = typeof payload === 'string'
      ? { folderPath: payload }
      : exactObject(payload, ['workspaceId', 'folderPath'])
    const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, record)
    return manager.getBranches(workspace.path)
  })
  handle('workspace:get-status', (_event, payload) => {
    const record = typeof payload === 'string'
      ? { folderPath: payload }
      : exactObject(payload, ['workspaceId', 'folderPath'])
    const workspace = resolveMainOwnedRegisteredWorkspaceForStatus(authorityDependencies, record)
    return manager.getStatus(workspace.path).then(
      status => ({ ...status, gitStatusError: undefined }),
      error => {
        // A restored directory can be opened even when Git inspection fails.
        resolveMainOwnedRegisteredWorkspace(authorityDependencies, record)
        return { workspaceAvailability: 'available', gitStatusError: error instanceof Error ? error.message : String(error) }
      },
    )
  })
  handle('workspace:detect-git', (_event, payload) => {
    const record = typeof payload === 'string'
      ? { folderPath: payload }
      : exactObject(payload, ['workspaceId', 'folderPath'])
    const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, record)
    return Promise.all([
      manager.detectGitInfo(workspace.path),
      manager.getStatus(workspace.path),
    ]).then(([gitInfo, status]) => ({ ...gitInfo, ...status, branch: status.branch ?? gitInfo.branch }))
  })

  handle('workspace:list-files', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'maxDepth', 'context'],
    ({ record, workspace, context }) => {
      const target = filesystemAuthority.resolvePathWithinToolExecutionContext(context, '.', 'read')
      const depth = typeof record.maxDepth === 'number' ? record.maxDepth : undefined
      return listAuthorizedWorkspaceTree({
        authority: filesystemAuthority,
        context,
        target,
        rootPath: workspace.path,
        ...(depth === undefined ? {} : { maxDepth: depth }),
      })
    },
  ))
  handle('workspace:document-context-preview', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'context'],
    ({ workspace }) => loadDocumentContextPreview(workspace.path),
  ))
  handle('workspace:list-directory', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'relativePath', 'context'],
    ({ record, workspace, context }) => {
      const target = filesystemAuthority.resolvePathWithinToolExecutionContext(
        context,
        typeof record.relativePath === 'string' ? record.relativePath : '.',
        'read',
      )
      return listAuthorizedWorkspaceTree({
        authority: filesystemAuthority,
        context,
        target,
        rootPath: workspace.path,
        maxDepth: 1,
      })
    },
  ))
  handle('workspace:close-directory-page', (event, cursor: unknown) => directoryPages.close(event.sender.id, cursor))
  handle('workspace:list-directory-page', async (event, payload) => {
    const sender = event.sender
    const senderId = sender.id
    if (!directoryPageSenders.has(sender) && sender.once) {
      directoryPageSenders.add(sender)
      const close = () => { void directoryPages.closeSender(senderId).catch(error => console.warn('[Workspace] Directory cursor cleanup failed:', error)) }
      sender.once('destroyed', close)
      sender.on('did-navigate', close)
      sender.on('render-process-gone', close)
    }
    try {
      return await withWorkspace(payload, 'read-only', ['folderPath', 'relativePath', 'cursor', 'context'], ({ record, workspace, context }) => {
        if (record.relativePath !== undefined && typeof record.relativePath !== 'string') throw new Error('workspace_relative_path_invalid')
        return directoryPages.read({ authority: filesystemAuthority, context, rootPath: workspace.path, senderId,
          relativePath: typeof record.relativePath === 'string' ? record.relativePath : '', cursor: record.cursor })
      })
    } catch (error) {
      // A foreign cursor is still owned by its original caller in this window.
      if (!(error instanceof Error && error.message === 'workspace_directory_cursor_owner_changed')
        && payload && typeof payload === 'object' && 'cursor' in payload) {
        const context = 'context' in payload ? payload.context : undefined
        await directoryPages.close(senderId, payload.cursor, {
          folderPath: 'folderPath' in payload ? payload.folderPath : undefined,
          sessionId: context && typeof context === 'object' && 'sessionId' in context ? context.sessionId : undefined,
        })
      }
      throw error
    }
  })
  handle('workspace:list-directories', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'relativePaths', 'context'],
    async ({ record, workspace, context }) => {
      if (
        !Array.isArray(record.relativePaths)
        || record.relativePaths.some((value) => typeof value !== 'string')
      ) {
        throw new Error('workspace_directory_paths_invalid')
      }

      const seen = new Set<string>()
      const listings: WorkspaceDirectoryListing[] = []
      for (const rawRelativePath of record.relativePaths as string[]) {
        const target = filesystemAuthority.resolvePathWithinToolExecutionContext(
          context,
          rawRelativePath || '.',
          'read',
        )
        const relativePath = target.scopeRelativePath === '.'
          ? ''
          : target.scopeRelativePath.replace(/\\/gu, '/')
        if (seen.has(relativePath)) continue
        seen.add(relativePath)
        listings.push({
          relativePath,
          nodes: await listAuthorizedWorkspaceTree({
            authority: filesystemAuthority,
            context,
            target,
            rootPath: workspace.path,
            maxDepth: 1,
          }),
        })
      }
      return listings
    },
  ))
  // A conversation without a registered project owns a private session-work directory.
  // Only the three preview operations below may use this binding. It never grants write or listing access.
  const withMediaPreview = async <Result>(
    payload: unknown,
    accessMode: 'read-only',
    allowedKeys: readonly string[],
    operation: (input: ReturnType<typeof resolveWorkspaceInvocation>) => Result,
  ): Promise<Awaited<Result>> => {
    const record = exactObject(payload, allowedKeys)
    const request = optionalContext(record.context)
    if (request?.source === 'chat' && request.actor === 'user'
      && typeof request.sessionId === 'string' && request.sessionId.trim() && typeof request.workspaceRoot === 'string'
      && typeof record.folderPath === 'string' && typeof record.relativePath === 'string'
      && /^generated-(?:images|videos|audio|3d)[/\\][^/\\:\0]+\.(?:png|jpe?g|webp|gif|mp4|webm|wav|glb)$/iu.test(record.relativePath)) {
      const sessionId = request.sessionId
      let binding
      try { binding = resolveMainSessionExecutionDirectory(sessionId, { create: false }) }
      catch { /* A registered project can also have a generated media folder. */ }
      if (binding && (request.workspaceId == null || request.workspaceId === binding.workspaceId)
        && [record.folderPath, request.workspaceRoot].every(root => path.isAbsolute(root)
          && normalizeFilesystemPathForComparison(root) === normalizeFilesystemPathForComparison(binding.canonicalPath))) {
        const context = issueMainSessionDirectoryContext(binding, { sessionId, accessMode, actor: 'user', persistence: 'workspace' })
        const workspace = { id: binding.workspaceId, name: binding.workspaceId, path: binding.canonicalPath, branch: '' }
        try { return await operation({ record, context, workspace, requestContext: request }) }
        finally { releaseMainWorkspaceToolExecutionContext(context) }
      }
    }
    return withWorkspace(payload, accessMode, allowedKeys, operation)
  }
  handle(CHAT_FILE_METADATA_CHANNEL, (_event, payload) => withMediaPreview(
    payload, 'read-only', ['folderPath', 'relativePath', 'context'],
    ({ record, context }) => manager.getChatFileMetadataAuthorized(context, resolvePathWithinToolExecutionContext(
      context, requiredString(record.relativePath, 'workspace_relative_path'), 'read',
    )),
  ))
  handle(CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL, (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'relativePath', 'context', 'retainOriginal'],
    ({ record, context }) => manager.captureChatFileAttachmentAuthorized(context, resolvePathWithinToolExecutionContext(
      context, requiredString(record.relativePath, 'workspace_relative_path'), 'read',
    ), record.retainOriginal === true),
  ))
  handle(CHAT_FILE_CAPTURE_LOCAL_CHANNEL, (_event, payload) => {
    const record = exactObject(payload, ['sourcePath'])
    return retainSelectedChatFileAttachment(requiredString(record.sourcePath, 'chat_file_path', 32_767))
  })
  handle(CHAT_DIRECTORY_CAPTURE_LOCAL_CHANNEL, (_event, payload) => {
    const record = exactObject(payload, ['sourcePath'])
    return captureChatDirectoryQuoteFromPath(
      requiredString(record.sourcePath, 'chat_file_path', 32_767),
      registry.loadWorkspaces(),
    )
  })
  handle(CHAT_SELECT_DIRECTORIES_CHANNEL, async () => {
    const win = windowGetter()
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory', 'multiSelections'] }
    const selected = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (selected.canceled || !selected.filePaths.length) return []
    const workspaces = registry.loadWorkspaces()
    const quotes = []
    for (const dirPath of selected.filePaths) {
      const quote = await captureChatDirectoryQuoteFromPath(dirPath, workspaces)
      if (quote) quotes.push(quote)
    }
    return quotes
  })
  handle(CHAT_WORKSPACE_DIRECTORY_QUOTE_CHANNEL, (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'relativePath', 'context'],
    ({ record, context }) => captureWorkspaceDirectoryQuoteAuthorized({
      context,
      target: resolvePathWithinToolExecutionContext(
        context,
        requiredString(record.relativePath, 'workspace_relative_path'),
        'read',
      ),
    }),
  ))
  handle('workspace:read-scene', (_event, payload) => withMediaPreview(
    payload, 'read-only', ['folderPath', 'relativePath', 'context', 'revision'],
    ({ record, context }) => readWorkspaceScene(context, requiredString(record.relativePath, 'workspace_relative_path'), record.revision),
  ))
  handle('workspace:read-file', (_event, payload) => withMediaPreview(
    payload, 'read-only', ['folderPath', 'relativePath', 'context', 'fullText', 'revision'],
    ({ record, context }) => {
      const target = resolvePathWithinToolExecutionContext(
        context,
        requiredString(record.relativePath, 'workspace_relative_path'),
        'read',
      )
      try {
        if (record.fullText !== undefined && typeof record.fullText !== 'boolean') throw new Error('workspace_file_read_mode_invalid')
        if (record.revision !== undefined) {
          if (typeof record.revision !== 'string' || !/^[a-f0-9]{64}$/u.test(record.revision)) throw new Error('workspace_file_revision_invalid')
          return manager.readFileAuthorized(context, target, record.fullText === true, record.revision)
        }
        return record.fullText === true ? manager.readFileAuthorized(context, target, true) : manager.readFileAuthorized(context, target)
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          // Electron invoke preserves the message, not custom Error fields.
          throw new Error('workspace_file_not_found', { cause: error })
        }
        if (error instanceof Error && 'guardCode' in error && error.guardCode === 'host_authorized_unsupported_object_kind') {
          throw new Error('目标不是文件', { cause: error })
        }
        throw error
      }
    },
  ))
  handle('workspace:read-text-window', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'relativePath', 'startLine', 'maxLines', 'context'],
    ({ record, context }) => manager.readTextFileWindowAuthorized(
      context,
      resolvePathWithinToolExecutionContext(
        context,
        requiredString(record.relativePath, 'workspace_relative_path'),
        'read',
      ),
      {
        ...(typeof record.startLine === 'number' ? { startLine: record.startLine } : {}),
        ...(typeof record.maxLines === 'number' ? { maxLines: record.maxLines } : {}),
      },
    ),
  ))
  handle('workspace:search-text-file', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'relativePath', 'query', 'maxMatches', 'context'],
    async ({ record, workspace, context }) => {
      const target = resolvePathWithinToolExecutionContext(
        context,
        requiredString(record.relativePath, 'workspace_relative_path'),
        'read',
      )
      return manager.searchTextFileAuthorized(
        context,
        target,
        requiredString(record.query, 'workspace_search_query', Number.MAX_SAFE_INTEGER),
        typeof record.maxMatches === 'number' ? { maxMatches: record.maxMatches } : undefined,
      )
    },
  ))

  const withMediaLifetime = async <Result>(event: IpcMainInvokeEvent, run: (signal: AbortSignal) => Promise<Result>): Promise<Result> => {
    const controller = new AbortController()
    const cancel = () => controller.abort(new Error('workspace_media_owner_closed'))
    const contents = event.sender
    contents.once('destroyed', cancel)
    contents.once('render-process-gone', cancel)
    try {
      if (contents.isDestroyed()) cancel()
      controller.signal.throwIfAborted()
      return await run(controller.signal)
    } finally {
      contents.removeListener('destroyed', cancel)
      contents.removeListener('render-process-gone', cancel)
    }
  }

  handle('workspace:probe-media', (event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'relativePath', 'context'],
    ({ record, workspace, context }) => withMediaLifetime(event, async (signal) => {
      const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'read')
      return manager.probeMediaFile(workspace.path, target.scopeRelativePath, manager.authorizeMediaSource(context, target, signal))
    }),
  ))

  for (const [channel, action] of [
    ['workspace:transcribe-media', 'transcribe'],
    ['workspace:extract-ocr-text', 'ocr'],
    ['workspace:convert-document-structure', 'convert'],
  ] as const) {
    handle(channel, (event, payload) => withWorkspace(
      payload, 'workspace-write', ['folderPath', 'relativePath', 'context'],
      ({ record, workspace, context }) => withMediaLifetime(event, async (signal) => {
        const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'read')
        const source = manager.authorizeMediaSource(context, target, signal)
        if (action === 'transcribe') return manager.transcribeMedia(workspace.path, target.scopeRelativePath, { source, requestedBy: 'files-view', outputContext: context })
        if (action === 'ocr') return manager.extractOcrText(workspace.path, target.scopeRelativePath, { source, requestedBy: 'files-view', outputContext: context })
        return manager.convertDocumentStructure(workspace.path, target.scopeRelativePath, { source, requestedBy: 'files-view', outputContext: context })
      }),
    ))
  }
  handle('workspace:extract-keyframes', (event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'relativePath', 'mode', 'intervalSeconds', 'context'],
    ({ record, workspace, context }) => withMediaLifetime(event, async (signal) => {
      const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'read')
      const mode: WorkspaceKeyframeMode = record.mode === 'interval' ? 'interval' : 'scene'
      return manager.extractKeyframes(workspace.path, target.scopeRelativePath, {
        source: manager.authorizeMediaSource(context, target, signal),
        requestedBy: 'files-view',
        mode,
        ...(typeof record.intervalSeconds === 'number' ? { intervalSeconds: record.intervalSeconds } : {}),
        outputContext: context,
      })
    }),
  ))
  const edits = new Map<string, AbortController>()
  handle('workspace:cancel-media-edit', (event, payload) => {
    const { requestId } = exactObject(payload, ['requestId'])
    const id = requiredString(requestId, 'media_edit_id')
    edits.get(event.sender.id + '/' + id)?.abort(new Error('media_edit_cancelled'))
  })
  handle('workspace:edit-media-copy', (event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'relativePath', 'edit', 'context', 'requestId'],
    ({ record, workspace, context }) => withMediaLifetime(event, async signal => {
      const edit = parseMediaEdit(record.edit)
      const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'read')
      const key = event.sender.id + '/' + requiredString(record.requestId, 'media_edit_id')
      if (edits.has(key)) throw new Error('media_edit_in_progress')
      const cancel = new AbortController()
      edits.set(key, cancel)
      try {
        const source = manager.authorizeMediaSource(context, target, AbortSignal.any([signal, cancel.signal]))
        return await manager.editWorkspaceMediaCopy(workspace.path, source, edit)
      } finally { edits.delete(key) }
    }),
  ))
  handle('workspace:transcode-media-compatible-copy', (event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'relativePath', 'context'],
    ({ record, workspace, context }) => withMediaLifetime(event, async (signal) => {
      const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'read')
      return manager.transcodeMediaCompatibleCopy(workspace.path, target.scopeRelativePath, {
        source: manager.authorizeMediaSource(context, target, signal),
        outputContext: context,
      })
    }),
  ))
  handle('workspace:ensure-media-compatible', (event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'relativePath', 'dryRun', 'context'],
    ({ record, workspace, context }) => withMediaLifetime(event, async (signal) => {
      const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'read')
      return manager.ensureMediaCompatible(workspace.path, target.scopeRelativePath, {
        source: manager.authorizeMediaSource(context, target, signal),
        dryRun: record.dryRun === true,
        outputContext: context,
      })
    }),
  ))
  handle('workspace:batch-process', (event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'relativePaths', 'operation', 'keyframeMode', 'intervalSeconds', 'context'],
    ({ record, workspace, context }) => withMediaLifetime(event, async (signal) => {
      if (!Array.isArray(record.relativePaths) || record.relativePaths.some(value => typeof value !== 'string')) {
        throw new Error('workspace_batch_paths_invalid')
      }
      const allowedOperations = new Set<WorkspaceBatchOperation>([
        'ensure-media-compatible', 'extract-keyframes', 'transcribe-media', 'extract-ocr', 'convert-doc-structure',
      ])
      if (typeof record.operation !== 'string' || !allowedOperations.has(record.operation as WorkspaceBatchOperation)) {
        throw new Error('workspace_batch_operation_invalid')
      }
      const sources = new Map<string, WorkspaceMediaBatchSource>()
      for (const value of record.relativePaths as string[]) {
        signal.throwIfAborted()
        let relativePath = value.replace(/\\/gu, '/').replace(/^\.\//u, '')
        try {
          const target = resolvePathWithinToolExecutionContext(context, requiredString(value, 'workspace_relative_path'), 'read')
          relativePath = target.scopeRelativePath
          if (!sources.has(relativePath)) sources.set(relativePath, { relativePath, source: manager.authorizeMediaSource(context, target, signal) })
        } catch (error) {
          if (!sources.has(relativePath)) sources.set(relativePath, { relativePath, error: error instanceof Error ? error.message : String(error) })
        }
        // Yield between independent preparations without limiting the batch total.
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      signal.throwIfAborted()
      return manager.batchProcessResources(workspace.path, [...sources.values()], record.operation as WorkspaceBatchOperation, {
        signal,
        requestedBy: 'files-view',
        keyframeMode: record.keyframeMode === 'interval' ? 'interval' : 'scene',
        ...(typeof record.intervalSeconds === 'number' ? { intervalSeconds: record.intervalSeconds } : {}),
        outputContext: context,
      })
    }),
  ))
  handle('workspace:get-resource-index', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'relativePath', 'context'],
    ({ record, workspace, context }) => {
      const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'read')
      return manager.getResourceIndexSnapshot(workspace.path, target.scopeRelativePath)
    },
  ))

  handle('workspace:watch-files', (_event, payload) => {
    const record = exactObject(payload, ['folderPath', 'context', 'watchId'])
    const watchId = record.watchId === undefined ? undefined : requiredString(record.watchId, 'workspace_watch_id', 512)
    const { workspace, context } = resolveWorkspaceInvocation(record, 'read-only')
    const watchKey = JSON.stringify([workspace.id, watchId ?? 'legacy'])
    let transferred = false
    try {
      const rootTarget = filesystemAuthority.resolvePathWithinToolExecutionContext(context, '.', 'read')
      const rootIdentity = filesystemAuthority.captureHostReadablePathIdentity({
        context,
        target: rootTarget,
        allowedKinds: ['directory'],
      })
      const win = windowGetter()
      if (!win) throw new Error('workspace_window_unavailable')
      if (win.isDestroyed() || win.webContents.isDestroyed()) {
        throw new Error('workspace_window_unavailable')
      }
      stopWatch(watchKey)
      let recursive = true
      let watcher: fs.FSWatcher
      let state: WatchState | undefined
      const callback = (eventType: string, filename: string | Buffer | null) => {
        if (state) enqueueWatch(
          state,
          eventType === 'rename' || eventType === 'change' ? eventType : 'unknown',
          filename,
        )
      }
      try {
        watcher = watchFileSystem(workspace.path, { recursive: true }, callback)
      } catch {
        recursive = false
        watcher = watchFileSystem(workspace.path, {}, callback)
      }
      const stopWhenWindowCloses = () => stopWatch(watchKey)
      const contents = win.webContents
      win.once('closed', stopWhenWindowCloses)
      contents.once('destroyed', stopWhenWindowCloses)
      state = {
        watchKey,
        watchId,
        workspaceId: workspace.id,
        workspacePath: workspace.path,
        watcher,
        window: win,
        recursive,
        events: new Map(),
        timer: null,
        context,
        rootTarget,
        rootIdentity,
        authority: filesystemAuthority,
        disposeWindowListeners: () => {
          win.removeListener('closed', stopWhenWindowCloses)
          contents.removeListener('destroyed', stopWhenWindowCloses)
        },
      }
      watchers.set(watchKey, state)
      transferred = true
      try {
        watcher.on('error', stopWhenWindowCloses)
        if (win.isDestroyed() || win.webContents.isDestroyed()) {
          throw new Error('workspace_window_unavailable')
        }
      } catch (error) {
        stopWatch(watchKey)
        throw error
      }
      return { workspacePath: workspace.path, recursive, ...(watchId ? { watchId } : {}) }
    } finally {
      if (!transferred) releaseMainWorkspaceToolExecutionContext(context)
    }
  })
  handle('workspace:unwatch-files', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'context', 'watchId'],
    ({ workspace, record }) => {
      const watchId = record.watchId === undefined ? 'legacy' : requiredString(record.watchId, 'workspace_watch_id', 512)
      return { workspacePath: workspace.path, stopped: stopWatch(JSON.stringify([workspace.id, watchId])) }
    },
  ))

  handle('workspace:write-file', (_event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'relativePath', 'content', 'expectedLastModifiedAt', 'context'],
    async ({ record, workspace, context, requestContext }) => {
      const target = resolvePathWithinToolExecutionContext(
        context,
        requiredString(record.relativePath, 'workspace_relative_path'),
        'write',
      )
      const result = await manager.writeFileAsync(
        workspace.path,
        target.scopeRelativePath,
        typeof record.content === 'string' ? record.content : '',
        typeof record.expectedLastModifiedAt === 'number' ? record.expectedLastModifiedAt : null,
        requestContext,
      )
      invalidateDocumentContextProjectionCache(workspace.path)
      return result
    },
  ))

  const createHandler = (
    channel: 'workspace:create-file' | 'workspace:create-folder',
    kind: 'file' | 'folder',
  ) => handle(channel, (_event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'relativePath', 'content', 'collisionStrategy', 'context'],
    ({ record, workspace, context, requestContext }) => {
      const target = resolvePathWithinToolExecutionContext(
        context,
        requiredString(record.relativePath, 'workspace_relative_path'),
        'write',
      )
      const options = { collisionStrategy: collisionStrategy(record.collisionStrategy), context: requestContext }
      const result = kind === 'file'
        ? manager.createFile(workspace.path, target.scopeRelativePath, typeof record.content === 'string' ? record.content : '', options)
        : manager.createFolder(workspace.path, target.scopeRelativePath, options)
      invalidateDocumentContextProjectionCache(workspace.path)
      return result
    },
  ))
  createHandler('workspace:create-file', 'file')
  createHandler('workspace:create-folder', 'folder')

  handle('workspace:rename-entry', (_event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'relativePath', 'nextName', 'collisionStrategy', 'context'],
    ({ record, workspace, context, requestContext }) => {
      const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'write')
      const nextName = requiredString(record.nextName, 'workspace_entry_name', 255)
      if (nextName === '.' || nextName === '..' || nextName.includes('/') || nextName.includes('\\')) {
        throw new Error('workspace_entry_name_invalid')
      }
      const result = manager.renameEntry(workspace.path, target.scopeRelativePath, nextName, {
        collisionStrategy: collisionStrategy(record.collisionStrategy),
        context: requestContext,
      })
      invalidateDocumentContextProjectionCache(workspace.path)
      return result
    },
  ))
  handle('workspace:delete-entry', (_event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'relativePath', 'permanent', 'context'],
    ({ record, workspace, context, requestContext }) => {
      const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'write')
      if (target.scopeRelativePath === '.') throw new Error('workspace_root_mutation_forbidden')
      const result = manager.deleteEntry(workspace.path, target.scopeRelativePath, {
        permanent: record.permanent === true,
        context: requestContext,
      })
      invalidateDocumentContextProjectionCache(workspace.path)
      return result
    },
  ))

  for (const [channel, operation] of [
    ['workspace:move-entry', 'move'],
    ['workspace:copy-entry', 'copy'],
  ] as const) {
    handle(channel, (_event, payload) => withWorkspace(
      payload, 'workspace-write', ['folderPath', 'relativePath', 'targetParentPath', 'nextName', 'collisionStrategy', 'context'],
      ({ record, workspace, context, requestContext }) => {
        const source = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), operation === 'copy' ? 'read' : 'write')
        const parent = resolvePathWithinToolExecutionContext(context, typeof record.targetParentPath === 'string' ? record.targetParentPath : '.', 'write')
        const nextName = typeof record.nextName === 'string' ? record.nextName : undefined
        const options = { collisionStrategy: collisionStrategy(record.collisionStrategy), context: requestContext }
        const result = operation === 'move'
          ? manager.moveEntry(workspace.path, source.scopeRelativePath, parent.scopeRelativePath, nextName, options)
          : manager.copyEntry(workspace.path, source.scopeRelativePath, parent.scopeRelativePath, nextName, options)
        invalidateDocumentContextProjectionCache(workspace.path)
        return result
      },
    ))
  }

  handle('workspace:path-operation:start', (event, payload) => {
    const record = exactObject(payload, [
      'operation',
      'folderPath',
      'relativePath',
      'targetParentPath',
      'nextName',
      'permanent',
      'collisionStrategy',
      'context',
    ])
    if (record.operation !== 'copy' && record.operation !== 'move' && record.operation !== 'delete') {
      throw new Error('workspace_path_operation_invalid')
    }
    const requestContext = optionalContext(record.context)
    const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, selector(record))
    const context = issueMainOwnedWorkspaceContext(authorityDependencies, {
      workspaceId: workspace.id,
      accessMode: 'workspace-write',
      sessionId: requestSessionId(requestContext),
      actor: requestContext?.actor ?? 'user',
      persistence: 'workspace',
    })
    let released = false
    const release = () => {
      if (released) return
      released = true
      releaseMainWorkspaceToolExecutionContext(context)
    }
    let transferred = false
    try {
      const params: WorkspacePathOperationJobStartParams = {
        operation: record.operation,
        folderPath: workspace.path,
        relativePath: requiredString(record.relativePath, 'workspace_relative_path'),
        ...(typeof record.targetParentPath === 'string'
          ? { targetParentPath: record.targetParentPath }
          : {}),
        ...(typeof record.nextName === 'string' ? { nextName: record.nextName } : {}),
        ...(record.permanent === true ? { permanent: true } : {}),
        collisionStrategy: collisionStrategy(record.collisionStrategy),
        context: requestContext,
      }
      const job = manager.startPathOperationJob(params, {
        sourceExecutionContext: context,
        targetExecutionContext: context,
        owner: pathOperationOwner(event, workspace.id, requestContext),
        release,
      })
      transferred = true
      return job
    } finally {
      if (!transferred) release()
    }
  })

  handle('workspace:external-import:start', (event, payload) => {
    const record = exactObject(payload, [
      'folderPath',
      'sourceToken',
      'targetParentPath',
      'nextName',
      'collisionStrategy',
      'context',
    ])
    const requestContext = optionalContext(record.context)
    const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, selector(record))
    const lease = selectorTokens.consume({
      purpose: 'external-import-source',
      ownerId: rendererOwnerId(event),
      token: requiredString(record.sourceToken, 'workspace_external_import_source_token', 512),
    })
    const targetContext = issueMainOwnedWorkspaceContext(authorityDependencies, {
      workspaceId: workspace.id,
      accessMode: 'workspace-write',
      sessionId: requestSessionId(requestContext),
      actor: requestContext?.actor ?? 'user',
      persistence: 'workspace',
    })
    let sourceContext: ReturnType<typeof issueMainWorkspaceToolExecutionContext> | null = null
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (sourceContext) releaseMainWorkspaceToolExecutionContext(sourceContext)
      releaseMainWorkspaceToolExecutionContext(targetContext)
      lease.release()
    }
    let transferred = false
    try {
      sourceContext = issueMainWorkspaceToolExecutionContext({
        workspaceId: `external-import-source:${workspace.id}`,
        rootPath: lease.rootPath,
        accessMode: 'read-only',
        revalidateRegistration: lease.isCurrent,
        sessionId: requestSessionId(requestContext),
        actor: requestContext?.actor ?? 'user',
        persistence: 'candidate',
      })
      const job = manager.startExternalImportJob({
        folderPath: workspace.path,
        sourceAbsolutePath: lease.absolutePath,
        ...(typeof record.targetParentPath === 'string'
          ? { targetParentPath: record.targetParentPath }
          : {}),
        ...(typeof record.nextName === 'string' ? { nextName: record.nextName } : {}),
        collisionStrategy: collisionStrategy(record.collisionStrategy),
        context: requestContext,
      }, {
        sourceExecutionContext: sourceContext,
        targetExecutionContext: targetContext,
        owner: pathOperationOwner(event, workspace.id, requestContext),
        release,
      })
      transferred = true
      return job
    } finally {
      if (!transferred) release()
    }
  })

  for (const [channel, action] of [
    ['workspace:path-operation:get', 'get'],
    ['workspace:path-operation:cancel', 'cancel'],
  ] as const) {
    handle(channel, (event, payload) => {
      const record = exactObject(payload, ['jobId', 'folderPath', 'context'])
      const requestContext = optionalContext(record.context)
      const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, selector(record))
      const owner = pathOperationOwner(event, workspace.id, requestContext)
      const jobId = requiredString(record.jobId, 'workspace_path_operation_job_id', 512)
      return action === 'get'
        ? manager.getPathOperationJob(jobId, owner)
        : manager.cancelPathOperationJob(jobId, owner)
    })
  }
  handle('workspace:path-operation:list', (event, payload) => {
    const record = exactObject(payload, ['folderPath', 'context'])
    const requestContext = optionalContext(record.context)
    const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, selector(record))
    return manager.listPathOperationJobs(
      workspace.path,
      pathOperationOwner(event, workspace.id, requestContext),
    )
  })

  handle('workspace:file-recovery:list', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'context'],
    ({ workspace, context }) => {
      resolvePathWithinToolExecutionContext(context, '.', 'read')
      return manager.listFileRecoveryItems(workspace.path, context)
    },
  ))
  handle('workspace:file-recovery:clear', (_event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'context'],
    ({ workspace, context, requestContext }) => {
      resolvePathWithinToolExecutionContext(context, '.', 'write')
      return manager.clearFileRecoveryItems(workspace.path, requestContext, context)
    },
  ))
  handle('workspace:file-recovery:delete', (_event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'recoveryIds', 'context'],
    ({ record, workspace, context, requestContext }) => {
      resolvePathWithinToolExecutionContext(context, '.', 'write')
      if (!Array.isArray(record.recoveryIds)) throw new Error('workspace_recovery_ids_invalid')
      const ids = record.recoveryIds.map((id) => requiredString(id, 'workspace_recovery_id', 512))
      return manager.deleteFileRecoveryItems(workspace.path, ids, requestContext, context)
    },
  ))
  for (const [channel, action] of [
    ['workspace:file-recovery:restore', 'restore'],
    ['workspace:file-recovery:redo', 'redo'],
  ] as const) {
    handle(channel, (_event, payload) => withWorkspace(
      payload, 'workspace-write', ['folderPath', 'recoveryId', 'collisionStrategy', 'context'],
      ({ record, workspace, context }) => {
        resolvePathWithinToolExecutionContext(context, '.', 'write')
        const id = requiredString(record.recoveryId, 'workspace_recovery_id', 512)
        return action === 'restore'
          ? manager.restoreFileRecoveryItem(workspace.path, id, {
              collisionStrategy: collisionStrategy(record.collisionStrategy),
              executionContext: context,
            })
          : manager.redoFileRecoveryItem(workspace.path, id, {
              collisionStrategy: collisionStrategy(record.collisionStrategy),
              executionContext: context,
            })
      },
    ))
  }
  handle('workspace:file-recovery:restore-group', (_event, payload) => withWorkspace(
    payload, 'workspace-write', ['folderPath', 'groupId', 'groupKey', 'collisionStrategy', 'context'],
    ({ record, workspace, context }) => {
      resolvePathWithinToolExecutionContext(context, '.', 'write')
      if (record.groupKey !== 'operationGroupId' && record.groupKey !== 'toolCallId') {
        throw new Error('workspace_recovery_group_key_invalid')
      }
      return manager.restoreFileRecoveryGroup(
        workspace.path,
        record.groupKey,
        requiredString(record.groupId, 'workspace_recovery_group_id', 512),
        {
          collisionStrategy: collisionStrategy(record.collisionStrategy),
          executionContext: context,
        },
      )
    },
  ))

  handle('workspace:get-file-diff', (_event, payload) => withWorkspace(
    payload, 'read-only', ['folderPath', 'relativePath', 'context'],
    ({ record, workspace, context }) => {
      const target = resolvePathWithinToolExecutionContext(context, requiredString(record.relativePath, 'workspace_relative_path'), 'read')
      return manager.getFileDiff(workspace.path, target.scopeRelativePath)
    },
  ))
  registerWorkspaceGitReviewHandlers({ handle, withWorkspace, manager, filesystemAuthority })
  registerFileAnnotationHandlers({ handle, withWorkspace, filesystemAuthority })
  registerWorkspaceUserFileHandlers({ handle, withWorkspace, filesystemAuthority, windowGetter })
  registerWorkspaceBrowserDevelopmentHandlers({ handle, withWorkspace, filesystemAuthority, terminals: dependencies.getUserTerminals ?? (() => undefined), isEnabled: () => isWorkbenchDomainEnabled('browserV1') })
  handle('workspace:list-changed-files', (_event, payload) => withWorkspace(
    typeof payload === 'string' ? { folderPath: payload } : payload,
    'read-only', ['folderPath', 'context'],
    ({ workspace, context }) => {
      resolvePathWithinToolExecutionContext(context, '.', 'read')
      return manager.listChangedFiles(workspace.path)
    },
  ))

  handle('workspace:switch-branch', async (_event, payload) => {
    const record = exactObject(payload, ['workspaceId', 'folderPath', 'branch'])
    const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, record)
    const branch = requiredString(record.branch, 'workspace_branch', 512)
    const branches = await manager.getBranches(workspace.path)
    if (!branches.includes(branch)) throw new Error('workspace_branch_not_listed')
    return manager.switchBranch(workspace.path, branch)
  })
  handle(WORKSPACE_GIT_CREATE_BRANCH_CHANNEL, async (_event, payload) => {
    const record = exactObject(payload, ['workspaceId', 'folderPath', 'branch'])
    const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, record)
    return manager.createBranch(workspace.path, requiredString(record.branch, 'workspace_branch', 512))
  })
  handle('workspace:ensure-session-worktree', async (_event, payload) => {
    const record = exactObject(payload, ['folderPath', 'workspaceId', 'sessionId'])
    const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, record)
    const sessionId = requiredString(record.sessionId, 'workspace_session_id', 512)
    const result = await manager.ensureSessionWorktree(workspace.path, sessionId, workspace.id)
    if (!bindMainProvisionedSessionWorktree({ sessionId, workspace: result.workspace })) {
      throw new Error('workspace_session_worktree_binding_unavailable')
    }
    return result
  })

  handle('workspace:resolve-work-context', (_event, payload) => {
    const record = exactObject(payload, ['id', 'name', 'path', 'branch', 'kind', 'basePath', 'baseWorkspaceId', 'sessionId'])
    const workspace = resolveMainOwnedRegisteredWorkspace(authorityDependencies, {
      workspaceId: record.id,
      folderPath: record.path,
    })
    return manager.resolveWorkspaceWorkContext(workspace)
  })
  handle('workspace:file-editor-preferences:get', () => manager.loadFileEditorPreferences())
  handle('workspace:file-editor-preferences:set', (_event, payload) => {
    const record = exactObject(payload, ['associations', 'resourceOverrides'])
    const associations = plainObject(record.associations)
    const resourceOverrides = plainObject(record.resourceOverrides)
    const validOpenKinds = new Set([
      'text', 'markdown', 'html', 'json', 'yaml', 'xml', 'csv', 'svg', 'image',
      'pdf', 'audio', 'video', 'binary', 'unknown', 'custom',
    ])
    const readMap = (value: Record<string, unknown>) => Object.fromEntries(
      Object.entries(value).filter(([key, openKind]) => (
        key.length <= 8_192 && typeof openKind === 'string' && validOpenKinds.has(openKind)
      )),
    ) as FileEditorPreferences['associations']
    return manager.saveFileEditorPreferences({
      associations: readMap(associations),
      resourceOverrides: readMap(resourceOverrides),
    })
  })
  handle('workspace:file-explorer-expanded-paths:get', (_event, payload) => withWorkspace(
    typeof payload === 'string' ? { folderPath: payload } : payload,
    'read-only', ['workspaceId', 'folderPath', 'context'],
    ({ workspace, context }) => {
      resolvePathWithinToolExecutionContext(context, '.', 'read')
      return manager.loadFileExplorerExpandedPaths(workspace.path)
    },
  ))
  handle('workspace:file-explorer-expanded-paths:set', (_event, payload) => withWorkspace(
    payload, 'read-only', ['workspaceId', 'folderPath', 'expandedPaths', 'context'],
    ({ record, workspace, context }) => {
      resolvePathWithinToolExecutionContext(context, '.', 'read')
      if (!Array.isArray(record.expandedPaths) || record.expandedPaths.some((value) => typeof value !== 'string')) {
        throw new Error('workspace_expanded_paths_invalid')
      }
      return manager.saveFileExplorerExpandedPaths(workspace.path, record.expandedPaths as string[])
    },
  ))
  handle('workspace:file-explorer-pinned-paths:get', (_event, payload) => withWorkspace(
    typeof payload === 'string' ? { folderPath: payload } : payload,
    'read-only', ['workspaceId', 'folderPath', 'context'],
    ({ workspace, context }) => {
      resolvePathWithinToolExecutionContext(context, '.', 'read')
      return manager.loadFileExplorerPinnedPaths(workspace.path)
    },
  ))
  handle('workspace:file-explorer-pinned-paths:set', (_event, payload) => withWorkspace(
    payload, 'read-only', ['workspaceId', 'folderPath', 'pinnedPaths', 'context'],
    ({ record, workspace, context }) => {
      resolvePathWithinToolExecutionContext(context, '.', 'read')
      if (!Array.isArray(record.pinnedPaths) || record.pinnedPaths.some((value) => typeof value !== 'string')) {
        throw new Error('workspace_pinned_paths_invalid')
      }
      return manager.saveFileExplorerPinnedPaths(workspace.path, record.pinnedPaths as string[])
    },
  ))

  for (const [channel, reveal] of [
    [WORKSPACE_REVEAL_IN_SYSTEM_CHANNEL, true],
    [WORKSPACE_OPEN_IN_SYSTEM_CHANNEL, false],
  ] as const) {
    handle(channel, async (_event, payload): Promise<WorkspaceSystemPathResult> => withWorkspace(
      payload, 'read-only', ['folderPath', 'relativePath', 'context'],
      async ({ record, context }) => {
        const relativePath = requiredWorkspaceSystemRelativePath(record.relativePath)
        const target = resolvePathWithinToolExecutionContext(context, relativePath, 'read')
        if (!fs.existsSync(target.absolutePath)) return { ok: false, message: 'path-not-found' }
        if (reveal && fs.statSync(target.absolutePath).isFile()) {
          shell.showItemInFolder(target.absolutePath)
          return { ok: true }
        }
        const error = await shell.openPath(target.absolutePath)
        return error ? { ok: false, message: error } : { ok: true }
      },
    ))
  }

  // An unregistered workspace path has no Renderer filesystem authority.
  // The native selection supplies consent for the exact delivered file only.
  handle(SELECT_DELIVERED_FILE_CHANNEL, async (_event, payload): Promise<WorkspaceSystemPathResult> => {
    const { absolutePath } = exactObject(payload, ['absolutePath'])
    if (typeof absolutePath !== 'string' || !path.isAbsolute(absolutePath) || absolutePath.includes('\0')) {
      throw new Error('workspace_delivery_path_invalid')
    }
    const win = windowGetter()
    const options = { title: path.basename(absolutePath), properties: ['openFile'] as Array<'openFile'> }
    const selected = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    const filename = selected.filePaths[0]
    if (selected.canceled || !filename) return { ok: false, message: 'cancelled' }
    const expected = normalizeFilesystemPathForComparison(absolutePath)
    if (normalizeFilesystemPathForComparison(filename) !== expected) return { ok: false, message: 'selection-mismatch' }
    const canonicalPath = await fs.promises.realpath(filename).catch(() => null)
    if (!canonicalPath || normalizeFilesystemPathForComparison(canonicalPath) !== expected
      || !await fs.promises.stat(canonicalPath).then(stat => stat.isFile(), () => false)) {
      return { ok: false, message: 'path-not-found' }
    }
    const error = await shell.openPath(canonicalPath)
    return error ? { ok: false, message: error } : { ok: true }
  })

  handle('workspace:save', () => {
    throw new Error('workspace_save_deprecated_use_main_registry')
  })
}
