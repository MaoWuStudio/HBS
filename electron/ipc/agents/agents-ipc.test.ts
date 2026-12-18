// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_TASK_CHANNEL, type AgentTaskResponse } from '@shared/agents/agentTasks'
import { AGENT_USAGE_CLEAR_CHANNEL, AGENT_USAGE_READ_CHANNEL } from '@shared/agents/agentUsage'
import { usageGovernanceChannels } from '@shared/agents/usageGovernance'
import { STAGE_WORKFLOW_CHANNEL, type StageWorkflowResponse } from '@shared/workflows/stageWorkflows'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import type { AssetInventoryEntry, AssetInventoryResult, SkillAsset } from '@shared/assets/assetContracts'
import { projectSkillEnablement, projectSkillPresentation, skillSlotsOf, SKILL_PRESENTATION_CHANNELS } from '@shared/assets/skillCatalog'

type AnyHandler = (event: unknown, payload?: unknown) => unknown

const mocks = vi.hoisted(() => ({
  appPath: '',
  userDataPath: '',
  storageBaseDir: null as string | null,
  appOnceCleanups: [] as (() => void)[],
  stubPlanOps: false,
  getDb: vi.fn(),
  agentTask: { list: vi.fn(() => []), detail: vi.fn(), interrupt: vi.fn(), continue: vi.fn() },
  stageWorkflow: { list: vi.fn(() => []), action: vi.fn() },
  agentUsage: { read: vi.fn(), clear: vi.fn(), dispose: vi.fn() },
  planTools: {
    listPlanTool: vi.fn(() => ({ plans: [], focus: null })),
    createPlanTool: vi.fn((payload: unknown) => payload),
    importPlanMediaTool: vi.fn(),
    listPlanRevisionTool: vi.fn(),
    listPlanChangeExplainTool: vi.fn(() => ({ entries: [] })),
    managePlanTool: vi.fn(),
    movePlanStepTool: vi.fn(),
    respondPlanApprovalTool: vi.fn(),
    updatePlanStepTool: vi.fn(),
  },
  planStore: {
    applyScopedPlanPatchRecord: vi.fn(),
    describePlanStorage: vi.fn(),
    readPlanMetadataForAuthority: vi.fn(),
    resolvePlanMediaPreviewUrl: vi.fn((..._args: unknown[]) => 'hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503'),
  },
}))

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    app: {
      getPath: vi.fn((name: string) => {
        if (name !== 'userData') throw new Error(`Unexpected Electron path: ${name}`)
        return mocks.userDataPath
      }),
      getAppPath: vi.fn(() => mocks.appPath),
      once: (_event: string, cleanup: () => void) => { mocks.appOnceCleanups.push(cleanup) },
    },
  })
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('../../services/persistence/app-storage-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/persistence/app-storage-paths')>()
  return {
    ...actual,
    resolveAppStorageBaseDir: () => mocks.storageBaseDir ?? actual.resolveAppStorageBaseDir(),
  }
})

vi.mock('../../services/persistence/database/app-database', () => ({
  getSessionMetadata: vi.fn(() => null),
  getDb: () => mocks.getDb(),
}))

vi.mock('../../services/config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/config/config-store')>(),
  loadPlanProjectPath: vi.fn(() => null),
}))

vi.mock('../../services/harness/agents/agent-task-service', () => ({
  currentAgentTaskService: () => mocks.agentTask,
}))

vi.mock('../../services/harness/agents/stage-workflow-service', () => ({
  currentStageWorkflowService: () => mocks.stageWorkflow,
}))

vi.mock('../../services/extensions/background-store', () => ({
  registrations: () => [{ installationId: 'other', definition: { id: 'summary' } }],
}))

vi.mock('../../services/persistence/agent-usage-reader', () => ({
  AgentUsageReader: class {
    read = mocks.agentUsage.read
    clear = mocks.agentUsage.clear
    dispose = mocks.agentUsage.dispose
  },
}))

vi.mock('../../services/harness/plans/plan-tool-handler', () => ({
  createPlanTool: mocks.planTools.createPlanTool,
  importPlanMediaTool: mocks.planTools.importPlanMediaTool,
  listPlanChangeExplainTool: mocks.planTools.listPlanChangeExplainTool,
  listPlanTool: mocks.planTools.listPlanTool,
  listPlanRevisionTool: mocks.planTools.listPlanRevisionTool,
  managePlanTool: mocks.planTools.managePlanTool,
  movePlanStepTool: mocks.planTools.movePlanStepTool,
  respondPlanApprovalTool: mocks.planTools.respondPlanApprovalTool,
  updatePlanStepTool: mocks.planTools.updatePlanStepTool,
}))

vi.mock('../../services/workspace/plans/plan-store-operations', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/workspace/plans/plan-store-operations')>()
  return {
    ...actual,
    applyScopedPlanPatchRecord: (...args: Parameters<typeof actual.applyScopedPlanPatchRecord>) =>
      mocks.stubPlanOps ? mocks.planStore.applyScopedPlanPatchRecord(...args) : actual.applyScopedPlanPatchRecord(...args),
    describePlanStorage: (...args: Parameters<typeof actual.describePlanStorage>) =>
      mocks.stubPlanOps ? mocks.planStore.describePlanStorage(...args) : actual.describePlanStorage(...args),
    readPlanMetadataForAuthority: (...args: Parameters<typeof actual.readPlanMetadataForAuthority>) =>
      mocks.stubPlanOps ? mocks.planStore.readPlanMetadataForAuthority(...args) : actual.readPlanMetadataForAuthority(...args),
    resolvePlanMediaPreviewUrl: (...args: Parameters<typeof actual.resolvePlanMediaPreviewUrl>) =>
      mocks.stubPlanOps ? mocks.planStore.resolvePlanMediaPreviewUrl(...args) : actual.resolvePlanMediaPreviewUrl(...args),
  }
})

vi.mock('../../services/assets/host-asset-inventory', () => ({
  readHostAssetInventory: async () => {
    const inventory = await getExtensionManager().listSkillAssets()
    const state = await readSkillEnablementState()
    return {
      ...inventory,
      roots: { profileRoot: mocks.userDataPath, workspaceRoot: null },
      assets: inventory.assets.map((entry) => projectSkillEnablement(entry, state)),
    }
  },
}))

vi.mock('../extensions/extensions-handler', () => ({
  notifyExtensionInventoryChanged: vi.fn(),
}))

vi.mock('../../services/config/service-configuration', () => ({
  currentServiceConfigurationService: () => undefined,
}))

import { registerAgentTaskHandler } from './agent-task-handler'
import { registerAgentUsageHandlers, shutdownAgentUsageHandlers } from './agent-usage-handler'
import { registerPlanHandlers } from './plan-handler'
import { registerSkillPresentationHandlers } from './skill-presentation-handler'
import { registerStageWorkflowHandler } from './stage-workflow-handler'
import {
  issueMainWorkspaceToolExecutionContext,
  releaseMainWorkspaceToolExecutionContext,
} from '../../services/sandbox/execution-context/tool-execution-context'
import { captureHostReadablePathIdentity } from '../../services/sandbox/filesystem/host-authorized-file-mutation'
import {
  installPlanMutationAuthorityPort,
  runWithPlanProjectAuthority,
  type PlanMutationAuthorityPort,
} from '../../services/workspace/plans/plan-mutation-authority-port'
import {
  applyScopedPlanPatchRecord,
  createPlanRecord,
  editPlanStep,
  getPlanStorePathForDebug,
  importPlanMedia,
  listPlanChangeExplain,
  managePlanRecord,
  listPlans,
  listPlanRevisions,
  resolvePlanMediaPreviewUrl,
} from '../../services/workspace/plans/plan-store-operations'
import { appendPlanRevision, resolvePlanHistoryPath } from '../../services/workspace/plans/plan-store'
import { withPlanProjectFilesystemAuthority } from '../../services/workspace/plans/plan-project-filesystem'
import { createMainOwnedPlanMutationAuthorityPort } from '../../services/workspace/plans/plan-mutation-authority-composition'
import { getResourceIndexStore } from '../../services/workspace/resources/resource-index-store'
import { getExtensionManager } from '../../services/extensions/extension-manager-instance'
import { currentSkillManagementService } from '../../services/assets/skill-management'
import { currentPluginManagementService } from '../../services/extensions/plugin-management'
import { readSkillEnablementState, readSkillPresentationState } from '../../services/assets/skill-presentation-store'
import { registerSkillManagementService } from '../../services/host/skill-management'

function createPinnedWindow(origin = 'http://localhost:5173') {
  const frame = { url: `${origin}/#/chat` }
  const webContents = { mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false }
  const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow
  const trustedEvent = { sender: webContents, senderFrame: frame } as unknown as IpcMainInvokeEvent
  const untrustedEvent = { sender: {}, senderFrame: frame } as unknown as IpcMainInvokeEvent
  const location = { kind: 'development-origin' as const, origin }
  return { win, frame, webContents, trustedEvent, untrustedEvent, location }
}

function getHandler(channel: string): AnyHandler {
  const registered = electronHarness.ipcHandlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler: ${channel}`)
  return registered
}

describe('agent task and stage workflow IPC', () => {
  let pinned: ReturnType<typeof createPinnedWindow>

  beforeEach(() => {
    vi.clearAllMocks()
    electronHarness.resetIpcState()
    pinned = createPinnedWindow()
    registerAgentTaskHandler(() => pinned.win, pinned.location, async () => {})
    registerStageWorkflowHandler(() => pinned.win, pinned.location, async () => {})
  })

  it('rejects untrusted senders before exposing task or workflow data', async () => {
    await expect(
      getHandler(AGENT_TASK_CHANNEL)(pinned.untrustedEvent, { type: 'list', sessionId: 'private' }) as Promise<AgentTaskResponse>,
    ).rejects.toThrow('sender_untrusted')
    expect(mocks.agentTask.list).not.toHaveBeenCalled()

    await expect(
      getHandler(STAGE_WORKFLOW_CHANNEL)(pinned.untrustedEvent, { type: 'list', sessionId: 'private' }) as Promise<StageWorkflowResponse>,
    ).rejects.toThrow('sender_untrusted')
    expect(mocks.stageWorkflow.list).not.toHaveBeenCalled()
  })

  it('routes only validated scoped task and stage-workflow controls to their owners', async () => {
    const callTask = getHandler(AGENT_TASK_CHANNEL)
    await callTask(pinned.trustedEvent, { type: 'interrupt', sessionId: 'root', taskId: 'task', executionId: 'old-run' })
    expect(mocks.agentTask.interrupt).toHaveBeenCalledExactlyOnceWith('root', 'task', 'old-run')
    await callTask(pinned.trustedEvent, { type: 'continue', sessionId: 'root', taskId: 'task', requestId: 'resume' })
    expect(mocks.agentTask.continue).toHaveBeenCalledExactlyOnceWith('root', 'task', 'resume')
    expect(await callTask(pinned.trustedEvent, { type: 'continue', sessionId: 'root', taskId: 'task', requestId: 'resume', permission: 'full' })).toMatchObject({ ok: false })
    expect(mocks.agentTask.continue).toHaveBeenCalledTimes(1)

    const callWorkflow = getHandler(STAGE_WORKFLOW_CHANNEL)
    const request = { type: 'resume', sessionId: 'root', workflowId: 'workflow', requestId: 'resume' }
    await callWorkflow(pinned.trustedEvent, request)
    expect(mocks.stageWorkflow.action).toHaveBeenCalledExactlyOnceWith(request)
    expect(await callWorkflow(pinned.trustedEvent, { ...request, permission: 'full' })).toMatchObject({ ok: false })
    expect(mocks.stageWorkflow.action).toHaveBeenCalledTimes(1)
  })
})

describe('agent usage IPC', () => {
  const database = { name: 'host-owned.db', open: true }
  let pinned: ReturnType<typeof createPinnedWindow>

  beforeEach(() => {
    electronHarness.resetIpcState()
    mocks.agentUsage.read.mockReset()
    mocks.agentUsage.clear.mockReset()
    mocks.agentUsage.dispose.mockReset()
    mocks.getDb.mockReset().mockReturnValue(database)
    pinned = createPinnedWindow()
    registerAgentUsageHandlers(() => pinned.win, pinned.location)
  })

  it('rejects a plugin task that is only registered by a different installation', async () => {
    const scope = { mode: 'background', executor: 'plugin', operation: 'plugin_task', installationId: 'one', taskId: 'summary' }
    const policy = { scope, indicator: 'requests', threshold: 1, action: 'limit', minutes: 10, enabled: true, cooldownMinutes: 0, delivery: 'record' }
    await expect(getHandler(usageGovernanceChannels.manage)(pinned.trustedEvent, { action: 'save', policy })).rejects.toThrow('agent_usage_task_unavailable')
  })

  it('checks exact ranges and rejects broad or forged control requests before reading storage', () => {
    const manage = getHandler(usageGovernanceChannels.manage)
    const policy = { indicator: 'requests', threshold: 1, action: 'limit', minutes: 10, enabled: true, cooldownMinutes: 0, delivery: 'record' }
    for (const scope of [{}, { executor: 'chat' }, { operation: 'dream', mode: 'background', executor: 'secretary', provider: 'one' }]) {
      expect(() => manage(pinned.trustedEvent, { action: 'save', policy: { ...policy, scope } })).toThrow('agent_usage_policy_invalid')
    }
    const read = getHandler(AGENT_USAGE_READ_CHANNEL)
    expect(() => read(pinned.trustedEvent, { since: 10, until: 5 })).toThrow()
    expect(() => manage(pinned.untrustedEvent, { action: 'read' })).toThrow('sender_untrusted')
    expect(mocks.getDb).not.toHaveBeenCalled()
    read(pinned.trustedEvent, { since: 10, until: 11 })
    expect(mocks.agentUsage.read).toHaveBeenCalledWith(database, { since: 10, until: 11 })
  })

  it('returns the asynchronous reader result using only the Host database', async () => {
    const snapshot = { totalTokens: 100 }
    mocks.agentUsage.read.mockResolvedValue(snapshot)
    const handler = getHandler(AGENT_USAGE_READ_CHANNEL)
    await expect(handler(pinned.trustedEvent, { workspacePath: 'F:/one', databasePath: 'untrusted.db' })).resolves.toBe(snapshot)
    expect(mocks.agentUsage.read).toHaveBeenCalledExactlyOnceWith(database, { workspacePath: 'F:/one' })
    await handler(pinned.trustedEvent)
    expect(mocks.agentUsage.read).toHaveBeenLastCalledWith(database, {})
  })

  it('checks trust and input before opening storage or starting statistics', () => {
    const handler = getHandler(AGENT_USAGE_READ_CHANNEL)
    for (const input of [true, [], 1, { workspacePath: 42 }, { workspace: 'x' }, { workspace: 'unbound', workspacePath: 'F:/a' },
      { executor: {} }, { date: '2026-02-29' }, { rootRunId: null }, { provider: [] }]) {
      expect(() => handler(pinned.trustedEvent, input)).toThrow()
    }
    expect(mocks.getDb).not.toHaveBeenCalled()
    expect(mocks.agentUsage.read).not.toHaveBeenCalled()
    expect(() => handler(pinned.untrustedEvent)).toThrow('sender_untrusted')
    expect(mocks.getDb).not.toHaveBeenCalled()
    expect(mocks.agentUsage.read).not.toHaveBeenCalled()
  })

  it('forwards independent dimensions and only clears the trusted local profile', () => {
    const filters = { workspace: 'unbound', origin: 'secretary', mode: 'background', executor: 'plugin', packageId: 'app', date: '2024-02-29', provider: '' }
    getHandler(AGENT_USAGE_READ_CHANNEL)(pinned.trustedEvent, filters)
    expect(mocks.agentUsage.read).toHaveBeenCalledWith(database, filters)
    const clear = getHandler(AGENT_USAGE_CLEAR_CHANNEL)
    expect(() => clear(pinned.trustedEvent, filters)).toThrow()
    expect(() => clear(pinned.untrustedEvent)).toThrow('sender_untrusted')
    expect(mocks.agentUsage.clear).not.toHaveBeenCalled()
    clear(pinned.trustedEvent)
    expect(mocks.agentUsage.clear).toHaveBeenCalledExactlyOnceWith(database)
  })

  it('propagates a worker failure and awaits its shutdown', async () => {
    mocks.agentUsage.read.mockRejectedValue(new Error('worker failed'))
    await expect(getHandler(AGENT_USAGE_READ_CHANNEL)(pinned.trustedEvent)).rejects.toThrow('worker failed')
    mocks.agentUsage.dispose.mockResolvedValue(undefined)
    await shutdownAgentUsageHandlers()
    expect(mocks.agentUsage.dispose).toHaveBeenCalledOnce()
  })
})

describe('Plan IPC app-owned feature boundary', () => {
  const roots: string[] = []
  let pinned: ReturnType<typeof createPinnedWindow>
  let disposePort: (() => void) | null = null
  let workspace: { id: string; name: string; path: string; branch: string }
  let lastIssuedContext: ReturnType<ReturnType<typeof createMainOwnedPlanMutationAuthorityPort>['resolveHostWorkspaceWriteContext']>
  let baseAuthorityPort: ReturnType<typeof createMainOwnedPlanMutationAuthorityPort>

  beforeEach(() => {
    vi.clearAllMocks()
    electronHarness.resetIpcState()
    mocks.stubPlanOps = true
    pinned = createPinnedWindow('http://127.0.0.1:5173')
    registerPlanHandlers(() => pinned.win, pinned.location)

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-plan-handler-'))
    roots.push(root)
    workspace = { id: 'workspace-1', name: 'Workspace', path: fs.realpathSync.native(root), branch: 'main' }
    baseAuthorityPort = createMainOwnedPlanMutationAuthorityPort({ loadWorkspaces: () => [workspace] })
    disposePort = installPlanMutationAuthorityPort(Object.freeze({
      ...baseAuthorityPort,
      resolveHostWorkspaceWriteContext: (
        input: Parameters<typeof baseAuthorityPort.resolveHostWorkspaceWriteContext>[0],
      ) => {
        lastIssuedContext = baseAuthorityPort.resolveHostWorkspaceWriteContext(input)
        return lastIssuedContext
      },
    }))
  })

  afterEach(() => {
    mocks.stubPlanOps = false
    disposePort?.()
    disposePort = null
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  it('registers and forwards every Plan channel behind the Host-pinned frame and rejects untrusted senders', () => {
    const expected = [
      'plan:list', 'plan:create', 'plan:import-media', 'plan:import-selected-media', 'plan:resolve-media-preview', 'plan:revisions',
      'plan:change-explain', 'plan:storage-debug',
      'plan:manage', 'plan:apply-patch', 'plan:step-edit', 'plan:step-move',
      'plan:approval-response',
    ]
    expect(expected.every((channel) => electronHarness.ipcHandlers.has(channel))).toBe(true)

    expect(() => getHandler('plan:list')(pinned.untrustedEvent, {})).toThrow('sender_untrusted')
    expect(mocks.planTools.listPlanTool).not.toHaveBeenCalled()

    getHandler('plan:list')(pinned.trustedEvent, {})
    expect(mocks.planTools.listPlanTool).toHaveBeenCalledOnce()
  })

  it('rebuilds create authority from the registered canonical workspace', () => {
    const payload = { title: 'Plan', steps: [], scope: 'global' as const, projectPath: workspace.path }
    const result = getHandler('plan:create')(pinned.trustedEvent, payload) as typeof payload
    expect(result.projectPath).toBe(workspace.path)
    expect(mocks.planTools.createPlanTool).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Plan',
      projectPath: workspace.path,
    }))
    expect(lastIssuedContext).not.toBeNull()
    expect(() => baseAuthorityPort.resolvePathWithinToolExecutionContext(
      lastIssuedContext!,
      '.',
      'read',
    )).toThrow('workspace_authority_not_main_issued')
  })

  it('creates and mutates an app-owned global Plan without a workspace', () => {
    const created = getHandler('plan:create')(pinned.trustedEvent, {
      title: 'Global Plan',
      steps: [],
      scope: 'global',
    }) as { projectPath?: string }
    expect(created.projectPath).toBeUndefined()
    expect(mocks.planTools.createPlanTool).toHaveBeenCalledWith(expect.not.objectContaining({
      projectPath: expect.anything(),
    }))

    mocks.planStore.readPlanMetadataForAuthority.mockReturnValue({ id: 'global-plan', scope: 'global' })
    getHandler('plan:manage')(pinned.trustedEvent, { planId: 'global-plan', action: 'archive' })
    expect(mocks.planTools.managePlanTool).toHaveBeenCalledWith({ planId: 'global-plan', action: 'archive' })
  })

  it('imports bytes and rejects source paths on the bytes endpoint', () => {
    mocks.planStore.readPlanMetadataForAuthority.mockReturnValue({ id: 'global-plan', scope: 'global' })
    const data = new Uint8Array([1, 2, 3])
    getHandler('plan:import-media')(pinned.trustedEvent, {
      planId: 'global-plan',
      fileName: 'image.png',
      mimeType: 'image/png',
      data,
    })
    expect(mocks.planTools.importPlanMediaTool).toHaveBeenCalledWith({
      planId: 'global-plan',
      fileName: 'image.png',
      mimeType: 'image/png',
      data,
    })

    mocks.planTools.importPlanMediaTool.mockClear()
    expect(() => getHandler('plan:import-media')(pinned.trustedEvent, {
      planId: 'global-plan',
      fileName: 'secret.txt',
      sourcePath: 'C:\\Users\\example\\secret.txt',
    })).toThrow('plan_request_invalid')
    expect(mocks.planTools.importPlanMediaTool).not.toHaveBeenCalled()
  })

  it('pins a regular selected file and revokes the source lease after the import', async () => {
    mocks.planStore.readPlanMetadataForAuthority.mockReturnValue({ id: 'global-plan', scope: 'global' })
    const sourcePath = path.join(workspace.path, 'video.mp4')
    fs.writeFileSync(sourcePath, 'sample')
    let finishImport!: () => void
    mocks.planTools.importPlanMediaTool.mockReturnValueOnce(new Promise<void>((resolve) => { finishImport = resolve }))
    const imported = getHandler('plan:import-selected-media')(pinned.trustedEvent, { planId: 'global-plan', sourcePath, mimeType: 'video/mp4' })
    expect(mocks.planTools.importPlanMediaTool).toHaveBeenCalledWith({ planId: 'global-plan', fileName: 'video.mp4', mimeType: 'video/mp4' }, expect.objectContaining({
      target: expect.objectContaining({ absolutePath: sourcePath }),
      identity: expect.objectContaining({ kind: 'file', byteLength: '6' }),
    }))
    const selected = (mocks.planTools.importPlanMediaTool.mock.calls as unknown[][])[0]?.[1] as { context: NonNullable<typeof lastIssuedContext> }
    expect(baseAuthorityPort.resolvePathWithinToolExecutionContext(selected.context, sourcePath, 'read').absolutePath).toBe(sourcePath)
    finishImport()
    await imported
    expect(() => baseAuthorityPort.resolvePathWithinToolExecutionContext(selected.context, sourcePath, 'read')).toThrow('workspace_authority_not_main_issued')
    await expect(getHandler('plan:import-selected-media')(pinned.trustedEvent, { planId: 'global-plan', sourcePath: workspace.path, mimeType: '' })).rejects.toThrow('plan_media_regular_file_required')
  })

  it('rejects forged and no-longer-registered project paths before create/list and revalidates before mutations', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-plan-outside-'))
    roots.push(outside)
    expect(() => getHandler('plan:create')(pinned.trustedEvent, {
      title: 'Forged', steps: [], projectPath: outside,
    })).toThrow('plan_project_workspace_binding_unavailable')
    expect(() => getHandler('plan:list')(pinned.trustedEvent, {
      projectPath: outside,
    })).toThrow('plan_project_workspace_binding_unavailable')
    expect(mocks.planTools.createPlanTool).not.toHaveBeenCalled()
    expect(mocks.planTools.listPlanTool).not.toHaveBeenCalled()

    mocks.planStore.readPlanMetadataForAuthority.mockReturnValue({ id: 'plan-1', projectPath: workspace.path })
    getHandler('plan:manage')(pinned.trustedEvent, { planId: 'plan-1', action: 'archive' })
    expect(mocks.planTools.managePlanTool).toHaveBeenCalledOnce()

    mocks.planTools.managePlanTool.mockClear()
    workspace = { ...workspace, path: fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-plan-other-')) }
    roots.push(workspace.path)
    expect(() => getHandler('plan:manage')(pinned.trustedEvent, {
      planId: 'plan-1', action: 'archive',
    })).toThrow('plan_project_workspace_binding_unavailable')
    expect(mocks.planTools.managePlanTool).not.toHaveBeenCalled()
  })
})

describe('Plan project filesystem authority', () => {
  const roots: string[] = []
  let disposePort: (() => void) | null = null
  let resourceDatabase: import('better-sqlite3').Database | undefined
  let workspace: { id: string; name: string; path: string; branch: string }
  let secondaryWorkspace: { id: string; name: string; path: string; branch: string }
  let port: PlanMutationAuthorityPort

  function createRoot(label: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `hbs-plan-authority-${label}-`))
    roots.push(root)
    return fs.realpathSync.native(root)
  }

  function createWriteContext() {
    const context = port.resolveHostWorkspaceWriteContext({ folderPath: workspace.path })
    if (!context) throw new Error('Expected a Main-owned workspace context')
    return context
  }

  function resolvedPath(absolutePath: string) {
    const relative = path.relative(workspace.path, absolutePath).replace(/\\/gu, '/') || '.'
    return {
      relativePath: relative,
      absolutePath,
      insideWorkspace: true,
      scopeRoot: workspace.path,
      scopeRelativePath: relative,
      displayPath: relative,
    }
  }

  function snapshotDirectory(rootPath: string): string[] {
    const output: string[] = []
    const visit = (directoryPath: string) => {
      for (const entry of fs.readdirSync(directoryPath, { withFileTypes: true })) {
        const absolutePath = path.join(directoryPath, entry.name)
        const relativePath = path.relative(rootPath, absolutePath).replace(/\\/gu, '/')
        if (entry.isDirectory()) {
          output.push(`directory:${relativePath}`)
          visit(absolutePath)
        } else if (entry.isFile()) {
          output.push(`file:${relativePath}:${fs.readFileSync(absolutePath).toString('base64')}`)
        } else {
          output.push(`other:${relativePath}`)
        }
      }
    }
    visit(rootPath)
    return output.sort((left, right) => left.localeCompare(right))
  }

  beforeEach(() => {
    mocks.stubPlanOps = false
    mocks.storageBaseDir = null
    mocks.getDb.mockReset().mockImplementation(() => {
      if (!resourceDatabase) throw new Error('resource test database unavailable')
      return resourceDatabase
    })
    const runRoot = createRoot('run')
    mocks.appPath = path.join(runRoot, 'app')
    mocks.userDataPath = path.join(runRoot, 'user-data')
    fs.mkdirSync(mocks.appPath, { recursive: true })
    fs.mkdirSync(mocks.userDataPath, { recursive: true })
    workspace = { id: 'workspace-1', name: 'Plan authority workspace', path: createRoot('workspace'), branch: 'main' }
    secondaryWorkspace = { id: 'workspace-2', name: 'Secondary Plan authority workspace', path: createRoot('secondary-workspace'), branch: 'main' }
    port = createMainOwnedPlanMutationAuthorityPort({ loadWorkspaces: () => [workspace, secondaryWorkspace] })
    disposePort = installPlanMutationAuthorityPort(port)
  })

  afterEach(() => {
    resourceDatabase?.close()
    resourceDatabase = undefined
    disposePort?.()
    disposePort = null
    vi.restoreAllMocks()
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  it('saves Plan text and repairs the last committed resource projection after an index failure and reopening', () => {
    const filename = path.join(mocks.userDataPath, 'resource-test.db')
    resourceDatabase = new Database(filename)
    fs.writeFileSync(path.join(workspace.path, 'first.png'), 'first resource')
    fs.writeFileSync(path.join(workspace.path, 'next.png'), 'next resource')
    const created = createPlanRecord({ title: 'Original', steps: [], scope: 'global', projectPath: workspace.path })
    const planId = created.planId
    const writeDocument = (title: string, source: string) => managePlanRecord({
      planId,
      action: 'update',
      payload: {
        title,
        document: { format: 'blocknote', blocks: [{ id: 'picture', type: 'image', props: { url: source } }], markdown: title, updatedAt: new Date().toISOString() },
      },
    })
    const usages = () => getResourceIndexStore().listResourceUsages({ ownerType: 'plan-block', ownerId: planId }).map((row) => row.metadata?.relativePath)
    expect(writeDocument('First save', 'first.png').update?.resourceIndexIssue).toBeUndefined()
    expect(usages()).toEqual(['first.png'])

    resourceDatabase.exec("CREATE TRIGGER fixture_projection_failure BEFORE INSERT ON resource_usages BEGIN SELECT RAISE(ABORT, 'index write failed'); END;")
    const saved = writeDocument('Text committed', 'next.png')
    expect(saved.update).toMatchObject({ metadata: { title: 'Text committed' }, document: { markdown: 'Text committed' }, resourceIndexIssue: 'index write failed' })
    expect(usages()).toEqual(['first.png'])
    resourceDatabase.exec('DROP TRIGGER fixture_projection_failure')
    resourceDatabase.close()
    resourceDatabase = new Database(filename)

    const reopened = listPlans({ planId, projectPath: workspace.path }).focus
    expect(reopened).toMatchObject({ metadata: { title: 'Text committed' }, document: { markdown: 'Text committed' } })
    expect(reopened?.resourceIndexIssue).toBeUndefined()
    expect(usages()).toEqual(['next.png'])
    expect(listPlans({ planId, projectPath: workspace.path }).focus?.resourceIndexIssue).toBeUndefined()
    expect(usages()).toEqual(['next.png'])
  })

  it('imports a local file above the former cap and repairs its resource index when the Plan uses it', async () => {
    const filename = path.join(mocks.userDataPath, 'resource-test.db')
    resourceDatabase = new Database(filename)
    const created = createPlanRecord({ title: 'Large video', steps: [], scope: 'global', projectPath: workspace.path })
    const source = path.join(secondaryWorkspace.path, 'video.mp4')
    const size = 64 * 1024 * 1024 + 16
    fs.writeFileSync(source, 'video')
    fs.truncateSync(source, size)
    const context = issueMainWorkspaceToolExecutionContext({
      workspaceId: 'selected-video', rootPath: secondaryWorkspace.path, accessMode: 'read-only', revalidateRegistration: () => true,
    })
    let imported: Awaited<ReturnType<typeof importPlanMedia>>
    try {
      const target = port.resolvePathWithinToolExecutionContext(context, source, 'read')
      const identity = captureHostReadablePathIdentity({ context, target, allowedKinds: ['file'] })
      getResourceIndexStore().listResourceUsages({ ownerType: 'plan', ownerId: created.planId })
      resourceDatabase.exec("CREATE TRIGGER fixture_import_failure BEFORE INSERT ON resource_records BEGIN SELECT RAISE(ABORT, 'import index failed'); END;")
      imported = await importPlanMedia({ planId: created.planId, fileName: 'video.mp4', mimeType: 'video/mp4' }, { context, target, identity })
      expect(imported).toMatchObject({ byteLength: size, resourceIndexIssue: 'import index failed' })
      expect(fs.statSync(imported.absolutePath).size).toBe(size)
      expect(getResourceIndexStore().getSourceResource(imported.resourceId!)).toBeNull()
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
    resourceDatabase.exec('DROP TRIGGER fixture_import_failure')
    const saved = managePlanRecord({
      planId: created.planId,
      action: 'update',
      payload: {
        document: { format: 'blocknote', blocks: [{ id: 'video', type: 'video', props: { url: imported.relativePath } }], markdown: '', updatedAt: new Date().toISOString() },
      },
    })
    expect(saved.update?.resourceIndexIssue).toBeUndefined()
    expect(getResourceIndexStore().getSourceResource(imported.resourceId!)).toMatchObject({ byteLength: size })
  })

  it('does not publish an import when the selected source changes during the asynchronous copy', async () => {
    const created = createPlanRecord({ title: 'Changed source', steps: [], scope: 'global', projectPath: workspace.path })
    const source = path.join(secondaryWorkspace.path, 'changed.mp4')
    fs.writeFileSync(source, Buffer.alloc(1024 * 1024, 1))
    const context = issueMainWorkspaceToolExecutionContext({
      workspaceId: 'selected-video', rootPath: secondaryWorkspace.path, accessMode: 'read-only', revalidateRegistration: () => true,
    })
    try {
      const target = port.resolvePathWithinToolExecutionContext(context, source, 'read')
      const identity = captureHostReadablePathIdentity({ context, target, allowedKinds: ['file'] })
      const pending = importPlanMedia({ planId: created.planId, fileName: 'changed.mp4', mimeType: 'video/mp4' }, { context, target, identity })
      fs.appendFileSync(source, 'changed')
      await expect(pending).rejects.toThrow(/changed|identity|matches/iu)
      const assetDirectory = path.join(workspace.path, '.hongbaoshu', 'assets', 'plan', created.planId)
      expect(fs.readdirSync(assetDirectory)).toEqual([])
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
  })

  it('keeps every appended revision, reads retained legacy history, and reports history-only write failures separately', () => {
    const created = createPlanRecord({ title: 'History', steps: [], scope: 'global', projectPath: workspace.path })
    const legacyPath = resolvePlanHistoryPath(created.planId, workspace.path)
    const legacy = [{ id: 'legacy', planId: created.planId, action: 'create', actor: 'agent', recordedAt: '2020-01-01', summary: 'Legacy', snapshot: created.update }]
    fs.writeFileSync(legacyPath, JSON.stringify(legacy))
    for (let index = 0; index < 103; index += 1) {
      appendPlanRevision(created.planId, workspace.path, { action: 'update', actor: 'user', summary: `Revision ${index}`, snapshot: created.update })
    }
    expect(listPlanRevisions(created.planId, 2).map((revision) => revision.summary)).toEqual(['Revision 102', 'Revision 101'])
    const history = listPlanRevisions(created.planId, 200)
    expect(history).toHaveLength(105)
    expect(history.slice(0, 103).map((item) => item.summary)).toEqual(
      Array.from({ length: 103 }, (_, index) => 'Revision ' + (102 - index)),
    )
    expect(history.at(-1)).toMatchObject({ id: 'legacy' })
    expect(listPlanChangeExplain(created.planId, { actor: 'agent', limit: 1 })).toMatchObject({ entries: [{ revisionId: 'legacy' }], summary: { total: 105 } })
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(JSON.stringify(legacy))

    const separate = createPlanRecord({ title: 'Original', steps: [], scope: 'global', projectPath: workspace.path })
    disposePort?.()
    disposePort = installPlanMutationAuthorityPort({
      ...port,
      writeHostAuthorizedFile: (input) => {
        if (input.target.absolutePath.includes('.json.revisions')) throw new Error('History disk is unavailable')
        return port.writeHostAuthorizedFile(input)
      },
    })
    const saved = managePlanRecord({ planId: separate.planId, action: 'update', payload: { title: 'Still saved' } })
    expect(saved.update).toMatchObject({ metadata: { title: 'Still saved' }, revisionHistoryIssue: 'History disk is unavailable' })
    expect(listPlans({ planId: separate.planId, projectPath: workspace.path }).focus?.metadata?.title).toBe('Still saved')
    expect(listPlanRevisions(separate.planId, 10)).toHaveLength(1)
  }, 20_000)

  it('rejects external junctions on directory targets, parent rebounds, and media previews', () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'

    // 1. Directory target that is an external junction
    const outsideTarget = createRoot('outside-target')
    const linkedTarget = path.join(workspace.path, '.hongbaoshu')
    fs.symlinkSync(outsideTarget, linkedTarget, linkType)
    const contextA = createWriteContext()
    try {
      expect(() => port.ensureHostAuthorizedDirectoryTree({ context: contextA, target: resolvedPath(linkedTarget) }))
        .toThrow(/reparse|symbolic link|junction/iu)
    } finally {
      releaseMainWorkspaceToolExecutionContext(contextA)
      fs.rmSync(linkedTarget, { recursive: true, force: true })
    }

    // 2. Parent rebound after target resolution
    const parent = path.join(workspace.path, '.hongbaoshu', 'plans', 'documents')
    fs.mkdirSync(parent, { recursive: true })
    const targetPath = path.join(parent, 'plan.json')
    const contextB = createWriteContext()
    const target = port.resolvePathWithinToolExecutionContext(contextB, targetPath, 'write')
    const outsideParent = createRoot('outside-parent')
    fs.renameSync(parent, `${parent}.previous`)
    fs.symlinkSync(outsideParent, parent, linkType)
    try {
      expect(() => port.writeHostAuthorizedFile({ context: contextB, target, expectedIdentity: null, content: '{"safe":true}' }))
        .toThrow(/reparse|changed|outside|junction/iu)
      expect(fs.existsSync(path.join(outsideParent, 'plan.json'))).toBe(false)
    } finally {
      releaseMainWorkspaceToolExecutionContext(contextB)
      fs.rmSync(parent, { recursive: true, force: true })
    }

    // 3. Media preview through an external directory alias
    const outsidePreview = createRoot('outside-preview')
    fs.writeFileSync(path.join(outsidePreview, 'secret.png'), Buffer.from('outside-preview'))
    const assetRoot = path.join(workspace.path, '.hongbaoshu', 'assets', 'plan', 'plan-1')
    fs.mkdirSync(assetRoot, { recursive: true })
    const alias = path.join(assetRoot, 'external')
    fs.symlinkSync(outsidePreview, alias, linkType)
    const contextC = createWriteContext()
    try {
      expect(() => port.issueHostAuthorizedMediaPreviewUrl({ context: contextC, target: resolvedPath(path.join(alias, 'secret.png')) }))
        .toThrow(/reparse|outside|junction/iu)
    } finally {
      releaseMainWorkspaceToolExecutionContext(contextC)
    }
  })

  it('fails a project JSON mutation when the authorized file is replaced before commit', () => {
    const created = createPlanRecord({ title: 'Identity-bound Plan', steps: [], scope: 'global', projectPath: workspace.path })
    const documentPath = path.join(workspace.path, '.hongbaoshu', 'plans', 'documents', `${created.planId}.json`)
    expect(fs.existsSync(documentPath)).toBe(true)

    disposePort?.()
    disposePort = null
    let armed = true
    const attackPort: PlanMutationAuthorityPort = Object.freeze({
      ...port,
      captureHostAuthorizedPathIdentity: (input: Parameters<typeof port.captureHostAuthorizedPathIdentity>[0]) => {
        const identity = port.captureHostAuthorizedPathIdentity(input)
        if (armed && path.resolve(input.target.absolutePath) === path.resolve(documentPath)) {
          armed = false
          fs.renameSync(documentPath, `${documentPath}.authorized`)
          fs.writeFileSync(documentPath, '{"replacement":true}', 'utf8')
        }
        return identity
      },
    })
    disposePort = installPlanMutationAuthorityPort(attackPort)

    expect(() => managePlanRecord({ planId: created.planId, action: 'archive' }))
      .toThrow(/changed before commit|no longer matches/iu)
    expect(fs.readFileSync(documentPath, 'utf8')).toBe('{"replacement":true}')
    expect(armed).toBe(false)
  })

  it('rejects a second registered workspace while scoped and blocks project JSON workspace retargeting', () => {
    const scopeContext = createWriteContext()
    try {
      runWithPlanProjectAuthority({ context: scopeContext, projectPath: workspace.path }, () => {
        expect(() => withPlanProjectFilesystemAuthority({ projectPath: secondaryWorkspace.path }, 'read', () => undefined))
          .toThrow('plan_project_authority_scope_mismatch')
      })
    } finally {
      releaseMainWorkspaceToolExecutionContext(scopeContext)
    }

    const created = createPlanRecord({ title: 'Bound Plan', steps: [{ title: 'Bound step', index: 0 }], scope: 'global', projectPath: workspace.path })
    const documentPath = path.join(workspace.path, '.hongbaoshu', 'plans', 'documents', `${created.planId}.json`)
    const tamperedRecord = JSON.parse(fs.readFileSync(documentPath, 'utf8')) as { metadata: { projectPath?: string } }
    tamperedRecord.metadata.projectPath = secondaryWorkspace.path
    fs.writeFileSync(documentPath, JSON.stringify(tamperedRecord, null, 2), 'utf8')

    const secondaryPreviewPath = path.join(secondaryWorkspace.path, '.hongbaoshu', 'assets', 'plan', created.planId, 'secret.png')
    fs.mkdirSync(path.dirname(secondaryPreviewPath), { recursive: true })
    fs.writeFileSync(secondaryPreviewPath, Buffer.from('secondary-secret'))
    const indexPath = getPlanStorePathForDebug()
    const indexBefore = fs.readFileSync(indexPath)
    const primaryBefore = snapshotDirectory(workspace.path)
    const secondaryBefore = snapshotDirectory(secondaryWorkspace.path)

    const attempts: Array<() => unknown> = [
      () => managePlanRecord({ planId: created.planId, action: 'archive' }),
      () => applyScopedPlanPatchRecord({ planId: created.planId, snapshot: {} as never, operations: [] }),
      () => editPlanStep({ planId: created.planId, stepId: 'step-1', field: 'title', value: 'Retargeted title' }),
      () => importPlanMedia({ planId: created.planId, fileName: 'retargeted.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) }),
      () => resolvePlanMediaPreviewUrl(created.planId, `.hongbaoshu/assets/plan/${created.planId}/secret.png`),
    ]

    for (const attempt of attempts) {
      const context = createWriteContext()
      try {
        expect(() => runWithPlanProjectAuthority({ context, projectPath: workspace.path }, attempt))
          .toThrow('plan_project_record_binding_mismatch')
      } finally {
        releaseMainWorkspaceToolExecutionContext(context)
      }
      expect(fs.readFileSync(indexPath)).toEqual(indexBefore)
      expect(snapshotDirectory(workspace.path)).toEqual(primaryBefore)
      expect(snapshotDirectory(secondaryWorkspace.path)).toEqual(secondaryBefore)
    }
  })
})

describe('skill management and presentation IPC', () => {
  const artifactsRoot = path.resolve('.tmp/test-artifacts')
  let skillMgmtRoot = ''
  let skillPresRoot = ''

  describe('skill management main registration', () => {
    const parent = path.join(artifactsRoot, 'skill-management-main')
    const context = { sessionId: 'acceptance', invocationId: 'install', assertCurrent: () => {}, approve: async () => ({ approved: true as const }) }

    beforeEach(async () => {
      mocks.storageBaseDir = null
      await fsp.mkdir(parent, { recursive: true })
      skillMgmtRoot = await fsp.mkdtemp(path.join(parent, 'run-'))
      mocks.appPath = path.join(skillMgmtRoot, 'app')
      mocks.userDataPath = path.join(skillMgmtRoot, 'profile')
      await fsp.mkdir(mocks.appPath)
      await fsp.mkdir(mocks.userDataPath)
      registerSkillManagementService(() => null, { kind: 'development-origin', origin: 'http://localhost:5173' })
    })

    afterEach(async () => {
      mocks.appOnceCleanups.splice(0).forEach((cleanup) => cleanup())
      if (path.dirname(skillMgmtRoot) !== parent) throw new Error('Unexpected test directory')
      await fsp.rm(skillMgmtRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })

    it('installs and reads a local skill and a complete plugin through the actual Main preparation directories', async () => {
      const skillSource = path.join(skillMgmtRoot, 'skill-source')
      await fsp.mkdir(path.join(skillSource, 'references'), { recursive: true })
      await fsp.writeFile(path.join(skillSource, 'SKILL.md'), '---\nname: acceptance-skill\ndescription: Read the acceptance reference\n---\nRead references/check.md.\n')
      await fsp.writeFile(path.join(skillSource, 'references/check.md'), 'preserved reference')
      const skillResult = await currentSkillManagementService()!.execute({ action: 'install', source: { kind: 'local', path: skillSource } }, context)
      expect(skillResult, skillResult.message).toMatchObject({ status: 'completed', saved: true, verification: { installed: true, enabled: true, discoverable: true, readable: true, integrity: 'verified' } })
      const resource = await getExtensionManager().readSkillResource(skillResult.installation!.installationId, 'acceptance-skill', 'references/check.md')
      expect(resource.content).toBe('preserved reference')

      const pluginSource = path.join(skillMgmtRoot, 'plugin-source')
      await fsp.mkdir(pluginSource)
      await fsp.writeFile(path.join(pluginSource, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'acceptance.plugin', version: '1.0.0' }))
      const pluginResult = await currentPluginManagementService()!.execute({ action: 'install', source: { kind: 'local', path: pluginSource } }, context)
      expect(pluginResult, pluginResult.message).toMatchObject({ status: 'completed', saved: true, verification: { installed: true, enabled: true, integrity: 'verified' } })
    })
  })

  describe('skill presentation IPC', () => {
    const skill: AssetInventoryEntry<SkillAsset> = {
      scope: 'workspace', kind: 'skill', manifestPath: '/registered/.hongbaoshu/skills/review/skill.json',
      asset: { id: 'local-review', kind: 'skill', schemaVersion: 1, version: '1.0.0', name: 'Review', source: 'local', scope: 'workspace', enabled: true, entry: 'SKILL.md', slots: ['docs.selection'], tags: ['编码'] },
    }
    let update: (input: unknown) => Promise<AssetInventoryResult>
    const changed = vi.fn()
    const inventory = vi.fn()

    beforeEach(async () => {
      await fsp.mkdir(artifactsRoot, { recursive: true })
      skillPresRoot = path.join(artifactsRoot, `skill-presentation-ipc-${randomUUID()}`)
      mocks.storageBaseDir = skillPresRoot
      await fsp.mkdir(skillPresRoot, { recursive: true })
      changed.mockReset()
      inventory.mockReset().mockImplementation(async () => {
        const state = await readSkillPresentationState(skill.asset.tags)
        return {
          roots: { profileRoot: '/profile', workspaceRoot: '/registered/.hongbaoshu' },
          assets: [projectSkillEnablement(projectSkillPresentation(skill, state), await readSkillEnablementState())],
          errors: [],
          skillPresentation: { state, slots: skillSlotsOf([]) },
        }
      })
      registerSkillPresentationHandlers({
        handle: (channel, listener) => { expect(channel).toBe(SKILL_PRESENTATION_CHANNELS.update); update = listener },
        readInventory: inventory,
        changed,
      })
    })

    afterEach(async () => {
      mocks.storageBaseDir = null
      vi.restoreAllMocks()
      if (path.dirname(skillPresRoot) === artifactsRoot) {
        await fsp.rm(skillPresRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      }
    })

    it('validates presentation choices against the same scoped Host inventory and returns its fresh projection', async () => {
      const result = await update({ workspacePath: '/registered', sessionId: 'side-session', mutation: { action: 'set-skill', skillId: skill.asset.id, slots: ['chat.composer'] } })
      expect(inventory).toHaveBeenCalledTimes(2)
      expect(inventory).toHaveBeenCalledWith({ kinds: ['skill'], workspacePath: '/registered', sessionId: 'side-session' })
      expect(result.assets[0]).toMatchObject({ asset: { id: skill.asset.id, slots: ['chat.composer'], enabled: true, entry: 'SKILL.md' } })
      expect(changed).toHaveBeenCalledOnce()
      const before = await fsp.readFile(path.join(skillPresRoot, 'skill-presentation.json'), 'utf8')
      for (const mutation of [
        { action: 'set-skill', skillId: 'missing', slots: ['chat.composer'] },
        { action: 'set-skill', skillId: skill.asset.id, slots: ['unknown.slot'] },
        { action: 'set-skill', skillId: skill.asset.id, tags: ['missing-tag'] },
        { action: 'set-group', ownerId: 'missing-owner', slots: ['chat.composer'] },
      ]) await expect(update({ mutation })).rejects.toThrow(/skill_presentation_.*_not_found/u)
      expect(await fsp.readFile(path.join(skillPresRoot, 'skill-presentation.json'), 'utf8')).toBe(before)
      expect(changed).toHaveBeenCalledOnce()
    })

    it('retains old manifest mounts while rejecting new unavailable mounts through IPC', async () => {
      const original = inventory.getMockImplementation()!
      inventory.mockImplementation(async () => {
        const result = await original()
        result.skillPresentation.slots.push({ id: 'disabled.slot', name: 'Disabled', ownerId: 'extension:disabled', ownerName: 'Disabled', kind: 'ui', dead: true })
        return result
      })
      const retained = await update({ mutation: { action: 'set-skill', skillId: skill.asset.id, slots: ['docs.selection', 'chat.composer'] } })
      expect(retained.assets[0].asset).toMatchObject({ slots: ['docs.selection', 'chat.composer'] })
      for (const slot of ['plan.node', 'disabled.slot']) {
        await expect(update({ mutation: { action: 'set-skill', skillId: skill.asset.id, slots: [slot] } })).rejects.toThrow(/skill_presentation_slot_(not_found|unavailable)/u)
      }
      await update({ mutation: { action: 'set-skill', skillId: skill.asset.id, slots: ['chat.composer'] } })
      await expect(update({ mutation: { action: 'set-skill', skillId: skill.asset.id, slots: ['docs.selection'] } })).rejects.toThrow('skill_presentation_slot_not_found')
      expect((await inventory()).assets[0].asset.slots).toEqual(['chat.composer'])
    })

    it('preserves inherited unavailable group mounts but cannot add them again after removal', async () => {
      await update({ mutation: { action: 'set-group', ownerId: 'self', slots: ['docs.selection', 'files.selection'] } })
      expect((await inventory()).assets[0].asset.slots).toEqual(['docs.selection', 'files.selection'])
      await update({ mutation: { action: 'set-group', ownerId: 'self', slots: ['files.selection'] } })
      await expect(update({ mutation: { action: 'set-group', ownerId: 'self', slots: ['docs.selection'] } })).rejects.toThrow('skill_presentation_slot_not_found')
    })

    it('acknowledges a saved mutation if inventory refresh or its change announcement fails', async () => {
      changed.mockImplementationOnce(() => { throw new Error('renderer gone') })
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const firstInventory = await inventory()
      inventory.mockReset().mockResolvedValueOnce(firstInventory).mockRejectedValueOnce(new Error('workspace removed during refresh'))
      const result = await update({ workspacePath: '/registered', mutation: { action: 'create-tag', name: 'Saved tag' } })
      expect(result.skillPresentation?.state.tags.filter((tag) => tag.name === 'Saved tag')).toHaveLength(1)
      expect(result.errors.at(-1)?.message).toContain('已保存')
      expect(result.errors.at(-1)?.message).toContain('workspace removed')
      expect((await readSkillPresentationState()).tags.filter((tag) => tag.name === 'Saved tag')).toHaveLength(1)
    })

    it('allows a real enablement change without a display snapshot and rejects malformed or unavailable skill selectors', async () => {
      const filename = path.join(skillPresRoot, 'skill-presentation.json')
      await fsp.writeFile(filename, '{broken-display')
      inventory.mockImplementation(async () => ({
        roots: { profileRoot: '/profile', workspaceRoot: null },
        assets: [projectSkillEnablement(skill, await readSkillEnablementState())],
        errors: [{ scope: 'profile', kind: 'skill', manifestPath: filename, message: 'Display preferences unavailable', affectsResolution: false }],
      }))
      const result = await update({ mutation: { action: 'set-enabled', skillId: skill.asset.id, enabled: false } })
      expect(result.skillPresentation).toBeUndefined()
      expect(result.assets[0].asset.enabled).toBe(false)
      expect(await fsp.readFile(filename, 'utf8')).toBe('{broken-display')
      await expect(update({ mutation: { action: 'set-enabled', skillId: 'missing', enabled: true } })).rejects.toThrow('skill_presentation_skill_not_found')
      await expect(update({ mutation: { action: 'set-enabled', skillId: skill.asset.id, enabled: 'true' } })).rejects.toThrow('skill_presentation_value_invalid')
      expect(await readSkillEnablementState()).toMatchObject({ skills: { [skill.asset.id]: { enabled: false } } })
    })
  })
})
