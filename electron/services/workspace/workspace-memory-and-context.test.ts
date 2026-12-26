// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseDocumentIndexManifest } from '@shared/documents/documentIndex'
import { normalizeHbsCustomPermissionProfileId } from '@shared/permissions/permissionProfiles'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { PROJECT_MEMORY_CHANNELS, PROJECT_MEMORY_RELATIVE_PATH, normalizeProjectMemoryState } from '@shared/workspace/projectMemory'
import { parseWorkspaceContextSummarySnapshot } from '@shared/workspace/workspaceContextSummary'
import type { WorkspaceFileContent } from '@shared/workspace/workspaceFiles'

const storage = vi.hoisted(() => ({ root: '' }))
const ipcHandlers = vi.hoisted(() => new Map<string, (event: unknown, payload: unknown) => unknown>())
const summaryMocks = vi.hoisted(() => ({
  active: false,
  loadConfig: vi.fn(),
  captureAgents: vi.fn(),
  readMemoryDoc: vi.fn(),
  readMemoryStatus: vi.fn(),
  refreshDocs: vi.fn(),
  refreshInventory: vi.fn(),
}))

vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => path.join(storage.root, 'host') }))
vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  shell: {
    trashItem: vi.fn(async (target: string) => {
      if (!path.resolve(target).startsWith(storage.root + path.sep)) throw new Error('Unexpected trash target')
      fs.unlinkSync(target)
    }),
  },
  app: { getPath: () => path.join(storage.root, 'host'), getAppPath: () => storage.root },
  ipcMain: { handle: (channel: string, listener: (event: unknown, payload: unknown) => unknown) => ipcHandlers.set(channel, listener) },
}).electronMock)
vi.mock('../../ipc/runtime/host-pinned-app-trust', () => ({ assertHostPinnedMainFrame: vi.fn() }))
vi.mock('./resources/resource-index-store', () => ({
  getResourceIndexStore: () => ({
    findSourceResourceByAbsolutePath: () => null,
    listSourceResources: () => [],
    upsertSourceResource: vi.fn(),
  }),
}))
vi.mock('../config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/config-store')>()
  return {
    ...actual,
    loadConfig: (...args: Parameters<typeof actual.loadConfig>) => (
      summaryMocks.active ? summaryMocks.loadConfig(...args) : actual.loadConfig(...args)
    ),
  }
})
vi.mock('./project-memory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./project-memory')>()
  return {
    ...actual,
    readProjectMemoryDocument: (...args: Parameters<typeof actual.readProjectMemoryDocument>) => (
      summaryMocks.active ? summaryMocks.readMemoryDoc(...args) : actual.readProjectMemoryDocument(...args)
    ),
    readProjectMemoryStatus: (...args: Parameters<typeof actual.readProjectMemoryStatus>) => (
      summaryMocks.active ? summaryMocks.readMemoryStatus(...args) : actual.readProjectMemoryStatus(...args)
    ),
  }
})
vi.mock('../harness/context/workspace-agents-context', async (original) => ({
  ...await original<typeof import('../harness/context/workspace-agents-context')>(),
  captureWorkspaceAgentsSnapshot: summaryMocks.captureAgents,
}))
vi.mock('./documents/document-context-policies', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./documents/document-context-policies')>()
  return {
    ...actual,
    waitForScheduledDocumentContextProjectionRefreshForWorkspace: (
      ...args: Parameters<typeof actual.waitForScheduledDocumentContextProjectionRefreshForWorkspace>
    ) => (
      summaryMocks.active
        ? summaryMocks.refreshDocs(...args)
        : actual.waitForScheduledDocumentContextProjectionRefreshForWorkspace(...args)
    ),
  }
})
vi.mock('../harness/agents/agent-runtime-assembly', () => ({
  refreshSessionRuntimeAssetInventory: summaryMocks.refreshInventory,
}))

import { loadConfig, updateConfig } from '../config/config-store'
import { providerAuthStoreTestHooks } from '../providers/auth/provider-auth-store'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  createMainOwnedWorkspaceSidecarAuthorityHost,
  issueMainOwnedWorkspaceContext,
  issueMainProvisionedSessionWorktreeContext,
} from './files/workspace-filesystem-authority-composition'
import { registerProjectMemoryHandlers } from '../../ipc/agents/project-memory-handler'
import { installWorkspaceSidecarAuthorityHost } from './sidecars/workspace-sidecar-authority-port'
import {
  issueMainToolReadExecutionContext,
  releaseMainWorkspaceToolExecutionContext,
  resolvePathWithinToolExecutionContext,
} from '../sandbox/execution-context/tool-execution-context'
import {
  createProjectMemory,
  installProjectMemoryStorageRoot,
  loadProjectMemorySnapshot,
  loadProjectMemorySnapshotForBinding,
  readProjectMemoryDocument,
  readProjectMemoryStatus,
  resolveProjectMemoryStoragePath,
  setProjectMemoryEnabled,
  writeProjectMemoryDocument,
} from './project-memory'
import { createProjectMemoryReadContext } from './project-memory-permissions'
import { closeDatabase, createSession, getSessionMetadata } from '../persistence/database/app-database'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import {
  DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
  loadHbsTrustedPermissionProfileCatalog,
} from '../tools/permissions/trusted-permission-profile-catalog'
import { installHbsTrustedPermissionProfileCatalog } from '../tools/permissions/trusted-permission-profile-catalog-host'
import {
  compileHbsPermissionProfileCatalog,
  DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
  type HbsPermissionProfileCatalog,
} from '../sandbox/command-sandbox-profile-catalog'
import { replaceMainHbsSessionEnvironmentAttachments } from '../tools/permissions/environment-attachment-store'
import {
  bindMainProvisionedSessionWorktree,
  clearMainHbsSessionWorkspaceRootSelection,
} from '../tools/permissions/session-workspace-root-selection'
import { WorkspaceManager } from './workspace-manager'
import { WorkspaceCollectionEditor } from './registry/workspace-collection-editor'
import { installWorkspaceFilesystemAuthorityPort } from './files/workspace-filesystem-authority-port'
import { registerWorkspaceHandlers } from '../../ipc/workspace/workspace-handler'
import {
  executeMainOwnedManualWorkspaceCapability,
  executeMainOwnedWorkspaceCapability,
} from '../tools/workspace-files/main-owned-workspace-capability-executor'
import {
  createHbsTurnPermissionState,
  revalidateHbsTurnPermissionStateFilesystem,
} from '../tools/permissions/turn-permission-state'
import { captureHbsSessionSecurityInstanceSnapshot } from '../tools/permissions/session-security-instance'
import { resolveSessionPermissionProfileSelection } from '../tools/permissions/session-permission-profile-state'
import { issueHbsBaselineToolExecutionGrant } from '../tools/permissions/baseline-tool-execution-grant'
import { issueManualWorkbenchWorkspaceCapabilityGrant } from '../tools/workspace-files/manual-workbench-workspace-capability-grant'
import type { StructuredWorkspaceToolName } from '../tools/workspace-files/structured-workspace-file-contracts'
import { readWorkspaceContextPreviewForPath, readWorkspaceContextSummary } from './workspace-context-summary'

describe('project memory storage, permissions and IPC lifecycle', () => {
  const artifacts = path.resolve('.tmp/test-artifacts/project-memory-20261025')
  const contexts: ToolExecutionContext[] = []
  const registry = { loadWorkspaces: () => loadConfig().workspaces ?? [] }
  let releaseSidecars: () => void
  let releaseFilesystem: () => void
  let workspace: string
  const memoryPath = () => path.join(workspace, PROJECT_MEMORY_RELATIVE_PATH)
  const context = (workspaceId = 'project-a', sessionId = 'memory-session') => {
    const value = issueMainOwnedWorkspaceContext(registry, { workspaceId, sessionId, accessMode: 'workspace-write', actor: 'user', persistence: 'runtime' })
    contexts.push(value)
    return value
  }
  const writeMemory = (content: string | Buffer) => {
    fs.mkdirSync(path.dirname(memoryPath()), { recursive: true })
    fs.writeFileSync(memoryPath(), content)
  }

  async function tool(executionContext: ToolExecutionContext, name: StructuredWorkspaceToolName, args: Record<string, unknown>) {
    const capability = createBuiltinCapability(name)
    const manualGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext, capabilityId: capability.id, args })
    if (!manualGrant) throw new Error('Expected manual tool grant')
    return executeMainOwnedManualWorkspaceCapability({ capability, args, sessionId: executionContext.sessionId, workspacePath: workspace }, {
      executionContext, manualGrant, filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(registry),
    })
  }

  function binding() {
    const result = resolveMainHbsWorkspaceBinding({ sessionId: 'memory-session', selectors: [workspace], registeredWorkspaces: registry.loadWorkspaces() })
    if (result.status !== 'ready') throw new Error(result.reasonCode)
    return result.binding
  }

  async function installCatalog(catalog?: HbsPermissionProfileCatalog) {
    if (!catalog) return installHbsTrustedPermissionProfileCatalog({ status: 'ready', snapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT })
    const securityRoot = path.join(storage.root, 'security'), catalogPath = path.join(securityRoot, 'permission-profiles.json')
    fs.mkdirSync(securityRoot); fs.writeFileSync(catalogPath, JSON.stringify(catalog))
    const result = await loadHbsTrustedPermissionProfileCatalog({ securityRoot, catalogPath, workspaceRoots: [workspace] })
    if (result.status !== 'ready') throw new Error(`${result.reasonCode}: ${result.details.join(', ')}`)
    return installHbsTrustedPermissionProfileCatalog(result)
  }

  beforeEach(() => {
    summaryMocks.active = false
    fs.mkdirSync(artifacts, { recursive: true })
    storage.root = fs.realpathSync.native(fs.mkdtempSync(path.join(artifacts, 'run-')))
    workspace = path.join(storage.root, 'project-a')
    fs.mkdirSync(workspace)
    fs.mkdirSync(path.join(storage.root, 'project-b'))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(storage.root, 'host/.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    updateConfig({
      workspaces: [
        { id: 'project-a', name: 'A', path: workspace, branch: '' },
        { id: 'project-b', name: 'B', path: path.join(storage.root, 'project-b'), branch: '' },
      ],
      lastSessionId: 'unrelated-session',
    })
    releaseSidecars = installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(registry))
    releaseFilesystem = installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort(registry))
  })

  afterEach(async () => {
    await closeDatabase()
    clearMainHbsSessionWorkspaceRootSelection('memory-session')
    for (const value of contexts.splice(0)) releaseMainWorkspaceToolExecutionContext(value)
    releaseSidecars()
    releaseFilesystem()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    providerAuthStoreTestHooks.setAuthStorePath()
    vi.restoreAllMocks()
    if (path.dirname(storage.root) !== fs.realpathSync.native(artifacts)) throw new Error('Unexpected memory fixture path')
    fs.rmSync(storage.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('stores runtime memory outside the project across platforms and rejects redirected private files', async () => {
    const release = installProjectMemoryStorageRoot(path.join(storage.root, 'host/private-memory'))
    try {
      const missingDoc = await readProjectMemoryDocument('project-a')
      expect(missingDoc).toMatchObject({ exists: false, content: '', status: { storageExists: false } })
      expect(fs.existsSync(missingDoc.absolutePath)).toBe(false)
      expect(fs.existsSync(path.join(workspace, '.hongbaoshu'))).toBe(false)

      const noopEmpty = await writeProjectMemoryDocument({ workspaceId: 'project-a', content: '', expectedSourceVersion: null })
      expect(noopEmpty.exists).toBe(false)
      expect(fs.existsSync(noopEmpty.absolutePath)).toBe(false)

      const savedDoc = await writeProjectMemoryDocument({ workspaceId: 'project-a', content: 'persistent native memory\n', expectedSourceVersion: null })
      expect(savedDoc.exists).toBe(true)
      expect(savedDoc.absolutePath).toContain(path.join(storage.root, 'host/private-memory'))
      expect(fs.existsSync(path.join(workspace, '.hongbaoshu'))).toBe(false)
      expect(await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: context() })).toMatchObject({
        status: 'ready', storageExists: true, content: 'persistent native memory\n', storagePath: savedDoc.absolutePath,
      })

      fs.unlinkSync(savedDoc.absolutePath)
      const outside = path.join(storage.root, 'outside.txt'); fs.writeFileSync(outside, 'must not inject')
      const outsideDir = path.join(storage.root, 'outside-dir'); fs.mkdirSync(outsideDir)
      try {
        fs.symlinkSync(outside, savedDoc.absolutePath)
      } catch {
        fs.symlinkSync(outsideDir, savedDoc.absolutePath, 'junction')
      }
      try {
        const redirected = await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: context() })
        expect(redirected.status).toBe('unavailable')
        expect(redirected.content).toBeUndefined()
      } finally {
        fs.rmSync(savedDoc.absolutePath, { recursive: true, force: true })
      }
      expect(fs.existsSync(path.join(workspace, '.hongbaoshu'))).toBe(false)
    } finally { release() }
  })

  it('keeps the workspace seed readable until the first save creates the private target', async () => {
    const release = installProjectMemoryStorageRoot(path.join(storage.root, 'host/private-memory'))
    try {
      writeMemory('seed body')
      const snapshot = await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: context() })
      expect(snapshot).toMatchObject({ status: 'ready', content: 'seed body', storageExists: false })
      const document = await readProjectMemoryDocument('project-a')
      expect(document).toMatchObject({ exists: true, content: 'seed body', absolutePath: snapshot.storagePath,
        sourceVersion: snapshot.sourceVersion, status: { storageExists: false } })
      expect(fs.existsSync(document.absolutePath)).toBe(false)
      const saved = await writeProjectMemoryDocument({ workspaceId: 'project-a', content: 'seed body with update',
        expectedSourceVersion: document.sourceVersion! })
      expect(saved.status.storageExists).toBe(true)
      expect(fs.readFileSync(document.absolutePath, 'utf8')).toBe(saved.content)
      expect(fs.readFileSync(path.join(workspace, PROJECT_MEMORY_RELATIVE_PATH), 'utf8')).toBe('seed body')
    } finally { release() }
  })

  it('allows structured file tools to maintain relocated memory under :workspace while isolating projects and blocking repo writes', async () => {
    await installCatalog()
    const release = installProjectMemoryStorageRoot(path.join(storage.root, 'host/private-memory'))
    try {
      updateConfig({ newSessionPermissionMode: 'request' })
      createSession({ id: 'memory-session', title: 'Memory', createdAt: 1, updatedAt: 1, permissionModeSeed: 'request' })
      const workspaceBinding = binding(), catalogSnapshot = DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT
      const selected = resolveSessionPermissionProfileSelection('memory-session', { workspaceBinding, catalogSnapshot, defaultProfileId: ':workspace' })
      const security = captureHbsSessionSecurityInstanceSnapshot('memory-session')
      if (selected.status !== 'ready' || security.status !== 'ready') throw new Error('Missing fixture permission identity')
      const result = createHbsTurnPermissionState({ sessionId: 'memory-session', turnId: 'memory-turn-relocated', workspaceBinding,
        selection: selected.selection, sessionSecurityInstance: security.snapshot, catalogSnapshot })
      if (result.status !== 'ready') throw new Error(result.reasonCode)

      const ownStoragePath = resolveProjectMemoryStoragePath(workspace)!
      const otherStoragePath = resolveProjectMemoryStoragePath(path.join(storage.root, 'project-b'))!
      fs.writeFileSync(otherStoragePath, 'project-b secret')

      const executionContext = context()
      const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(registry)
      const runTool = async (index: number, name: 'file_write' | 'file_read' | 'file_edit' | 'file_delete', args: Record<string, unknown>) => {
        const capability = createBuiltinCapability(name), providerToolCallIdentity = `relocated-${index}`
        const baselineGrant = issueHbsBaselineToolExecutionGrant({ permissionState: result.state, capabilityId: capability.id, providerToolCallIdentity, args })
        if (!baselineGrant) throw new Error('Missing fixture baseline grant')
        return executeMainOwnedWorkspaceCapability({ capability, args, sessionId: 'memory-session', workspacePath: workspace }, {
          executionContext, permissionState: result.state, baselineGrant, providerToolCallIdentity, filesystemAuthority: authority,
        })
      }

      await expect(runTool(0, 'file_write', { path: PROJECT_MEMORY_RELATIVE_PATH, content: 'repo leak' })).rejects.toThrow(/hbs_permission_profile_write_denied|structured_workspace_protected_path/u)
      await expect(runTool(1, 'file_read', { path: otherStoragePath })).rejects.toThrow('hbs_permission_profile_read_denied')
      await expect(runTool(2, 'file_write', { path: ownStoragePath, content: 'old personal fact' })).resolves.toMatchObject({ ok: true })
      await expect(runTool(3, 'file_read', { path: ownStoragePath })).resolves.toMatchObject({ ok: true })
      await expect(runTool(4, 'file_edit', { path: ownStoragePath, edits: [{ old_string: 'old', new_string: 'updated' }] })).resolves.toMatchObject({ ok: true })
      expect(fs.readFileSync(ownStoragePath, 'utf8')).toBe('updated personal fact')
      expect(fs.existsSync(memoryPath())).toBe(false)
    } finally { release() }
  })

  it('rebuilds approve-for-me memory reads without mutating the selection or granting a write', async () => {
    await installCatalog()
    updateConfig({ newSessionPermissionMode: 'approve_for_me' })
    createSession({ id: 'memory-session', title: 'Memory', createdAt: 1, updatedAt: 1, permissionModeSeed: 'approve_for_me' })
    writeMemory('retained fact')
    const before = getSessionMetadata('memory-session'), configBefore = loadConfig()
    const project = binding()
    expect(await loadProjectMemorySnapshotForBinding(project)).toMatchObject({ status: 'ready', content: 'retained fact' })
    const read = createProjectMemoryReadContext(project)
    try { expect(() => resolvePathWithinToolExecutionContext(read.context, memoryPath(), 'write')).toThrow() }
    finally { read.release() }
    expect(getSessionMetadata('memory-session')).toEqual(before)
    expect(loadConfig()).toEqual(configBefore)
  })

  it('rebuilds custom read-deny without treating unreadable memory as missing', async () => {
    writeMemory('must not load')
    await installCatalog({ default_permissions: 'deny-memory', permissions: {
      'deny-memory': { filesystem: { ':root': 'read', ':workspace_roots': { '.': 'write' }, [memoryPath()]: 'deny' } },
    } })
    const profileId = normalizeHbsCustomPermissionProfileId('deny-memory')!
    updateConfig({ newSessionPermissionProfileId: profileId, newSessionApprovalReviewer: 'reviewer' })
    createSession({ id: 'memory-session', title: 'Memory', createdAt: 1, updatedAt: 1 })
    const result = await loadProjectMemorySnapshotForBinding(binding())
    expect(result).toMatchObject({ status: 'unavailable', enabled: true, reason: 'hbs_permission_profile_read_denied' })
    expect(result).not.toHaveProperty('content')
  })

  it('retains an owner environment read-deny while reconstructing memory context', async () => {
    await installCatalog()
    updateConfig({ newSessionPermissionMode: 'approve_for_me' })
    createSession({ id: 'memory-session', title: 'Memory', createdAt: 1, updatedAt: 1 })
    writeMemory('owner-protected')
    const thread = compileHbsPermissionProfileCatalog({ catalog: DEFAULT_HBS_PERMISSION_PROFILE_CATALOG, policyCwd: workspace, selectedProfileId: ':workspace' })
    const owner = compileHbsPermissionProfileCatalog({ catalog: { default_permissions: 'owner-deny', permissions: {
      'owner-deny': { filesystem: { ':root': 'read', ':workspace_roots': { '.': 'write' }, [memoryPath()]: 'deny' } },
    } }, policyCwd: workspace, selectedProfileId: normalizeHbsCustomPermissionProfileId('owner-deny')! })
    if (thread.status !== 'compiled' || owner.status !== 'compiled') throw new Error(JSON.stringify({ thread, owner }))
    expect(replaceMainHbsSessionEnvironmentAttachments({ sessionId: 'memory-session', selections: [{ environmentId: 'local', cwd: workspace, workspaceRoots: [workspace],
      config: { state: 'ready', allowLoginShell: false, permissionProfile: owner.permissionProfile, activePermissionProfile: { id: ':workspace' } },
    }], threadConfig: { cwd: workspace, workspaceRoots: [workspace], permissionProfile: thread.permissionProfile, allowLoginShell: true } })).toMatchObject({ status: 'ready' })
    const before = getSessionMetadata('memory-session')
    expect(await loadProjectMemorySnapshotForBinding(binding())).toMatchObject({ status: 'unavailable', reason: 'hbs_permission_profile_read_denied' })
    expect(getSessionMetadata('memory-session')).toEqual(before)
  })

  it('defaults to enabled and does not create a missing file when reading or browsing', async () => {
    expect(await readProjectMemoryStatus('project-a')).toMatchObject({ enabled: true, status: 'missing', workspacePath: workspace })
    expect(await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: context() })).toMatchObject({ enabled: true, status: 'missing' })
    expect(fs.existsSync(path.join(workspace, '.hongbaoshu'))).toBe(false)
  })

  it('reads the actual Main-provisioned worktree, even when its id is also used by the primary project', async () => {
    await installCatalog()
    createSession({ id: 'memory-session', title: 'Worktree', createdAt: 1, updatedAt: 1 })
    writeMemory('primary memory')
    const worktree = path.join(storage.root, 'managed-worktree')
    fs.mkdirSync(path.join(worktree, '.hongbaoshu/memory'), { recursive: true })
    fs.writeFileSync(path.join(worktree, PROJECT_MEMORY_RELATIVE_PATH), 'worktree memory')
    const worktreeBinding = bindMainProvisionedSessionWorktree({ sessionId: 'memory-session', workspace: {
      id: 'project-a', name: 'Worktree', path: worktree, kind: 'worktree', sessionId: 'memory-session', baseWorkspaceId: 'project-a',
    } })
    if (!worktreeBinding) throw new Error('Expected Main worktree binding')
    const executionContext = issueMainProvisionedSessionWorktreeContext(worktreeBinding, { sessionId: 'memory-session', accessMode: 'read-only' })
    contexts.push(executionContext)
    expect(await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: executionContext })).toMatchObject({ workspacePath: worktree, content: 'worktree memory' })
    expect(await loadProjectMemorySnapshotForBinding(worktreeBinding)).toMatchObject({ workspacePath: worktree, content: 'worktree memory' })
    expect(await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: context() })).toMatchObject({ workspacePath: workspace, content: 'primary memory' })
  })

  it.each(['project-a', 'private-worktree'])('manages the bound worktree independently through IPC (%s)', async worktreeId => {
    writeMemory('primary content')
    const worktree = path.join(storage.root, 'managed-worktree')
    fs.mkdirSync(worktree)
    const issued = bindMainProvisionedSessionWorktree({ sessionId: 'memory-session', workspace: {
      id: worktreeId, name: 'Worktree', path: worktree, kind: 'worktree', sessionId: 'memory-session', baseWorkspaceId: 'project-a',
    } })
    if (!issued) throw new Error('Expected worktree binding')
    registerWorkspaceHandlers(() => null, { kind: 'development-origin', origin: 'http://127.0.0.1:5173' }, { manager: new WorkspaceManager() })
    const selector = { workspaceId: 'project-a', sessionId: 'memory-session' }
    const invoke = (channel: string, payload: unknown) => Promise.resolve(ipcHandlers.get(channel)!(undefined, payload))
    const missing = await invoke(PROJECT_MEMORY_CHANNELS.read, selector)
    expect(missing).toMatchObject({ workspaceId: worktreeId, workspacePath: worktree, sessionId: 'memory-session', enabled: true, status: 'missing' })
    expect(fs.existsSync(path.join(worktree, '.hongbaoshu'))).toBe(false)
    await invoke(PROJECT_MEMORY_CHANNELS.setEnabled, { workspaceId: 'project-a', enabled: false })
    expect(await invoke(PROJECT_MEMORY_CHANNELS.read, selector)).toMatchObject({ enabled: true })
    await invoke(PROJECT_MEMORY_CHANNELS.setEnabled, { ...selector, enabled: false })
    await invoke(PROJECT_MEMORY_CHANNELS.setEnabled, { workspaceId: 'project-a', enabled: true })
    expect(await invoke(PROJECT_MEMORY_CHANNELS.read, selector)).toMatchObject({ enabled: false })
    expect(await invoke(PROJECT_MEMORY_CHANNELS.read, { workspaceId: 'project-a' })).toMatchObject({ enabled: true, workspacePath: workspace })
    const created = await invoke(PROJECT_MEMORY_CHANNELS.create, selector) as { workspaceId: string; workspacePath: string; sessionId: string }
    expect(created).toMatchObject({ workspaceId: worktreeId, workspacePath: worktree, status: 'ready' })
    const worktreeFile = path.join(worktree, PROJECT_MEMORY_RELATIVE_PATH)
    expect(fs.readFileSync(worktreeFile, 'utf8')).toBe('')
    const payload = { folderPath: created.workspacePath, relativePath: PROJECT_MEMORY_RELATIVE_PATH,
      context: { workspaceId: created.workspaceId, workspaceRoot: created.workspacePath, sessionId: created.sessionId, actor: 'user', source: 'files-view' } }
    const original = await invoke('workspace:read-file', payload) as WorkspaceFileContent
    await invoke('workspace:write-file', { ...payload, content: 'worktree editor content', expectedLastModifiedAt: original.lastModifiedAt })
    expect(fs.readFileSync(worktreeFile, 'utf8')).toBe('worktree editor content')
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('primary content')
    for (const channel of [PROJECT_MEMORY_CHANNELS.read, PROJECT_MEMORY_CHANNELS.create, PROJECT_MEMORY_CHANNELS.setEnabled]) {
      const enabled = channel === PROJECT_MEMORY_CHANNELS.setEnabled ? { enabled: false } : {}
      await expect(invoke(channel, { workspaceId: 'project-b', sessionId: 'memory-session', ...enabled })).rejects.toThrow('project_memory_worktree_selector_not_bound')
      await expect(invoke(channel, { workspaceId: 'project-a', sessionId: 'not-bound', ...enabled })).rejects.toThrow('project_memory_worktree_selector_not_bound')
    }
    clearMainHbsSessionWorkspaceRootSelection('memory-session')
    await expect(invoke(PROJECT_MEMORY_CHANNELS.read, selector)).rejects.toThrow('project_memory_worktree_selector_not_bound')
    await expect(invoke(PROJECT_MEMORY_CHANNELS.create, selector)).rejects.toThrow('project_memory_worktree_selector_not_bound')
    await expect(invoke(PROJECT_MEMORY_CHANNELS.setEnabled, { ...selector, enabled: false })).rejects.toThrow('project_memory_worktree_selector_not_bound')
    expect(await readProjectMemoryStatus('project-a')).toMatchObject({ enabled: true })
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('primary content')
  })

  it('loads only the first root of a Main-issued multi-root binding', async () => {
    await installCatalog()
    createSession({ id: 'memory-session', title: 'Multiple roots', createdAt: 1, updatedAt: 1 })
    writeMemory('root A')
    const second = path.join(storage.root, 'project-b', PROJECT_MEMORY_RELATIVE_PATH)
    fs.mkdirSync(path.dirname(second), { recursive: true }); fs.writeFileSync(second, 'root B')
    const selected = resolveMainHbsWorkspaceBinding({ sessionId: 'memory-session', selectors: [], rootSelectorTokens: ['project-b', 'project-a'], registeredWorkspaces: registry.loadWorkspaces() })
    if (selected.status !== 'ready') throw new Error(selected.reasonCode)
    expect(await loadProjectMemorySnapshotForBinding(selected.binding)).toMatchObject({ workspaceId: 'project-b', content: 'root B' })
  })

  it('commits workspace settings and a bound worktree preference together without changing its main memory', async () => {
    const worktree = path.join(storage.root, 'settings-worktree'); fs.mkdirSync(worktree)
    const issued = bindMainProvisionedSessionWorktree({ sessionId: 'memory-session', workspace: { id: 'private-tree', name: 'Tree', path: worktree, kind: 'worktree', sessionId: 'memory-session', baseWorkspaceId: 'project-a' } })
    if (!issued) throw new Error('Expected worktree binding')
    writeMemory('keep main memory')
    const editor = new WorkspaceCollectionEditor({ ...registry, selectDirectoryForRegistration: async () => null })
    const edit = editor.begin(1)
    const request = { ...edit, name: 'Project', roots: [{ workspaceId: 'project-a' }], worktreeMemory: [{ workspaceId: 'project-a', sessionId: 'memory-session', enabled: false }] }
    editor.commit(1, request)
    expect(await readProjectMemoryStatus('project-a')).toMatchObject({ enabled: true })
    expect(await readProjectMemoryStatus('project-a', 'memory-session')).toMatchObject({ enabled: false, workspacePath: worktree })
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('keep main memory')
    expect(fs.existsSync(path.join(worktree, PROJECT_MEMORY_RELATIVE_PATH))).toBe(false)
    const next = editor.begin(1), before = loadConfig()
    clearMainHbsSessionWorkspaceRootSelection('memory-session')
    expect(() => editor.commit(1, { ...request, ...next, name: 'Should not save' })).toThrow('project_memory_worktree_selector_not_bound')
    expect(loadConfig()).toEqual(before)
  })

  it('reads, saves, rejects a stale editor save and deletes through the real workspace IPC and manager', async () => {
    await createProjectMemory('project-a')
    writeMemory('editor original')
    registerWorkspaceHandlers(() => null, { kind: 'development-origin', origin: 'http://127.0.0.1:5173' }, { manager: new WorkspaceManager() })
    const payload = {
      folderPath: workspace,
      relativePath: PROJECT_MEMORY_RELATIVE_PATH,
      context: { workspaceId: 'project-a', workspaceRoot: workspace, actor: 'user', source: 'files-view', sessionId: null, workContext: null },
    }
    const original = await ipcHandlers.get('workspace:read-file')!(undefined, payload) as WorkspaceFileContent
    expect(original).toMatchObject({ kind: 'text', content: 'editor original' })
    await ipcHandlers.get('workspace:write-file')!(undefined, { ...payload, content: 'editor saved', expectedLastModifiedAt: original.lastModifiedAt })
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('editor saved')
    const beforeConflict = await ipcHandlers.get('workspace:read-file')!(undefined, payload) as WorkspaceFileContent
    writeMemory('external correction')
    const time = new Date((beforeConflict.lastModifiedAt ?? Date.now()) + 2_000)
    fs.utimesSync(memoryPath(), time, time)
    await expect(ipcHandlers.get('workspace:write-file')!(undefined, { ...payload, content: 'stale editor data', expectedLastModifiedAt: beforeConflict.lastModifiedAt })).rejects.toThrow('File changed on disk')
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('external correction')
    await expect(ipcHandlers.get('workspace:read-file')!(undefined, { ...payload, relativePath: '../project-b/MEMORY.md' })).rejects.toThrow()
    await ipcHandlers.get('workspace:delete-entry')!(undefined, { ...payload, permanent: false })
    expect(fs.existsSync(memoryPath())).toBe(false)
  })

  it('persists a directory-scoped switch while preserving source files and other settings', async () => {
    writeMemory('# 用户自己的章节\r\n保留😀\n')
    const original = fs.readFileSync(memoryPath())
    expect(await setProjectMemoryEnabled('project-a', false)).toMatchObject({ enabled: false, status: 'ready' })
    expect(await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: context() })).toMatchObject({ enabled: false, status: 'disabled' })
    expect(await readProjectMemoryStatus('project-b')).toMatchObject({ enabled: true, status: 'missing' })
    const saved = JSON.parse(fs.readFileSync(path.join(storage.root, 'host/.config/settings.json'), 'utf8'))
    expect(Object.values(saved.projectMemoryPreferences)).toContainEqual({ enabled: false })
    expect(loadConfig().lastSessionId).toBe('unrelated-session')
    expect(fs.readFileSync(memoryPath())).toEqual(original)
    await setProjectMemoryEnabled('project-a', true)
    expect(await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: context() })).toMatchObject({ content: original.toString('utf8') })
  })

  it('reports malformed saved preferences without enabling memory or overwriting unknown data', async () => {
    await setProjectMemoryEnabled('project-a', false)
    const settings = path.join(storage.root, 'host/.config/settings.json')
    const saved = JSON.parse(fs.readFileSync(settings, 'utf8'))
    const root = Object.keys(saved.projectMemoryPreferences)[0]!
    saved.projectMemoryPreferences[root] = { enabled: 'unknown-format', retained: 'future configuration' }
    const original = JSON.stringify(saved)
    fs.writeFileSync(settings, original)
    expect(await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: context() })).toMatchObject({ status: 'unavailable', enabled: false, reason: 'project_memory_preference_invalid' })
    await expect(setProjectMemoryEnabled('project-a', true)).rejects.toThrow('project_memory_preference_invalid')
    expect(fs.readFileSync(settings, 'utf8')).toBe(original)
  })

  it('creates only on explicit request and never overwrites an existing file', async () => {
    expect(await createProjectMemory('project-a')).toMatchObject({ status: 'ready' })
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('')
    writeMemory('user contents')
    await createProjectMemory('project-a')
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('user contents')
  })

  it('retains complete UTF-8 text and refreshes the hash after external edits without a tool observation', async () => {
    const original = '\uFEFF# 记忆\r\n' + '保留中文😀原文\r\n'.repeat(12_000)
    writeMemory(original)
    const executionContext = context()
    const first = await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: executionContext })
    expect(first).toMatchObject({ status: 'ready', content: original, sourceVersion: `sha256:${createHash('sha256').update(original).digest('hex')}` })
    expect(normalizeProjectMemoryState(first)).not.toHaveProperty('content')
    const stats = fs.statSync(memoryPath())
    const changed = original.replace('# 记忆', '# 记录')
    writeMemory(changed); fs.utimesSync(memoryPath(), stats.atime, stats.mtime)
    const second = await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: executionContext })
    expect(second.content).toBe(changed)
    expect(second.sourceVersion).not.toBe(first.sourceVersion)
    await expect(tool(executionContext, 'file_write', { path: PROJECT_MEMORY_RELATIVE_PATH, content: 'replacement' })).resolves.toMatchObject({ ok: true })
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('\uFEFFreplacement')
    fs.unlinkSync(memoryPath())
    expect(await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: executionContext })).toMatchObject({ status: 'missing' })
  })

  it('uses existing explicit file tools for create, full read, edit and delete without opening other metadata', async () => {
    const executionContext = context()
    await tool(executionContext, 'file_write', { path: PROJECT_MEMORY_RELATIVE_PATH, content: 'old fact' })
    await tool(executionContext, 'file_read', { path: PROJECT_MEMORY_RELATIVE_PATH })
    await tool(executionContext, 'file_edit', { path: PROJECT_MEMORY_RELATIVE_PATH, edits: [{ old_string: 'old', new_string: 'new' }] })
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('new fact')
    await expect(tool(executionContext, 'file_write', { path: '.hongbaoshu/permissions.json', content: '{}' })).rejects.toThrow('structured_workspace_protected_path')
    await tool(executionContext, 'file_delete', { path: PROJECT_MEMORY_RELATIVE_PATH })
    expect(fs.existsSync(memoryPath())).toBe(false)
  })

  it('rejects one of two same-version concurrent edits and permits a reread-and-merge without losing either fact', async () => {
    writeMemory('alpha=old\nbeta=old\n')
    const left = context('project-a', 'editing-a'), right = context('project-a', 'editing-b')
    await Promise.all([left, right].map(executionContext => tool(executionContext, 'file_read', { path: PROJECT_MEMORY_RELATIVE_PATH })))
    const edits = [
      { path: PROJECT_MEMORY_RELATIVE_PATH, edits: [{ old_string: 'alpha=old', new_string: 'alpha=left' }] },
      { path: PROJECT_MEMORY_RELATIVE_PATH, edits: [{ old_string: 'beta=old', new_string: 'beta=right' }] },
    ]
    const attempts = await Promise.allSettled([tool(left, 'file_edit', edits[0]), tool(right, 'file_edit', edits[1])])
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const rejectedIndex = attempts.findIndex(result => result.status === 'rejected')
    const rejected = attempts[rejectedIndex]
    if (rejected.status !== 'rejected') throw new Error('Expected one conflicting edit')
    if (/\b(?:EPERM|EACCES)\b/u.test(String(rejected.reason))) {
      // Windows can reject the atomic replacement while the other descriptor is
      // open. Preserve that unknown-effect fact; observe before any new edit.
      expect(rejected.reason).toMatchObject({ effectState: 'effect_may_have_occurred' })
    } else expect(String(rejected.reason)).toMatch(/changed/u)
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe(rejectedIndex === 0 ? 'alpha=old\nbeta=right\n' : 'alpha=left\nbeta=old\n')
    const losingContext = rejectedIndex === 0 ? left : right
    await tool(losingContext, 'file_read', { path: PROJECT_MEMORY_RELATIVE_PATH })
    await tool(losingContext, 'file_edit', edits[rejectedIndex])
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('alpha=left\nbeta=right\n')
  })

  it('creates missing memory parents and reads, edits and deletes with the same workspace permission state', async () => {
    await installCatalog()
    updateConfig({ newSessionPermissionMode: 'request' })
    createSession({ id: 'memory-session', title: 'Memory', createdAt: 1, updatedAt: 1, permissionModeSeed: 'request' })
    const workspaceBinding = binding(), catalogSnapshot = DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT
    const selected = resolveSessionPermissionProfileSelection('memory-session', { workspaceBinding, catalogSnapshot, defaultProfileId: ':workspace' })
    const security = captureHbsSessionSecurityInstanceSnapshot('memory-session')
    if (selected.status !== 'ready' || security.status !== 'ready') throw new Error('Missing fixture permission identity')
    const result = createHbsTurnPermissionState({ sessionId: 'memory-session', turnId: 'memory-turn', workspaceBinding,
      selection: selected.selection, sessionSecurityInstance: security.snapshot, catalogSnapshot })
    if (result.status !== 'ready') throw new Error(result.reasonCode)
    expect(result.state.profileId).toBe(':workspace')
    const executionContext = context()
    expect(fs.existsSync(path.join(workspace, '.hongbaoshu'))).toBe(false)
    for (const [index, [name, args]] of ([
      ['file_write', { path: PROJECT_MEMORY_RELATIVE_PATH, content: 'old fact' }],
      ['file_read', { path: PROJECT_MEMORY_RELATIVE_PATH }],
      ['file_edit', { path: PROJECT_MEMORY_RELATIVE_PATH, edits: [{ old_string: 'old', new_string: 'new' }] }],
      ['file_delete', { path: PROJECT_MEMORY_RELATIVE_PATH }],
    ] as const).entries()) {
      const capability = createBuiltinCapability(name), providerToolCallIdentity = `memory-${index}`
      const baselineGrant = issueHbsBaselineToolExecutionGrant({ permissionState: result.state, capabilityId: capability.id, providerToolCallIdentity, args })
      if (!baselineGrant) throw new Error('Missing fixture baseline grant')
      await expect(executeMainOwnedWorkspaceCapability({ capability, args, sessionId: 'memory-session', workspacePath: workspace }, {
        executionContext, permissionState: result.state, baselineGrant, providerToolCallIdentity, filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(registry),
      })).resolves.toMatchObject({ ok: true })
      expect(revalidateHbsTurnPermissionStateFilesystem(result.state)).toBe(true)
    }
    expect(fs.existsSync(memoryPath())).toBe(false)
  })

  it('does not cross projects or accept a cloned or revoked execution context', async () => {
    writeMemory('private project A')
    const issued = context()
    await expect(loadProjectMemorySnapshot({ workspaceId: 'project-b', context: issued })).rejects.toThrow('project_memory_context_mismatch')
    await expect(loadProjectMemorySnapshot({ workspaceId: 'project-a', context: { ...issued } })).rejects.toThrow('project_memory_context_not_current')
    await expect(readProjectMemoryStatus('not-registered')).rejects.toThrow('workspace_selector_not_registered')
    releaseMainWorkspaceToolExecutionContext(issued)
    await expect(loadProjectMemorySnapshot({ workspaceId: 'project-a', context: issued })).rejects.toThrow('project_memory_context_not_current')
  })

  it('retains decoding, directory and path-traversal failures as unavailable', async () => {
    writeMemory(Buffer.from([0xc3, 0x28]))
    expect(await readProjectMemoryStatus('project-a')).toMatchObject({ status: 'unavailable', reason: expect.any(String) })
    fs.unlinkSync(memoryPath()); fs.mkdirSync(memoryPath())
    expect(await readProjectMemoryStatus('project-a')).toMatchObject({ status: 'unavailable' })
    fs.rmdirSync(memoryPath()); fs.rmdirSync(path.dirname(memoryPath()))
    fs.symlinkSync(path.join(storage.root, 'project-b'), path.join(workspace, '.hongbaoshu/memory'), 'junction')
    fs.writeFileSync(path.join(storage.root, 'project-b/MEMORY.md'), 'other project secret')
    const result = await readProjectMemoryStatus('project-a')
    expect(result.status).toBe('unavailable')
    expect(result).not.toHaveProperty('content')
  })

  it('honors a supplied read denial and cancellation while preserving the file', async () => {
    writeMemory('unchanged')
    const source = context()
    const denied = issueMainToolReadExecutionContext(source, target => { if (target.endsWith('MEMORY.md')) throw new Error('test_read_denied') })
    contexts.push(denied)
    expect(await loadProjectMemorySnapshot({ workspaceId: 'project-a', context: denied })).toMatchObject({ status: 'unavailable', reason: 'test_read_denied' })
    const controller = new AbortController()
    const actualRead = fs.read
    vi.spyOn(fs, 'read').mockImplementationOnce(((...args: Parameters<typeof fs.read>) => { controller.abort(); return Reflect.apply(actualRead, fs, args) }) as typeof fs.read)
    await expect(loadProjectMemorySnapshot({ workspaceId: 'project-a', context: source, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fs.readFileSync(memoryPath(), 'utf8')).toBe('unchanged')
  })

  it('rejects renderer paths and malformed requests before doing filesystem work', async () => {
    const handlers = new Map<string, (event: never, value: unknown) => unknown>()
    registerProjectMemoryHandlers({ handle: (channel, listener) => { handlers.set(channel, listener) } })
    expect(() => handlers.get(PROJECT_MEMORY_CHANNELS.read)!(undefined as never, { workspaceId: 'project-a', workspacePath: storage.root })).toThrow('project_memory_request_invalid')
    expect(() => handlers.get(PROJECT_MEMORY_CHANNELS.setEnabled)!(undefined as never, { workspaceId: 'project-a', enabled: 'yes' })).toThrow('project_memory_enabled_invalid')
    expect(await handlers.get(PROJECT_MEMORY_CHANNELS.read)!(undefined as never, { workspaceId: 'project-a' })).toMatchObject({ status: 'missing' })
    expect(fs.existsSync(path.join(workspace, '.hongbaoshu'))).toBe(false)
  })
})

describe('workspace context summary service', () => {
  beforeEach(() => {
    summaryMocks.active = true
    vi.clearAllMocks()
    summaryMocks.loadConfig.mockReturnValue({
      workspaces: [{ id: 'ws-main', name: 'SampleProject', path: 'F:/SampleProject' }],
    })
    summaryMocks.readMemoryStatus.mockImplementation(async (workspaceId: string) => {
      if (workspaceId === 'ws-broken') throw new Error('workspace_not_found')
      return {
        workspaceId,
        workspacePath: 'F:/SampleProject',
        relativePath: '.hongbaoshu/memory/MEMORY.md',
        storagePath: 'C:/AppData/project-memory/hbs.md',
        enabled: true,
        status: 'ready',
      }
    })
    summaryMocks.readMemoryDoc.mockResolvedValue({
      status: {
        workspaceId: 'ws-main',
        workspacePath: 'F:/SampleProject',
        relativePath: '.hongbaoshu/memory/MEMORY.md',
        storagePath: 'C:/AppData/project-memory/hbs.md',
        enabled: false,
        status: 'disabled',
      },
      exists: true,
      content: 'Prefer targeted vitest runs.',
      absolutePath: 'C:/AppData/project-memory/hbs.md',
    })
    summaryMocks.captureAgents.mockResolvedValue({
      workspacePath: 'F:/SampleProject',
      filePath: 'F:/SampleProject/AGENTS.md',
      fileName: 'AGENTS.md',
      compatibilityFallback: false,
      mode: 'inline',
      body: '# HBS Guide\nAlways validate unknown inputs.',
      totalLines: 2,
      estimatedTokens: 18,
    })
    summaryMocks.refreshDocs.mockResolvedValue({
      ok: true,
      projection: {
        pinned: [{ path: 'docs/README.md', title: 'Docs Index', excerpt: 'Architecture overview', source: 'file' }],
        excluded: ['docs/archive'],
        manifestPath: 'F:/SampleProject/.hongbaoshu/documents/index.json',
      },
    })
    summaryMocks.refreshInventory.mockResolvedValue({
      roots: { profileRoot: 'F:/profile', workspaceRoot: 'F:/SampleProject/.hongbaoshu' },
      errors: [],
      assets: [
        {
          scope: 'workspace',
          kind: 'skill',
          manifestPath: 'F:/SampleProject/.claude/skills/sample-writing/SKILL.md',
          asset: {
            id: 'sample-writing',
            kind: 'skill',
            schemaVersion: 1,
            version: '1',
            name: 'sample-writing',
            description: 'Prompt authoring guidelines',
            source: 'local',
            scope: 'workspace',
            enabled: true,
            entry: 'SKILL.md',
          },
        },
      ],
    })
  })

  afterEach(() => {
    summaryMocks.active = false
  })

  it('aggregates conventions, retained memory, pinned docs, and workspace skills while isolating broken targets', async () => {
    const result = parseWorkspaceContextSummarySnapshot(
      await readWorkspaceContextSummary({
        targets: [{ workspaceId: 'ws-main' }, { workspaceId: 'ws-broken' }],
      }),
    )
    expect(result.folders).toHaveLength(2)
    const main = result.folders[0]!
    expect(main.folderName).toBe('SampleProject')
    expect(main.instructions).toMatchObject({
      present: true,
      fileName: 'AGENTS.md',
      mode: 'inline',
      budgetTokens: 10_000,
    })
    expect(main.instructions.estimatedTokens).toBeGreaterThan(0)
    expect(main.memory.enabled).toBe(false)
    expect(main.memory.estimatedTokens).toBe(0)
    expect(main.memory.storedTokens).toBeGreaterThan(0)
    expect(main.pinnedDocuments.entries).toHaveLength(1)
    expect(main.assets.skills).toEqual([
      expect.objectContaining({ id: 'sample-writing', enabled: true }),
    ])
    expect(result.folders[1]!.error).toContain('workspace_not_found')
  })

  it('projects registered workspace context entries for Agent Context Preview', async () => {
    const inventory = await summaryMocks.refreshInventory()
    const projected = await readWorkspaceContextPreviewForPath('F:/SampleProject', inventory)
    expect(projected?.folderName).toBe('SampleProject')
    expect(projected?.entries.map(entry => entry.id)).toEqual([
      'workspace-agents',
      'project-memory',
      'pinned-documents',
    ])
    expect(projected?.totalTokens).toBeGreaterThan(0)
  })

  it('rejects malformed summary requests before touching workspace storage', async () => {
    await expect(readWorkspaceContextSummary({ targets: [{ workspaceId: '' }] })).rejects.toThrow('invalid_request')
    await expect(readWorkspaceContextSummary({ extra: true, targets: [] })).rejects.toThrow('invalid_request')
    expect(summaryMocks.readMemoryStatus).not.toHaveBeenCalled()
  })

  it('does not auto-pin workspace convention files (HONGBAOSHU.md, AGENTS.md, CLAUDE.md) in default contextPolicies', () => {
    const legacyManifest = parseDocumentIndexManifest(JSON.stringify({ version: 1, home: 'HONGBAOSHU.md' }))
    expect(legacyManifest.contextPolicies.pinned).toEqual(['docs/README.md'])
    const agentsManifest = parseDocumentIndexManifest(JSON.stringify({ version: 1, home: 'AGENTS.md' }))
    expect(agentsManifest.contextPolicies.pinned).toEqual(['docs/README.md'])
    const customHomeManifest = parseDocumentIndexManifest(JSON.stringify({ version: 1, home: 'OVERVIEW.md' }))
    expect(customHomeManifest.contextPolicies.pinned).toEqual(['OVERVIEW.md', 'docs/README.md'])
  })
})
