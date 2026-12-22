// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BrowserWindow, WebContentsView } from 'electron'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeAgentProfiles, type AgentProfile } from '@shared/agents/agentProfiles'
import { USER_PROFILE_MODULE_ID } from '@shared/agents/userProfile'
import { APP_UPDATE_CHANNELS, type AppUpdateSnapshotDto } from '@shared/app/appUpdates'
import { APP_SHUTDOWN_CHANNELS } from '@shared/app/appShutdown'
import { AppShutdownCoordinator } from '../../services/config/app-shutdown-coordinator'
import type { McpServerAsset, SkillAsset } from '@shared/assets/assetContracts'
import { ASSET_DOCUMENT_RESOURCE_CHANNELS } from '@shared/assets/assetDocumentResources'
import { personaImportIds } from '@shared/assets/personaImport'
import { SESSION_TOOL_RESULT_READ_CHANNEL, SESSION_TOOL_RESULT_RELEASE_CHANNEL } from '@shared/chat/rendererToolResultReadback'
import { DIAGNOSTIC_CHANNELS } from '@shared/contracts/diagnostics'
import { STORAGE_MANAGEMENT_CHANNELS } from '@shared/contracts/storageManagement'
import { WORKBENCH_NOTIFICATION_OPEN_CHANNEL } from '@shared/contracts/workbenchNotifications'
import type { WorkbenchApi } from '../../preload'

const env = vi.hoisted(() => ({
  listeners: new Map<string, Set<(event: unknown, input: unknown) => void>>(),
  exposed: null as unknown,
  beforeQuit: [] as (() => void)[],
  notifications: [] as { options: unknown; emit: (name: string) => boolean }[],
  appPath: '',
  isPackaged: false,
  storageRoot: '',
  profileRoot: '',
  useRealHostPinning: false,
  mockFsExistsSync: false,
  mockAssetServices: false,
  mockWorkspaceRegistry: false,
  mockLocalSpaceMode: 'real' as 'real' | 'asset-stub' | 'cwd',
  mockConfigMode: 'asset-stub' as 'asset-stub' | 'inventory' | 'notification' | 'empty',
  mockAppDb: false,
  mockInvalidateInventories: false,
  mockProcessDiagnostics: false,
  workspaces: [] as Array<{ id: string; name: string; path: string; branch: string; sessionId?: string }>,
  profiles: [] as AgentProfile[],
  failProfileSave: false,
  secretDocument: {} as Record<string, unknown>,
  storedNotifications: undefined as unknown,
  assertHostPinnedMainFrame: vi.fn(),
  showMessageBox: vi.fn(async () => ({ response: 1 })),
  showSaveDialog: vi.fn(),
  showSaveDialogSync: vi.fn(),
  showErrorBox: vi.fn(),
  openPath: vi.fn(async () => ''),
  showItemInFolder: vi.fn(),
  beep: vi.fn(),
  invoke: vi.fn(),
  existsSync: vi.fn((..._args: unknown[]) => false),
  scanFileAssets: vi.fn((..._args: unknown[]) => ({ assets: [], errors: [] })),
  readAssetManifest: vi.fn(),
  writeAssetManifest: vi.fn(),
  publishAssetWithCompanions: vi.fn(),
  removeProfileAssetDirectory: vi.fn((..._args: unknown[]) => true),
  issueMainOwnedWorkspaceContext: vi.fn((..._args: unknown[]) => ({ issued: true })),
  releaseMainWorkspaceToolExecutionContext: vi.fn(),
  releaseWorkspaceAssetLease: vi.fn(),
  readAssetDocumentResource: vi.fn(),
  openAssetDocumentLink: vi.fn(),
  invalidateAssetInventories: vi.fn(),
  loadNotificationsConfig: vi.fn(),
  updateNotificationsConfig: vi.fn(),
}))

const electronHarness = await vi.hoisted(async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events')
  const { createElectronMock } = await import('../../test-support/electron-mock')
  const harness = createElectronMock({
    app: {
      getPath: () => env.appPath,
      getVersion: () => '1.0.0',
      once: (_event: string, callback: () => void) => env.beforeQuit.push(callback),
    },
    shell: { openPath: env.openPath, showItemInFolder: env.showItemInFolder, beep: env.beep },
    dialog: {
      showMessageBox: env.showMessageBox,
      showSaveDialog: env.showSaveDialog,
      showSaveDialogSync: env.showSaveDialogSync,
      showErrorBox: env.showErrorBox,
    },
    Notification: class extends NodeEventEmitter {
      static isSupported() { return true }
      constructor(readonly options: unknown) { super(); env.notifications.push(this) }
      show() {}
    },
    extra: {
      ipcRenderer: {
        invoke: env.invoke,
        on: (channel: string, callback: (event: unknown, input: unknown) => void) => {
          const listeners = env.listeners.get(channel) ?? new Set()
          listeners.add(callback)
          env.listeners.set(channel, listeners)
        },
        removeListener: (channel: string, callback: (event: unknown, input: unknown) => void) => {
          env.listeners.get(channel)?.delete(callback)
        },
      },
      contextBridge: { exposeInMainWorld: (_name: string, api: unknown) => { env.exposed = api } },
      webUtils: { getPathForFile: vi.fn() },
    },
  })
  Object.defineProperty(harness.electronMock.app, 'isPackaged', {
    get: () => env.isPackaged,
    configurable: true,
  })
  return harness
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const existsSync = (filePath: fs.PathLike) => (env.mockFsExistsSync ? env.existsSync(filePath) : actual.existsSync(filePath))
  return {
    ...actual,
    existsSync,
    default: { ...actual, existsSync },
  }
})

vi.mock('../runtime/host-pinned-app-trust', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/host-pinned-app-trust')>()
  return {
    ...actual,
    assertHostPinnedMainFrame: (...args: Parameters<typeof actual.assertHostPinnedMainFrame>) => (
      env.useRealHostPinning
        ? actual.assertHostPinnedMainFrame(...args)
        : env.assertHostPinnedMainFrame(...args)
    ),
  }
})

vi.mock('../../services/persistence/app-storage-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/persistence/app-storage-paths')>()
  return {
    ...actual,
    resolveAppStorageBaseDir: () => (env.storageRoot ? env.storageRoot : actual.resolveAppStorageBaseDir()),
  }
})

vi.mock('../../services/config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/config/config-store')>()
  return {
    ...actual,
    loadConfig: () => {
      if (env.mockConfigMode === 'notification') return env.loadNotificationsConfig()
      if (env.mockConfigMode === 'inventory') return { workspaces: env.workspaces, localSpace: { profileAssetRoot: env.profileRoot } }
      if (env.mockConfigMode === 'empty') return {}
      return { localSpace: {}, workspaces: env.workspaces }
    },
    updateConfig: (patch: unknown) => (
      env.mockConfigMode === 'notification' ? env.updateNotificationsConfig(patch) : actual.updateConfig(patch as never)
    ),
    loadAgentProfiles: () => env.profiles,
    saveAgentProfiles: (profiles: AgentProfile[]) => {
      if (env.failProfileSave) throw new Error('fixture config unavailable')
      env.profiles = profiles
      return profiles
    },
  }
})

vi.mock('../../services/workspace/registry/workspace-registry-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/workspace/registry/workspace-registry-service')>()
  return {
    ...actual,
    WorkspaceRegistryService: class extends actual.WorkspaceRegistryService {
      override loadWorkspaces() {
        return env.mockWorkspaceRegistry ? env.workspaces : super.loadWorkspaces()
      }
    },
  }
})

vi.mock('../../services/workspace/local-space/local-space', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/workspace/local-space/local-space')>()
  return {
    ...actual,
    resolveLegacyAppBaseDir: (...args: Parameters<typeof actual.resolveLegacyAppBaseDir>) => {
      if (env.mockLocalSpaceMode === 'asset-stub') return 'D:\\app-data'
      if (env.mockLocalSpaceMode === 'cwd') return process.cwd()
      return actual.resolveLegacyAppBaseDir(...args)
    },
    resolveProfileAssetRoot: (...args: Parameters<typeof actual.resolveProfileAssetRoot>) => {
      if (env.mockLocalSpaceMode === 'asset-stub') return 'D:\\app-data\\assets'
      if (env.mockLocalSpaceMode === 'cwd') return process.cwd()
      return actual.resolveProfileAssetRoot(...args)
    },
  }
})

vi.mock('../../services/workspace/assets/asset-scanner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/workspace/assets/asset-scanner')>()
  return {
    ...actual,
    scanFileAssets: (...args: Parameters<typeof actual.scanFileAssets>) => (
      env.mockAssetServices ? env.scanFileAssets(...args) : actual.scanFileAssets(...args)
    ),
    scanFileAssetsInBackground: async (...args: Parameters<typeof actual.scanFileAssetsInBackground>) => (
      env.mockAssetServices ? env.scanFileAssets(...args) : actual.scanFileAssetsInBackground(...args)
    ),
  }
})

vi.mock('../../services/assets/skill-inventory-presentation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/assets/skill-inventory-presentation')>()
  return {
    ...actual,
    includeSkillPresentation: async (inventory: unknown, ...rest: unknown[]) => (
      env.mockAssetServices
        ? inventory
        : actual.includeSkillPresentation(inventory as never, ...(rest as [never]))
    ),
  }
})

vi.mock('../../services/assets/asset-document-resources', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/assets/asset-document-resources')>()
  return {
    ...actual,
    readAssetDocumentResource: (...args: Parameters<typeof actual.readAssetDocumentResource>) => (
      env.mockAssetServices ? env.readAssetDocumentResource(...args) : actual.readAssetDocumentResource(...args)
    ),
    openAssetDocumentLink: (...args: Parameters<typeof actual.openAssetDocumentLink>) => (
      env.mockAssetServices ? env.openAssetDocumentLink(...args) : actual.openAssetDocumentLink(...args)
    ),
  }
})

vi.mock('../../services/workspace/assets/workspace-asset-scan-authority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/workspace/assets/workspace-asset-scan-authority')>()
  return {
    ...actual,
    createMainOwnedWorkspaceAssetScanLease: vi.fn((options: Parameters<typeof actual.createMainOwnedWorkspaceAssetScanLease>[0]) => {
      if (!env.mockAssetServices) return actual.createMainOwnedWorkspaceAssetScanLease(options)
      const workspace = env.workspaces.find((entry) => entry.path === options.workspacePath)
      if (!workspace) throw new Error('asset_workspace_not_registered')
      return {
        workspace,
        authority: {
          rootPath: `${workspace.path}\\.hongbaoshu`,
          isCurrent: (): boolean => true,
          listDirectory: () => [],
          readUtf8File: () => ({ absolutePath: '', content: '', byteLength: 0 }),
        },
        release: env.releaseWorkspaceAssetLease,
      }
    }),
  }
})

vi.mock('../../services/assets/file-asset-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/assets/file-asset-store')>()
  return {
    ...actual,
    authorizeFileAssetMutationOperation: (...args: Parameters<typeof actual.authorizeFileAssetMutationOperation>) => (
      env.mockAssetServices ? ({ operation: true } as never) : actual.authorizeFileAssetMutationOperation(...args)
    ),
    authorizeFileAssetMutationTarget: (...args: Parameters<typeof actual.authorizeFileAssetMutationTarget>) => (
      env.mockAssetServices ? ({ target: true } as never) : actual.authorizeFileAssetMutationTarget(...args)
    ),
    getAssetDirectory: (...args: Parameters<typeof actual.getAssetDirectory>) => (
      env.mockAssetServices ? `D:\\asset-root\\${args[1]}\\${args[2]}` : actual.getAssetDirectory(...args)
    ),
    listAssetManifestPaths: (...args: Parameters<typeof actual.listAssetManifestPaths>) => (
      env.mockAssetServices ? ['D:\\asset-root\\prompt-modules\\default\\module.json'] : actual.listAssetManifestPaths(...args)
    ),
    readAssetManifest: (...args: Parameters<typeof actual.readAssetManifest>) => (
      env.mockAssetServices ? env.readAssetManifest(...args) : actual.readAssetManifest(...args)
    ),
    removeProfileAssetDirectory: (...args: Parameters<typeof actual.removeProfileAssetDirectory>) => (
      env.mockAssetServices ? env.removeProfileAssetDirectory(...args) : actual.removeProfileAssetDirectory(...args)
    ),
    removeAuthorizedAssetDirectory: (...args: Parameters<typeof actual.removeAuthorizedAssetDirectory>) => (
      env.mockAssetServices ? true : actual.removeAuthorizedAssetDirectory(...args)
    ),
    publishAssetWithCompanions: (...args: Parameters<typeof actual.publishAssetWithCompanions>) => (
      env.mockAssetServices ? env.publishAssetWithCompanions(...args) : actual.publishAssetWithCompanions(...args)
    ),
    writeAssetManifest: (...args: Parameters<typeof actual.writeAssetManifest>) => (
      env.mockAssetServices ? env.writeAssetManifest(...args) : actual.writeAssetManifest(...args)
    ),
  }
})

vi.mock('../../services/workspace/files/workspace-filesystem-authority-composition', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/workspace/files/workspace-filesystem-authority-composition')>()
  return {
    ...actual,
    issueMainOwnedWorkspaceContext: (...args: Parameters<typeof actual.issueMainOwnedWorkspaceContext>) => (
      env.mockAssetServices ? (env.issueMainOwnedWorkspaceContext(...args) as never) : actual.issueMainOwnedWorkspaceContext(...args)
    ),
  }
})

vi.mock('../../services/sandbox/execution-context/tool-execution-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/sandbox/execution-context/tool-execution-context')>()
  return {
    ...actual,
    releaseMainWorkspaceToolExecutionContext: (...args: Parameters<typeof actual.releaseMainWorkspaceToolExecutionContext>) => (
      env.mockAssetServices ? env.releaseMainWorkspaceToolExecutionContext(...args) : actual.releaseMainWorkspaceToolExecutionContext(...args)
    ),
  }
})

vi.mock('../../services/harness/agents/agent-runtime-assembly', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/harness/agents/agent-runtime-assembly')>()
  return {
    ...actual,
    invalidateAllSessionRuntimeAssetInventories: () => (
      env.mockInvalidateInventories ? env.invalidateAssetInventories() : actual.invalidateAllSessionRuntimeAssetInventories()
    ),
  }
})

vi.mock('@shared/prompts/defaultPromptModules', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/prompts/defaultPromptModules')>()
  return {
    ...actual,
    get defaultPromptModuleAssets() {
      return env.mockAssetServices ? [] : actual.defaultPromptModuleAssets
    },
  }
})

vi.mock('../../services/persistence/owner-only-secret-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/persistence/owner-only-secret-store')>()
  return {
    ...actual,
    readOwnerOnlySecretStoreDocument: () => (
      env.mockAssetServices ? env.secretDocument : actual.readOwnerOnlySecretStoreDocument()
    ),
    updateOwnerOnlySecretStoreDocument: (update: (current: Record<string, unknown>) => Record<string, unknown>) => {
      if (!env.mockAssetServices) return actual.updateOwnerOnlySecretStoreDocument(update)
      env.secretDocument = update(env.secretDocument)
      return env.secretDocument
    },
  }
})

vi.mock('../../services/persistence/database/app-database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/persistence/database/app-database')>()
  return {
    ...actual,
    getDb: () => (env.mockAppDb ? ({ open: true } as never) : actual.getDb()),
    getSessionById: (id: string) => (
      env.mockAppDb
        ? (id === 'session-a' ? ({ id, title: 'Task A' } as never) : null)
        : actual.getSessionById(id)
    ),
    onDatabaseClosing: (db: Parameters<typeof actual.onDatabaseClosing>[0], stop: () => void) => (
      env.mockAppDb ? undefined : actual.onDatabaseClosing(db, stop)
    ),
  }
})

vi.mock('../../services/persistence/agent-usage-governance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/persistence/agent-usage-governance')>()
  return {
    ...actual,
    monitorUsage: (...args: Parameters<typeof actual.monitorUsage>) => (
      env.mockAppDb ? (() => {}) : actual.monitorUsage(...args)
    ),
  }
})

vi.mock('../../services/harness/runtime-events/runtime-process-diagnostic-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/harness/runtime-events/runtime-process-diagnostic-store')>()
  return {
    ...actual,
    listProcessDiagnostics: () => (
      env.mockProcessDiagnostics ? [{ eventType: 'browser_window_unresponsive' } as never] : actual.listProcessDiagnostics()
    ),
  }
})

import { importHostPersonaPreset, readHostAssetInventory, writeHostAssetManifest } from '../../services/assets/host-asset-inventory'
import { emitRendererChatResponse } from '../../services/chat/dispatch/renderer-chat-response-ipc'
import type { AppUpdateService } from '../../services/config/app-update-service'
import { startDiagnosticJournal } from '../../services/harness/runtime-events/diagnostic-journal'
import { publishWorkbenchAttention } from '../../services/notifications/workbench-notification-events'
import { createSession, getDb } from '../../services/persistence/database/app-database'
import { hashRendererToolResult } from '../../services/persistence/renderer-tool-result-text'
import type { StorageManagementService } from '../../services/persistence/storage-management-service'
import { bindMainProvisionedSessionWorktree, clearMainHbsSessionWorkspaceRootSelection } from '../../services/tools/permissions/session-workspace-root-selection'
import { scanFileAssetsInBackground } from '../../services/workspace/assets/asset-scanner'
import '../../preload'
import { registerAppShutdownHandlers, registerAppUpdateHandlers } from './app-update-handler'
import { registerAssetHandlers } from './asset-handler'
import { registerDbHandlers, shutdownDb } from './db-handler'
import { registerDiagnosticHandlers, saveStartupDiagnostics } from './diagnostics-handler'
import { registerNotificationHandlers } from './notification-handler'
import { registerStorageHandlers } from './storage-handler'

const devOrigin = 'http://127.0.0.1:5173'
const devLocation = { kind: 'development-origin', origin: devOrigin } as const

function resetModes() {
  electronHarness.resetIpcState()
  env.listeners.clear()
  env.notifications.length = 0
  env.appPath = ''
  env.isPackaged = false
  env.storageRoot = ''
  env.profileRoot = ''
  env.useRealHostPinning = false
  env.mockFsExistsSync = false
  env.mockAssetServices = false
  env.mockWorkspaceRegistry = false
  env.mockLocalSpaceMode = 'real'
  env.mockConfigMode = 'asset-stub'
  env.mockAppDb = false
  env.mockInvalidateInventories = false
  env.mockProcessDiagnostics = false
  env.workspaces = []
  env.profiles = []
  env.failProfileSave = false
  env.secretDocument = {}
  env.storedNotifications = undefined
  vi.clearAllMocks()
  env.assertHostPinnedMainFrame.mockReset()
  env.existsSync.mockReset().mockReturnValue(false)
  env.writeAssetManifest.mockReset()
  env.scanFileAssets.mockReset().mockReturnValue({ assets: [], errors: [] })
  env.readAssetManifest.mockReset()
  env.publishAssetWithCompanions.mockReset()
  env.removeProfileAssetDirectory.mockReset().mockReturnValue(true)
  env.showSaveDialog.mockReset()
  env.showSaveDialogSync.mockReset()
  env.showErrorBox.mockReset()
  env.showItemInFolder.mockReset()
}

describe('asset IPC independent capability boundary', () => {
  beforeEach(() => {
    resetModes()
    env.mockFsExistsSync = true
    env.mockAssetServices = true
    env.mockWorkspaceRegistry = true
    env.mockLocalSpaceMode = 'asset-stub'
    env.mockConfigMode = 'asset-stub'
    env.mockInvalidateInventories = true
    env.workspaces = [{ id: 'ws-1', name: 'Workspace', path: 'D:\\workspace', branch: 'main' }]
    registerAssetHandlers(() => null, devLocation)
  })

  const sampleSkill = {
    id: 'skill-1',
    kind: 'skill',
    schemaVersion: 1,
    version: '1.0.0',
    name: 'Skill',
    source: 'local',
    scope: 'global',
    enabled: true,
    entry: 'SKILL.md',
  }

  it('restores profile inventory and reports an unavailable workspace without losing profile entries', async () => {
    const event = { sender: 'renderer' }
    await expect(electronHarness.ipcHandlers.get('assets:list-manifests')!(event, { kinds: ['skill'] })).resolves.toMatchObject({
      roots: { profileRoot: 'D:\\app-data\\assets', workspaceRoot: null },
      assets: [],
    })
    expect(env.assertHostPinnedMainFrame).toHaveBeenCalledWith(event, expect.any(Function), devLocation)

    await expect(electronHarness.ipcHandlers.get('assets:list-manifests')!({}, {
      kinds: ['skill'],
      workspacePath: 'D:\\unregistered',
    })).resolves.toMatchObject({
      roots: { workspaceRoot: null },
      errors: [{ scope: 'workspace', kind: 'skill', message: 'asset_workspace_not_registered' }],
    })

    await expect(electronHarness.ipcHandlers.get('assets:list-manifests')!({}, {
      kinds: ['skill'],
      workspacePath: 'D:\\workspace',
    })).resolves.toMatchObject({ roots: { workspaceRoot: 'D:\\workspace\\.hongbaoshu' } })
    expect(env.releaseWorkspaceAssetLease).toHaveBeenCalledOnce()
  })

  it('writes profile and exact registered workspace manifests independently of command permission mode', async () => {
    await expect(electronHarness.ipcHandlers.get('assets:write-manifest')!({}, {
      scope: 'profile',
      asset: sampleSkill,
      files: { 'SKILL.md': '# Skill' },
    })).resolves.toMatchObject({ scope: 'profile', asset: { id: 'skill-1' } })
    expect(env.writeAssetManifest).not.toHaveBeenCalled()
    expect(env.publishAssetWithCompanions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      root: 'D:\\app-data\\assets', asset: expect.objectContaining({ id: 'skill-1' }), files: { 'SKILL.md': '# Skill' },
    }))

    await expect(electronHarness.ipcHandlers.get('assets:write-manifest')!({}, {
      scope: 'workspace',
      workspacePath: 'D:\\workspace',
      asset: sampleSkill,
    })).resolves.toMatchObject({ scope: 'workspace', asset: { id: 'skill-1' } })
    expect(env.writeAssetManifest).toHaveBeenCalledOnce()
    expect(env.issueMainOwnedWorkspaceContext).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ folderPath: 'D:\\workspace', accessMode: 'workspace-write' }),
    )
    expect(env.releaseMainWorkspaceToolExecutionContext).toHaveBeenCalled()
  })

  it.each([
    ['write', 'assets:write-manifest'],
    ['delete', 'assets:delete-manifest'],
  ] as const)('rejects invalid scopes and missing workspace selectors for %s', async (_operation, channel) => {
    const invalidScope = channel === 'assets:write-manifest'
      ? { scope: 'workspcae', asset: sampleSkill }
      : { scope: 'workspcae', kind: 'skill', id: 'skill-1' }
    const missingWorkspace = channel === 'assets:write-manifest'
      ? { scope: 'workspace', asset: sampleSkill }
      : { scope: 'workspace', kind: 'skill', id: 'skill-1' }

    await expect(Promise.resolve().then(() => electronHarness.ipcHandlers.get(channel)!({}, invalidScope)))
      .rejects.toThrow('asset_scope_invalid')
    await expect(Promise.resolve().then(() => electronHarness.ipcHandlers.get(channel)!({}, missingWorkspace)))
      .rejects.toThrow('asset_workspace_selector_required')
    expect(env.writeAssetManifest).not.toHaveBeenCalled()
    expect(env.removeProfileAssetDirectory).not.toHaveBeenCalled()
  })

  it('rejects sanitized manifest path collisions before overwriting or deleting another asset identity', async () => {
    env.existsSync.mockReturnValue(true)
    env.readAssetManifest.mockReturnValue({ id: 'Custom Workflow', kind: 'plan-template' })

    await expect(electronHarness.ipcHandlers.get('assets:write-manifest')!({}, {
      scope: 'profile',
      asset: {
        id: 'custom-workflow',
        kind: 'plan-template',
        schemaVersion: 1,
        version: '1.0.0',
        name: 'Workflow',
        source: 'local',
        scope: 'global',
        enabled: true,
        templateType: 'hbs-method-workflow-v1',
        stepDefinitions: [{ index: 0, title: 'Run' }],
      },
    })).rejects.toThrow('asset_manifest_identity_collision')
    expect(env.writeAssetManifest).not.toHaveBeenCalled()

    expect(() => electronHarness.ipcHandlers.get('assets:delete-manifest')!({}, {
      scope: 'profile',
      kind: 'plan-template',
      id: 'custom-workflow',
    })).toThrow('asset_manifest_identity_collision')
    expect(env.removeProfileAssetDirectory).not.toHaveBeenCalled()
  })

  it('pins prompt source and document resource handlers to the main frame', async () => {
    const promptHandler = electronHarness.ipcHandlers.get('assets:prompt-module:read-source')!
    const event = { sender: 'renderer' }
    await expect(promptHandler(event, { id: USER_PROFILE_MODULE_ID, scope: 'profile' })).resolves.toMatchObject({
      id: USER_PROFILE_MODULE_ID, scope: 'profile', sourceKind: 'user-profile', content: expect.any(String),
    })
    await expect(promptHandler(event, { id: 'identity-core', filePath: 'D:\\private.txt' })).rejects.toThrow('prompt_module_source_request_invalid')
    env.assertHostPinnedMainFrame.mockImplementationOnce(() => { throw new Error('wrong-main-frame') })
    expect(() => promptHandler(event, { id: 'identity-core', scope: 'builtin' })).toThrow('wrong-main-frame')

    for (const [operation, method] of [['read', 'readAssetDocumentResource'], ['open', 'openAssetDocumentLink']] as const) {
      const docHandler = electronHarness.ipcHandlers.get(ASSET_DOCUMENT_RESOURCE_CHANNELS[operation])!
      const request = { source: { kind: 'skill', id: 'office:word', scope: 'system', installationId: 'installed-office' }, href: './images/chart.png' }
      const result = operation === 'read' ? { fileName: 'chart.png', mimeType: 'image/png', previewContentBase64: 'AA==' } : undefined
      env[method].mockResolvedValueOnce(result)
      await expect(docHandler(event, request)).resolves.toEqual(result)
      expect(env[method]).toHaveBeenCalledExactlyOnceWith(request, expect.objectContaining({
        readInventory: expect.any(Function), manager: expect.any(Function), openPath: expect.any(Function),
      }))
      env.assertHostPinnedMainFrame.mockImplementationOnce(() => { throw new Error('wrong-main-frame') })
      expect(() => docHandler(event, request)).toThrow('wrong-main-frame')
      expect(env[method]).toHaveBeenCalledTimes(1)
    }
  })

  it('classifies legacy MCP env values on the Host and rolls back credential migration on write failure', async () => {
    const asset: McpServerAsset = {
      id: 'mcp-workspace', kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'MCP',
      source: 'local', scope: 'workspace', enabled: true, transport: 'stdio',
      env: { TOKEN: 'keep-secret', NODE_ENV: 'production', LATER: 'keep-unclassified' },
    }
    env.scanFileAssets.mockReturnValueOnce({ assets: [], errors: [] }).mockReturnValueOnce({
      assets: [{ scope: 'workspace', kind: 'mcp-server', manifestPath: 'D:\\workspace\\server.json', asset }], errors: [],
    } as never)
    const inventory = await electronHarness.ipcHandlers.get('assets:list-manifests')!({}, { kinds: ['mcp-server'], workspacePath: 'D:\\workspace' }) as { assets: Array<{ asset: McpServerAsset }> }
    const visible = inventory.assets[0].asset
    expect(visible.env).toBeUndefined()
    expect(JSON.stringify(visible)).not.toContain('keep-secret')

    env.existsSync.mockReturnValue(true)
    env.readAssetManifest.mockReturnValue(asset)
    const result = await electronHarness.ipcHandlers.get('assets:write-manifest')!({}, {
      scope: 'workspace', workspacePath: 'D:\\workspace', asset: { ...visible, name: 'Renamed' },
      mcpEnvClassifications: { TOKEN: { kind: 'credential' }, NODE_ENV: { kind: 'plain' } },
    }) as { asset: McpServerAsset }
    const written = env.writeAssetManifest.mock.calls[0][1] as McpServerAsset
    expect(written.env).toEqual({ LATER: 'keep-unclassified' })
    expect(written.plainEnv).toEqual({ NODE_ENV: 'production' })
    expect(written.envCredentialRefs!.TOKEN).toBeTruthy()
    expect(JSON.stringify(written)).not.toContain('keep-secret')
    expect(result.asset.legacyEnvKeys).toEqual(['LATER'])
    expect(result.asset.env).toBeUndefined()
    expect(env.secretDocument.mcpCredentials).toEqual([expect.objectContaining({ value: 'keep-secret' })])
    expect(electronHarness.ipcHandlers.get('mcp:credentials:list')!({})).toEqual([expect.objectContaining({ configured: true })])
    expect(JSON.stringify(electronHarness.ipcHandlers.get('mcp:credentials:list')!({}))).not.toContain('keep-secret')

    env.secretDocument = {}
    const failedAsset: McpServerAsset = {
      id: 'mcp-failure', kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'MCP',
      source: 'local', scope: 'workspace', enabled: true, transport: 'stdio', env: { TOKEN: 'keep-secret' },
    }
    env.readAssetManifest.mockReturnValue(failedAsset)
    env.writeAssetManifest.mockImplementationOnce(() => { throw new Error('disk unavailable') })
    await expect(electronHarness.ipcHandlers.get('assets:write-manifest')!({}, {
      scope: 'workspace', workspacePath: 'D:\\workspace', asset: { ...failedAsset, env: undefined, legacyEnvKeys: ['TOKEN'] },
      mcpEnvClassifications: { TOKEN: { kind: 'credential' } },
    })).rejects.toThrow('disk unavailable')
    expect(env.secretDocument.mcpCredentials).toEqual([])
    expect(failedAsset.env!.TOKEN).toBe('keep-secret')
  })
})

describe('asset delete IPC to Main-owned filesystem sink', () => {
  const cleanup: Array<() => void> = []

  beforeEach(() => {
    resetModes()
    env.mockWorkspaceRegistry = true
    env.mockLocalSpaceMode = 'cwd'
    env.mockConfigMode = 'asset-stub'
    env.mockInvalidateInventories = true
  })

  afterEach(() => {
    for (const dispose of cleanup.splice(0).reverse()) dispose()
  })

  it('deletes an exact registered workspace asset and rejects an unregistered selector', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-asset-delete-success-'))
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
    const workspace = { id: 'asset-workspace-success', name: 'Asset workspace', path: fs.realpathSync.native(root), branch: 'main' }
    env.workspaces = [workspace]

    const assetDirectory = path.join(workspace.path, '.hongbaoshu', 'skills', 'skill-1')
    const manifestPath = path.join(assetDirectory, 'skill.json')
    fs.mkdirSync(assetDirectory, { recursive: true })
    fs.writeFileSync(manifestPath, '{"id":"skill-1","kind":"skill"}', 'utf8')
    fs.writeFileSync(path.join(assetDirectory, 'SKILL.md'), '# Skill', 'utf8')

    registerAssetHandlers(() => null, devLocation)
    const event = { sender: 'renderer' }
    expect(electronHarness.ipcHandlers.get('assets:delete-manifest')!(event, {
      scope: 'workspace',
      workspacePath: workspace.path,
      kind: 'skill',
      id: 'skill-1',
    })).toMatchObject({ scope: 'workspace', kind: 'skill', manifestPath, deleted: true })
    expect(fs.existsSync(assetDirectory)).toBe(false)
    expect(env.assertHostPinnedMainFrame).toHaveBeenCalledWith(event, expect.any(Function), devLocation)
    expect(env.invalidateAssetInventories).toHaveBeenCalledOnce()

    fs.mkdirSync(assetDirectory, { recursive: true })
    fs.writeFileSync(manifestPath, '{"id":"skill-1","kind":"skill"}', 'utf8')
    expect(() => electronHarness.ipcHandlers.get('assets:delete-manifest')!({}, {
      scope: 'workspace',
      workspacePath: path.join(workspace.path, 'forged'),
      kind: 'skill',
      id: 'skill-1',
    })).toThrow('asset_workspace_not_registered')
    expect(fs.existsSync(manifestPath)).toBe(true)
  })
})

describe('host asset inventory', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let artifacts = ''
  const sessions: string[] = []

  function writeSkill(assetRoot: string, id: string) {
    const directory = path.join(assetRoot, 'skills', id)
    fs.mkdirSync(directory, { recursive: true })
    const asset: SkillAsset = { id, kind: 'skill', schemaVersion: 1, version: '1.0.0', name: id, source: 'local', scope: 'workspace', enabled: true, entry: 'SKILL.md', slots: ['chat.composer'], tags: ['编码'] }
    fs.writeFileSync(path.join(directory, 'skill.json'), JSON.stringify(asset))
    fs.writeFileSync(path.join(directory, 'SKILL.md'), `# ${id}\n\nPreserve this skill original.`)
  }
  const ids = (result: Awaited<ReturnType<typeof readHostAssetInventory>>) => result.assets.map((entry) => entry.asset.id)

  beforeEach(() => {
    resetModes()
    fs.mkdirSync(parent, { recursive: true })
    artifacts = fs.mkdtempSync(path.join(parent, 'assets-'))
    env.appPath = path.join(artifacts, 'user-data')
    env.storageRoot = env.appPath
    env.profileRoot = path.join(artifacts, 'profile-assets')
    env.mockConfigMode = 'inventory'
    env.profiles = normalizeAgentProfiles(undefined)
    fs.mkdirSync(path.join(env.appPath, 'extensions'), { recursive: true })
    fs.mkdirSync(env.profileRoot, { recursive: true })
    vi.stubEnv('HBS_PROFILE_ASSET_ROOT', env.profileRoot)
    writeSkill(env.profileRoot, 'profile-skill')
  })

  afterEach(async () => {
    for (const sessionId of sessions.splice(0)) clearMainHbsSessionWorkspaceRootSelection(sessionId)
    vi.unstubAllEnvs()
    if (path.dirname(artifacts) === parent) await fs.promises.rm(artifacts, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  it('preserves conditional prompt settings and opaque extension fields when an older editor saves the body', async () => {
    const asset = {
      kind: 'prompt-module' as const, id: 'reaction', name: 'Reaction', version: '1', schemaVersion: 1, enabled: true,
      source: 'local' as const, scope: 'global' as const, inlineContent: 'original',
    }
    await writeHostAssetManifest({
      asset: {
        ...asset, activationScope: 'global', sceneMatchers: ['slot:*/stage'], tagMatchers: ['actor:*'],
        modelMatchers: ['gpt*'], samplingParameters: { temperature: 0.5 }, disabledPromptBlockIds: ['context-scope'], metadata: { futureKey: 2 },
      },
    }, () => null)
    const saved = await writeHostAssetManifest({ asset: { ...asset, inlineContent: 'changed' } }, () => null)
    expect(JSON.parse(fs.readFileSync(saved.manifestPath, 'utf8'))).toMatchObject({
      activationScope: 'global', tagMatchers: ['actor:*'], sceneMatchers: ['slot:*/stage'], modelMatchers: ['gpt*'],
      samplingParameters: { temperature: 0.5 }, disabledPromptBlockIds: ['context-scope'], metadata: { futureKey: 2 }, inlineContent: 'changed',
    })
    const invalid = { ...asset, id: 'future-rule', activationScope: { futureScope: 1 } }
    const file = path.join(env.profileRoot, 'prompt-modules', 'future.json')
    fs.writeFileSync(file, JSON.stringify(invalid))
    const inventory = await readHostAssetInventory({ kinds: ['prompt-module'], fresh: true })
    expect(inventory.assets.find(entry => entry.asset.id === asset.id)?.asset).toMatchObject({ activationScope: 'global', tagMatchers: ['actor:*'] })
    expect(inventory.errors).toContainEqual(expect.objectContaining({ manifestPath: file, message: expect.stringContaining('activationScope') }))
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(invalid)
  })

  it('keeps scanning installed skills and other asset kinds beyond the former shared inventory budget', async () => {
    const skills = path.join(env.profileRoot, 'skills')
    const presets = path.join(env.profileRoot, 'tool-presets')
    fs.mkdirSync(presets, { recursive: true })
    for (let index = 0; index < 520; index += 1) {
      fs.writeFileSync(path.join(skills, `skill-${index}.md`), `---\nid: skill-${index}\n---\n${'x'.repeat(9000)}`)
    }
    fs.writeFileSync(path.join(presets, 'later-preset.json'), JSON.stringify({
      id: 'later-preset', kind: 'tool-preset', schemaVersion: 1, version: '1', name: 'Later preset',
      source: 'local', scope: 'global', enabled: true, toolNames: ['file_read'],
    }))
    const result = await readHostAssetInventory({ kinds: ['skill', 'tool-preset'], fresh: true })
    expect(result.errors).toEqual([])
    expect(result.assets.filter(entry => entry.scope === 'profile' && entry.kind === 'skill')).toHaveLength(521)
    expect(ids(result)).toContain('later-preset')
  }, 15_000)

  it('rebuilds file skill body projections after edits, retains missing-entry metadata, and rolls back concurrent manifest changes', async () => {
    const id = 'edited-raw-skill'
    let asset: SkillAsset = {
      id, kind: 'skill', schemaVersion: 1, version: '1.0.0', name: 'Edited raw skill', source: 'local', scope: 'global',
      enabled: true, entry: 'SKILL.md', slots: ['chat.composer'],
      metadata: { body: '# Original body\r\n', bodyStorage: 'asset-entry', bodyFormat: 'markdown', future: { retained: true } },
    }
    const original = await writeHostAssetManifest({ scope: 'profile', asset, files: { 'SKILL.md': '# Original body\r\n' } }, () => null)
    const entryPath = path.join(path.dirname(original.manifestPath), 'SKILL.md')
    const expectCurrentBody = async (body: string, fresh: boolean) => {
      const reopened = await readHostAssetInventory({ kinds: ['skill'], fresh })
      expect(reopened.errors).toEqual([])
      expect(reopened.assets.find((entry) => entry.asset.id === id)?.asset.metadata?.body).toBe(body)
      const background = await scanFileAssetsInBackground({ profileRoot: env.profileRoot }, {
        scopes: ['profile'], kinds: ['skill'], canonicalReadRoot: env.profileRoot,
      })
      expect(background.errors).toEqual([])
      expect(background.assets.find((entry) => entry.asset.id === id)?.asset.metadata?.body).toBe(body)
    }
    await expectCurrentBody('# Original body\r\n', false)
    const externalBody = '\r\n```python\r\nprint("external")\r\n```\r\n'
    fs.writeFileSync(entryPath, externalBody)
    await expectCurrentBody(externalBody, true)

    const metadata = { ...asset.metadata }
    delete metadata.body
    asset = { ...asset, metadata }
    for (const body of ['\r\n\r\n```python\r\n\tprint("edited")\r\n```\r\n\r\n \t', '']) {
      const written = await writeHostAssetManifest({ scope: 'profile', asset, files: { 'SKILL.md': body } }, () => null)
      const stored = JSON.parse(fs.readFileSync(written.manifestPath, 'utf8')) as SkillAsset
      expect(stored.metadata).not.toHaveProperty('body')
      expect(stored.metadata).toMatchObject({ future: { retained: true } })
      expect(fs.readFileSync(entryPath, 'utf8')).toBe(body)
      await expectCurrentBody(body, false)
    }

    const missingBody = '\r\nRetained source when entry is missing.\r\n'
    await writeHostAssetManifest({
      scope: 'profile',
      asset: { id: 'missing-entry', kind: 'skill', schemaVersion: 1, version: '1.0.0', name: 'Missing entry', source: 'local', scope: 'global', enabled: true, entry: 'SKILL.md', metadata: { body: missingBody, bodyStorage: 'asset-entry' } },
    }, () => null)
    const missingReopened = await readHostAssetInventory({ kinds: ['skill'], fresh: true })
    expect(missingReopened.assets.find((entry) => entry.asset.id === 'missing-entry')?.asset.metadata?.body).toBe(missingBody)

    const pubAsset: SkillAsset = { id: 'publication-test', kind: 'skill', schemaVersion: 1, version: '1', name: 'Original', source: 'local', scope: 'global', enabled: true, entry: 'SKILL.md' }
    const first = await writeHostAssetManifest({ asset: pubAsset, files: { 'SKILL.md': 'original body' } }, () => null)
    const directory = path.dirname(first.manifestPath)
    const bodyFile = path.join(directory, 'SKILL.md')
    const changed = { ...pubAsset, name: 'Changed externally' }
    const committed = vi.fn()
    await expect(writeHostAssetManifest({ asset: { ...pubAsset, name: 'Attempted change' }, files: { 'SKILL.md': 'attempted body' } }, () => null, {
      assertCurrent() {
        if (fs.readdirSync(directory).some(entry => entry.startsWith('.asset-write-'))) {
          fs.renameSync(first.manifestPath, path.join(directory, 'older.json'))
          fs.writeFileSync(first.manifestPath, JSON.stringify(changed))
        }
      },
      onCommitted: committed,
    })).rejects.toThrow('asset_changed_since_review')
    expect(committed).not.toHaveBeenCalled()
    expect(fs.readFileSync(bodyFile, 'utf8')).toBe('original body')
    expect(JSON.parse(fs.readFileSync(first.manifestPath, 'utf8'))).toEqual(changed)
    expect(fs.readdirSync(directory).some(entry => entry.startsWith('.asset-write-'))).toBe(false)
  })

  it('retains unrecognized persona import rules and completes resumed imports idempotently', () => {
    const source = JSON.stringify({ future: { scope: 'weather' }, rules: [null, { sceneMatchers: ['chat'] }] })
    const importIds = personaImportIds(createHash('sha256').update(source).digest('hex'))
    const common = { kind: 'prompt-module', schemaVersion: 1, name: 'Scene', inlineContent: 'content' }
    const result = importHostPersonaPreset({
      source,
      profile: { id: importIds.profile, name: 'Role' },
      modules: [
        null,
        { ...common, id: importIds.module(1), tagMatchers: { future: true } },
        { ...common, id: importIds.module(2), activationScope: 'global', sceneMatchers: ['chat'], future: { scope: 'weather' } },
      ],
      pack: { id: importIds.pack, kind: 'prompt-pack', schemaVersion: 1, name: 'Package' },
    })
    expect(result.diagnostics?.map(issue => issue.path)).toEqual(['promptModules[0]', 'promptModules[1]'])
    const read = (index: number) => JSON.parse(fs.readFileSync(path.join(env.profileRoot, 'prompt-modules', importIds.module(index), 'module.json'), 'utf8'))
    expect(read(1).tagMatchers).toEqual({ future: true })
    expect(read(2)).toMatchObject({ activationScope: 'global', sceneMatchers: ['chat'], future: { scope: 'weather' } })
    expect(fs.readFileSync(path.join(env.profileRoot, 'prompt-packs', importIds.pack, 'import-source.json'), 'utf8')).toBe(source)

    const resumeSource = '\uFEFF{\r\n  "name": "Imported"\r\n}\r\n'
    const resumeIds = personaImportIds(createHash('sha256').update(resumeSource).digest('hex'))
    const profile = { ...normalizeAgentProfiles([{ id: resumeIds.profile, name: 'Imported' }])[0], promptModuleRefs: [{ kind: 'prompt-module', id: resumeIds.module(0) }] }
    const input = {
      source: resumeSource,
      profile,
      modules: [{ id: resumeIds.module(0), kind: 'prompt-module', schemaVersion: 1, name: 'Imported module', inlineContent: 'exact prompt' }],
      pack: { id: resumeIds.pack, kind: 'prompt-pack', schemaVersion: 1, name: 'Imported package' },
    }
    env.failProfileSave = true
    expect(() => importHostPersonaPreset(input)).toThrow('1/1 个模块就绪')
    const packDirectory = path.join(env.profileRoot, 'prompt-packs', resumeIds.pack)
    const moduleFilename = path.join(env.profileRoot, 'prompt-modules', resumeIds.module(0), 'module.json')
    expect(fs.readFileSync(path.join(packDirectory, 'import-source.json'), 'utf8')).toBe(resumeSource)
    expect(fs.readFileSync(path.join(packDirectory, 'pack.json'), 'utf8')).toContain('personaImportDigest')
    const edited = { ...JSON.parse(fs.readFileSync(moduleFilename, 'utf8')), inlineContent: 'edited after first attempt' }
    fs.writeFileSync(moduleFilename, JSON.stringify(edited))
    env.failProfileSave = false
    expect(importHostPersonaPreset(input).profiles.filter(item => item.id === resumeIds.profile)).toHaveLength(1)
    expect(importHostPersonaPreset(input).profiles.filter(item => item.id === resumeIds.profile)).toHaveLength(1)
    expect(JSON.parse(fs.readFileSync(moduleFilename, 'utf8'))).toEqual(edited)
  })

  it('enforces scoped workspace leases, private session worktree bindings, and rejects sidecar junctions', async () => {
    const workspace = path.join(artifacts, 'registered')
    writeSkill(path.join(workspace, '.hongbaoshu'), 'workspace-skill')
    env.workspaces = [{ id: 'registered-workspace', name: 'Registered', path: workspace, branch: 'main' }]
    const scoped = await readHostAssetInventory({ kinds: ['skill'], workspacePath: workspace, sessionId: 'active-session' })
    expect(ids(scoped)).toEqual(expect.arrayContaining(['profile-skill', 'workspace-skill']))
    expect(scoped.assets.some((entry) => entry.scope === 'system')).toBe(true)
    expect(scoped.errors).toEqual([])

    const outsider = path.join(artifacts, 'not-registered')
    writeSkill(path.join(outsider, '.hongbaoshu'), 'outside-skill')
    const rejected = await readHostAssetInventory({ kinds: ['skill'], workspacePath: outsider, sessionId: 'active-session' })
    expect(ids(rejected)).toContain('profile-skill')
    expect(ids(rejected)).not.toContain('outside-skill')
    expect(rejected.errors).toEqual(expect.arrayContaining([expect.objectContaining({ scope: 'workspace', kind: 'skill' })]))

    const worktree = path.join(artifacts, 'session-worktree')
    writeSkill(path.join(worktree, '.hongbaoshu'), 'session-skill')
    const sessionId = `session-${randomUUID()}`
    sessions.push(sessionId)
    expect(bindMainProvisionedSessionWorktree({ sessionId, workspace: { id: 'private-worktree', path: worktree, kind: 'worktree', sessionId } })).toBeDefined()
    expect(ids(await readHostAssetInventory({ kinds: ['skill'], workspacePath: worktree, sessionId }))).toEqual(expect.arrayContaining(['profile-skill', 'session-skill']))
    for (const request of [{ workspacePath: worktree, sessionId: 'another-session' }, { workspacePath: path.join(worktree, '.hongbaoshu'), sessionId }]) {
      const denied = await readHostAssetInventory({ kinds: ['skill'], ...request })
      expect(ids(denied)).not.toContain('session-skill')
      expect(denied.errors.some((error) => error.scope === 'workspace')).toBe(true)
    }
    clearMainHbsSessionWorkspaceRootSelection(sessionId)
    expect(ids(await readHostAssetInventory({ kinds: ['skill'], workspacePath: worktree, sessionId }))).not.toContain('session-skill')

    const junctionWs = path.join(artifacts, 'junction-workspace')
    const outsideAssets = path.join(artifacts, 'outside-assets')
    fs.mkdirSync(junctionWs)
    writeSkill(outsideAssets, 'outside-through-junction')
    fs.symlinkSync(outsideAssets, path.join(junctionWs, '.hongbaoshu'), process.platform === 'win32' ? 'junction' : 'dir')
    env.workspaces = [{ id: 'junction-workspace', name: 'Junction', path: junctionWs, branch: 'main' }]
    const junctionResult = await readHostAssetInventory({ kinds: ['skill'], workspacePath: junctionWs })
    expect(ids(junctionResult)).not.toContain('outside-through-junction')
    expect(ids(junctionResult)).toContain('profile-skill')
    expect(junctionResult.errors.some((error) => error.scope === 'workspace')).toBe(true)
    expect((await readHostAssetInventory({ kinds: ['skill'] })).errors).toEqual([])
  })
})

describe('system IPC boundaries: updates, storage, diagnostics, notifications, and DB tool-result readback', () => {
  afterEach(async () => {
    for (const stop of env.beforeQuit.splice(0)) stop()
    await shutdownDb()
  })

  it('enforces host-pinned trust and forwards state changes for app updates and storage handlers', async () => {
    resetModes()
    env.assertHostPinnedMainFrame.mockImplementation((event: { trusted?: boolean }) => {
      if (!event?.trusted) throw new Error('untrusted_frame')
    })

    let listener: ((snapshot: AppUpdateSnapshotDto) => void) | undefined
    const send = vi.fn()
    const snapshot: AppUpdateSnapshotDto = { currentVersion: '0.1.0', status: 'downloaded', availableVersion: '0.2.0' }
    const updateService = {
      getState: vi.fn(() => snapshot),
      checkForUpdates: vi.fn(async () => snapshot),
      downloadUpdate: vi.fn(async () => snapshot),
      restartAndInstall: vi.fn(() => ({ ...snapshot, status: 'installing' as const })),
      notifyTrigger: vi.fn(),
      setAllowPrerelease: vi.fn(async (enabled: boolean) => ({ ...snapshot, allowPrerelease: enabled })),
      subscribe: vi.fn((cb: (next: AppUpdateSnapshotDto) => void) => { listener = cb; return () => { listener = undefined } }),
    } as unknown as AppUpdateService

    const requestUpdate = vi.fn()
    const dispose = registerAppUpdateHandlers(
      () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }) as never,
      { kind: 'packaged', entryUrl: 'file:///app/index.html' } as never,
      updateService,
      requestUpdate,
    )

    expect(() => electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.getState)?.({ trusted: false })).toThrow('untrusted_frame')
    expect(electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.getState)?.({ trusted: true })).toEqual(snapshot)
    await expect(electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.check)?.({ trusted: true })).resolves.toEqual(snapshot)
    expect(() => electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.restartAndInstall)?.({ trusted: false })).toThrow('untrusted_frame')
    expect(electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.restartAndInstall)?.({ trusted: true })).toEqual(snapshot)
    expect(requestUpdate).toHaveBeenCalledOnce()
    expect(updateService.restartAndInstall).not.toHaveBeenCalled()
    expect(() => electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.notifyOnline)?.({ trusted: false })).toThrow('untrusted_frame')
    expect(electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.notifyOnline)?.({ trusted: true })).toEqual(snapshot)
    expect((updateService as unknown as { notifyTrigger: ReturnType<typeof vi.fn> }).notifyTrigger).toHaveBeenCalledWith('network_online')
    expect(() => electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.setAllowPrerelease)?.({ trusted: false }, true)).toThrow('untrusted_frame')
    expect(() => electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.setAllowPrerelease)?.({ trusted: true }, 'yes')).toThrow('allowPrerelease must be a boolean')
    await expect(electronHarness.ipcHandlers.get(APP_UPDATE_CHANNELS.setAllowPrerelease)?.({ trusted: true }, true)).resolves.toEqual({ ...snapshot, allowPrerelease: true })
    listener?.(snapshot)
    expect(send).toHaveBeenCalledWith(APP_UPDATE_CHANNELS.stateChanged, snapshot)
    dispose()
    const ready = vi.fn()
    const commit = vi.fn(() => true)
    const shutdown = new AppShutdownCoordinator({
      activity: () => ({ ids: ['active'], approvals: 0 }), downloadedVersion: () => '0.2.0',
      recheckUpdate: async () => true,
      updateError: reason => reason,
      saveDrafts: async () => {}, resumeEditing: vi.fn(), changed: vi.fn(), commit,
    })
    const release = registerAppShutdownHandlers(() => null, devLocation, shutdown, ready)
    try {
      const state = shutdown.request('update')
      const get = electronHarness.ipcHandlers.get(APP_SHUTDOWN_CHANNELS.getState)!
      const act = electronHarness.ipcHandlers.get(APP_SHUTDOWN_CHANNELS.action)!
      expect(() => get({ trusted: false })).toThrow('untrusted_frame')
      expect(ready).not.toHaveBeenCalled()
      expect(get({ trusted: true })).toEqual(state)
      expect(ready).toHaveBeenCalledOnce()
      expect(() => act({ trusted: false }, 'now', state.revision)).toThrow('untrusted_frame')
      expect(() => act({ trusted: true }, 'yes', state.revision)).toThrow('invalid_shutdown_action')
      expect(() => act({ trusted: true }, 'now', '1')).toThrow('invalid_shutdown_action')
      expect(() => act({ trusted: true }, 'now', NaN)).toThrow('invalid_shutdown_action')
      expect(act({ trusted: true }, 'cancel', state.revision)).toMatchObject({ phase: 'idle' })
      expect(commit).not.toHaveBeenCalled()
    } finally { release(); shutdown.dispose() }
    expect(electronHarness.ipcHandlers.size).toBe(0)

    const storageService = { inspect: vi.fn(), clearCache: vi.fn(), openDirectory: vi.fn() } as unknown as StorageManagementService
    registerStorageHandlers(() => null, devLocation, storageService)
    expect(() => electronHarness.ipcHandlers.get(STORAGE_MANAGEMENT_CHANNELS.inspect)?.({ trusted: false })).toThrow('untrusted_frame')
    expect(() => electronHarness.ipcHandlers.get(STORAGE_MANAGEMENT_CHANNELS.clearCache)?.({ trusted: false }, { target: 'tts_cache' })).toThrow('untrusted_frame')
    expect(() => electronHarness.ipcHandlers.get(STORAGE_MANAGEMENT_CHANNELS.openDirectory)?.({ trusted: false }, { target: 'app_data' })).toThrow('untrusted_frame')
    expect(storageService.inspect).not.toHaveBeenCalled()
    expect(storageService.clearCache).not.toHaveBeenCalled()
    expect(storageService.openDirectory).not.toHaveBeenCalled()
  })

  it('validates pinned frame and exports redacted diagnostic archives and startup reports', async () => {
    resetModes()
    env.isPackaged = true
    env.mockProcessDiagnostics = true
    const register = (journal?: ReturnType<typeof startDiagnosticJournal>) => registerDiagnosticHandlers(
      () => ({} as BrowserWindow), { kind: 'development-origin', origin: 'http://localhost:5173' }, journal,
    )
    const save = (value: unknown) => electronHarness.ipcHandlers.get(DIAGNOSTIC_CHANNELS.export)!({}, value)
    const report = (value: unknown) => electronHarness.ipcHandlers.get(DIAGNOSTIC_CHANNELS.renderer)!({}, value)

    register()
    env.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('untrusted') })
    expect(() => report({ source: 'error' })).toThrow('untrusted')
    await expect(save({ kind: 'recent' })).rejects.toThrow('untrusted')
    env.assertHostPinnedMainFrame.mockReset()
    expect(await save({ kind: 'tool', callId: 42 })).toBe('failed')
    expect(env.showSaveDialog).not.toHaveBeenCalled()
    env.showSaveDialog.mockResolvedValue({ canceled: true })
    expect(await save({ kind: 'recent', filePath: 'ignored.zip' })).toBe('cancelled')
    expect(env.showItemInFolder).not.toHaveBeenCalled()

    const root = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(root, { recursive: true })
    const dir = await fs.promises.mkdtemp(path.join(root, 'diag-ipc-'))
    try {
      const file = path.join(dir, 'chosen.zip')
      register(startDiagnosticJournal(dir))
      report({ source: 'error', name: 'TypeError', line: 3, message: 'PRIVATE', stack: 'PRIVATE' })
      report({ source: 'PRIVATE', name: 'PRIVATE' })
      env.showSaveDialog.mockResolvedValue({ canceled: false, filePath: file })
      expect(await save({ kind: 'recent', filePath: path.join(dir, 'ignored.zip') })).toBe('saved')
      expect(env.showItemInFolder).toHaveBeenCalledWith(file)
      expect(await fs.promises.readdir(dir)).not.toContain('ignored.zip')
      const data = unzipSync(await fs.promises.readFile(file))
      expect(strFromU8(data['events.jsonl'])).toContain('TypeError')
      expect(strFromU8(data['events.jsonl'])).not.toContain('PRIVATE')
      expect(strFromU8(data['process-diagnostics.json'])).toContain('browser_window_unresponsive')
      const startup = path.join(dir, 'startup.zip')
      env.showSaveDialogSync.mockReturnValue(startup)
      saveStartupDiagnostics('db_init')
      expect(strFromU8(unzipSync(await fs.promises.readFile(startup))['events.jsonl'])).toContain('db_init')
      expect(env.showErrorBox).not.toHaveBeenCalled()
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects untrusted frames and routes notification clicks back to the task through typed preload', async () => {
    resetModes()
    env.useRealHostPinning = true
    env.mockConfigMode = 'notification'
    env.mockAppDb = true

    const frame = { url: `${devOrigin}/#/chat` }
    const contents = { mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false, send: vi.fn(),
      isFocused: vi.fn(() => false), isDevToolsFocused: vi.fn(() => false) }
    const view = new WebContentsView()
    const embeddedFocus = vi.fn(() => true)
    Object.assign(view.webContents, { isFocused: embeddedFocus, isDevToolsFocused: () => false })
    Object.assign(view, { children: [] })
    const retiringView = new WebContentsView()
    vi.mocked(retiringView.getVisible).mockImplementation(() => { throw new Error('detached') })
    const win = { webContents: contents, contentView: { children: [retiringView, view] }, isVisible: () => true, isFocusable: () => true,
      isDestroyed: () => false, isFocused: () => false, isMinimized: vi.fn(() => false), restore: vi.fn(), show: vi.fn(), focus: vi.fn() }
    const trustedEvent = { sender: contents, senderFrame: frame }
    let currentEvent: unknown = trustedEvent
    const api = env.exposed as WorkbenchApi

    env.loadNotificationsConfig.mockReset().mockImplementation(() => ({ workbenchNotifications: env.storedNotifications }))
    env.updateNotificationsConfig.mockReset().mockImplementation((value: { workbenchNotifications: unknown }) => { env.storedNotifications = value.workbenchNotifications })
    env.invoke.mockReset().mockImplementation(async (channel: string, input: unknown) => electronHarness.ipcHandlers.get(channel)!(currentEvent, input))
    contents.send.mockReset().mockImplementation((channel, payload) => {
      for (const listener of env.listeners.get(channel) ?? []) listener({}, payload)
    })

    registerNotificationHandlers(() => win as unknown as BrowserWindow, devLocation)

    for (const invalid of [{ sender: {}, senderFrame: frame }, { sender: contents, senderFrame: { url: frame.url } }]) {
      currentEvent = invalid
      await expect(api.getNotificationSettings()).rejects.toThrow()
      await expect(api.updateNotificationSettings({ sound: true })).rejects.toThrow()
    }
    expect(env.loadNotificationsConfig).not.toHaveBeenCalled()
    expect(env.updateNotificationsConfig).not.toHaveBeenCalled()

    currentEvent = trustedEvent
    expect((await api.getNotificationSettings()).preferences).toMatchObject({ completed: 'unfocused', subagentCompleted: false })
    const complete = (id: string) => publishWorkbenchAttention({
      window: win as unknown as BrowserWindow, kind: 'completed', sessionId: 'session-a', id,
    })
    complete('embedded')
    expect(embeddedFocus).toHaveBeenCalled()
    embeddedFocus.mockReturnValue(false)
    contents.isDevToolsFocused.mockReturnValueOnce(true)
    complete('devtools')
    contents.isFocused.mockReturnValueOnce(true)
    complete('web-contents')
    const child = { ...win, isFocused: () => true }
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([child as unknown as BrowserWindow])
    complete('child')
    expect(env.notifications).toHaveLength(0)
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([
      { ...child, isFocusable: () => false }, { ...child, isVisible: () => false }, { ...child, isDestroyed: () => true },
    ] as unknown as BrowserWindow[])
    win.isMinimized.mockReturnValue(true)
    expect((await api.updateNotificationSettings({ sound: true })).preferences.sound).toBe(true)
    const opened = vi.fn()
    const stop = api.onNotificationOpenSession(opened)
    emitRendererChatResponse(win as unknown as BrowserWindow, { type: 'response', sessionId: 'session-a', messageId: 'answer-a', content: '', isComplete: true, finishReason: 'stop' })
    expect(env.notifications).toHaveLength(0)
    publishWorkbenchAttention({ window: win as unknown as BrowserWindow, kind: 'completed', sessionId: 'session-a', id: 'answer-a' })
    expect(env.notifications[0].options).toEqual({ title: 'Task A', body: '这一轮已完成。', silent: false })
    expect(opened).not.toHaveBeenCalled()
    env.notifications[0].emit('click')
    expect(win.restore).toHaveBeenCalledOnce()
    expect(win.focus).toHaveBeenCalledOnce()
    expect(opened).toHaveBeenCalledWith({ sessionId: 'session-a' })
    expect(contents.send).toHaveBeenCalledWith(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, { sessionId: 'session-a' })
    stop()
  })

  it('reads and releases a source-mode worker through trusted database channels and joins retirement before closing', async () => {
    resetModes()
    env.useRealHostPinning = true
    env.mockConfigMode = 'empty'

    const parent = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(parent, { recursive: true })
    env.storageRoot = await fs.promises.mkdtemp(path.join(parent, 'db-readback-ipc-'))
    const sender = Object.assign(new EventEmitter(), { id: 47, mainFrame: { url: devOrigin }, isDestroyed: () => false, getURL: () => devOrigin })
    const event = { sender, senderFrame: sender.mainFrame }
    const win = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow
    try {
      await registerDbHandlers(() => win, devLocation)
      const db = getDb()
      createSession({ id: 's', title: '', updatedAt: 1, createdAt: 1, harnessSessionTranscriptOwnerSeed: 'core_v1' })
      const output = '\udc00' + 'x'.repeat(32767) + '\udfff😀'
      const result = JSON.stringify({ output })
      const name = 'exec_command'
      db.prepare("INSERT INTO messages(id,session_id,role,timestamp,history_sequence,tool_calls) VALUES('m','s','assistant',1,1,?)")
        .run(JSON.stringify([{ id: 'c', status: 'completed', name, result }]))
      const request = { sessionId: 's', messageId: 'm', historySequence: 1, toolCallId: 'c', resultVersion: hashRendererToolResult(name, result) }
      const read = (offset: number) => electronHarness.ipcHandlers.get(SESSION_TOOL_RESULT_READ_CHANNEL)!(event, { ...request, offset }, 'view')
      expect(await read(0)).toEqual({ offset: 0, nextOffset: 32768, text: output.slice(0, 32768) })
      expect(await read(32768)).toEqual({ offset: 32768, nextOffset: null, text: '\udfff😀' })
      await expect(read(32770)).rejects.toThrow('renderer_tool_result_readback_unavailable')
      const countViews = () => db.prepare('SELECT count(*) FROM temp.hbs_open_tool_results').pluck().get()
      expect(countViews()).toBe(1)
      electronHarness.ipcHandlers.get(SESSION_TOOL_RESULT_RELEASE_CHANNEL)!(event, 'view')
      expect(countViews()).toBe(0)
      const closed = shutdownDb()
      expect(closed).toBeInstanceOf(Promise)
      expect(shutdownDb()).toBe(closed)
      expect(db.open).toBe(true)
      await closed
      expect(db.open).toBe(false)
      await fs.promises.rename(db.name, db.name + '.moved')
    } finally {
      await shutdownDb()
      electronHarness.resetIpcState()
      await fs.promises.rm(env.storageRoot, { recursive: true, force: true })
    }
  })
})
