// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { RUNTIME_TOOL_CATALOG_CHANNEL } from '@shared/runtime/runtimeToolCatalog'
import type { TerminalCommandMode, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import {
  RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL,
  RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL,
  RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL,
  RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
} from '@shared/workflows/runtimeWorkflowRunProtocol'

const harness = vi.hoisted(() => ({
  mockNotificationQueue: false,
  mockCapabilityExecutor: false,
  assertHostPinnedMainFrame: vi.fn(),
  once: vi.fn(),
  // runtime-capability mocks
  backgroundProviderNeutralCommandTask: vi.fn(),
  removeProviderNeutralCommandTaskHistory: vi.fn().mockResolvedValue({ ok: true, removedTaskIds: ['task-owned'], skippedTaskIds: [] }),
  backgroundRuntimeCommandTask: vi.fn(),
  bridgeSend: vi.fn(),
  buildCommandExecutionDiagnosticSnapshot: vi.fn(),
  executeCapability: vi.fn(),
  listRuntimeTaskNotifications: vi.fn((..._args: unknown[]) => [] as unknown[]),
  importLegacyRuntimeWorkflowRunRecordsOnce: vi.fn(() => ({ alreadyImported: false, importedRunCount: 0, skippedRunCount: 0 })),
  mutateRuntimeWorkflowRunLedger: vi.fn(() => ({ changed: true })),
  onRuntimeWorkflowRunLedgerCommitted: vi.fn(),
  readRuntimeWorkflowRunLedger: vi.fn(() => ({ schemaVersion: 1, updatedAtMs: 1, runs: [], stepsByRunId: {} })),
  recordCommandExecutionDiagnosticSnapshot: vi.fn(),
  recordRuntimeCapabilityExecution: vi.fn(),
  runtimeTaskNotificationListener: null as null | ((notification: {
    id: string
    priority: 'next'
    kind: string
    createdAt: string
    data?: Record<string, unknown>
  }) => void),
  runtimeWorkflowRunLedgerListener: null as null | ((update: { sessionId: string; updatedAt: number }) => void),
  runtimeWorkflowRunLedgerUnsubscribe: vi.fn(),
  upsertRuntimeWorkflowRunLedgerRecord: vi.fn(() => ({ changed: true })),
  writeRuntimeCommandTaskInput: vi.fn(),
  // terminal-workbench mocks
  terminalResolveMode: undefined as (() => TerminalCommandMode) | undefined,
  terminalExecute: vi.fn(),
  terminalInput: vi.fn(),
  terminalBind: vi.fn(),
  terminalSelected: vi.fn(),
  terminalCreate: vi.fn(),
  terminalResize: vi.fn(),
  terminalClose: vi.fn(),
  terminalRemove: vi.fn(),
  terminalReadOutput: vi.fn(),
  terminalDispose: vi.fn(),
  terminalState: null as TerminalWorkbenchState | null,
}))

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    app: { getPath: () => '.tmp/test-artifacts/terminal-handler', once: harness.once },
  })
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('./host-pinned-app-trust', () => ({
  assertHostPinnedMainFrame: harness.assertHostPinnedMainFrame,
}))

vi.mock('../../services/ai/capability-broker', () => ({
  getCapabilityBroker: () => ({
    recordCommandExecutionDiagnosticSnapshot: harness.recordCommandExecutionDiagnosticSnapshot,
  }),
}))

vi.mock('../../services/harness/runtime-control/runtime-capability-executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/harness/runtime-control/runtime-capability-executor')>()
  return {
    ...actual,
    executeCapability: (...args: Parameters<typeof actual.executeCapability>) => (
      harness.mockCapabilityExecutor ? harness.executeCapability(...args) : actual.executeCapability(...args)
    ),
  }
})

vi.mock('../../services/tools/runtime-command/runtime-command-task-control', () => ({
  abortRuntimeCommandTask: vi.fn(),
  backgroundRuntimeCommandTask: harness.backgroundRuntimeCommandTask,
  hardKillRuntimeCommandTask: vi.fn(),
  writeRuntimeCommandTaskInput: harness.writeRuntimeCommandTaskInput,
}))

vi.mock('../../services/tools/runtime-command/runtime-command-task-registry', () => ({
  listRuntimeCommandTasks: vi.fn(() => []),
  subscribeRuntimeCommandTaskUpdates: vi.fn(() => () => undefined),
}))

vi.mock('../../services/harness/runtime-events/runtime-capability-trace-policy', () => ({
  shouldEmitRuntimeCapabilityExecutionBridge: vi.fn(() => true),
  shouldPersistRuntimeCapabilityExecution: vi.fn(() => true),
}))

vi.mock('../../services/harness/runtime-events/runtime-capability-execution-recorder', () => ({
  isRuntimeCapabilityExecutionAppendRenderable: vi.fn(() => true),
  recordRuntimeCapabilityExecution: harness.recordRuntimeCapabilityExecution,
}))

vi.mock('../../services/tools/runtime-command/diagnostics/command-execution-diagnostic-snapshot', () => ({
  buildCommandExecutionDiagnosticSnapshotForCapabilityResult: harness.buildCommandExecutionDiagnosticSnapshot,
}))

vi.mock('../../services/tools/runtime-command/runtime-task-notification-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/tools/runtime-command/runtime-task-notification-queue')>()
  return {
    ...actual,
    listRuntimeTaskNotifications: (...args: Parameters<typeof actual.listRuntimeTaskNotifications>) => (
      harness.mockNotificationQueue ? (harness.listRuntimeTaskNotifications(...args) as never) : actual.listRuntimeTaskNotifications(...args)
    ),
    subscribeRuntimeTaskNotifications: (listener: Parameters<typeof actual.subscribeRuntimeTaskNotifications>[0]) => {
      if (!harness.mockNotificationQueue) return actual.subscribeRuntimeTaskNotifications(listener)
      harness.runtimeTaskNotificationListener = listener as never
      return () => undefined
    },
  }
})

vi.mock('../../services/harness/sessions/runtime-turn-checkpoint-store', () => ({
  subscribeRuntimeTurnCheckpointUpdates: vi.fn(() => () => undefined),
}))

vi.mock('../../services/harness/long-tasks/runtime-todo-store', () => ({
  readRuntimeTodoList: vi.fn(() => null),
  updateRuntimeTodos: vi.fn(),
}))

vi.mock('../../services/harness/long-tasks/runtime-quality-gate-store', () => ({
  readRuntimeVerificationPolicy: vi.fn(() => null),
  updateRuntimeVerificationPolicy: vi.fn(),
}))

vi.mock('../../services/harness/long-tasks/runtime-workflow-run-ledger-store', () => ({
  importLegacyRuntimeWorkflowRunRecordsOnce: harness.importLegacyRuntimeWorkflowRunRecordsOnce,
  mutateRuntimeWorkflowRunLedger: harness.mutateRuntimeWorkflowRunLedger,
  onRuntimeWorkflowRunLedgerCommitted: harness.onRuntimeWorkflowRunLedgerCommitted,
  readRuntimeWorkflowRunLedger: harness.readRuntimeWorkflowRunLedger,
  upsertRuntimeWorkflowRunLedgerRecord: harness.upsertRuntimeWorkflowRunLedgerRecord,
}))

vi.mock('../../services/tools/runtime-command/provider-neutral-command-executor', () => ({
  backgroundProviderNeutralCommandTask: harness.backgroundProviderNeutralCommandTask,
  cancelProviderNeutralCommandTask: vi.fn(),
  clearProviderNeutralCommandTaskHistory: vi.fn(),
  removeProviderNeutralCommandTaskHistory: harness.removeProviderNeutralCommandTaskHistory,
  listProviderNeutralCommandTasks: vi.fn(() => []),
  readProviderNeutralCommandTaskOutputPage: vi.fn(),
  subscribeProviderNeutralCommandTaskUpdates: vi.fn(() => () => undefined),
}))

vi.mock('../../services/config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/config/config-store')>(),
  loadConfig: () => ({}),
  loadTerminalDefaultShell: () => 'auto',
}))

vi.mock('../../services/terminal/terminal-workbench-service', () => ({
  TerminalWorkbenchService: class {
    execute = harness.terminalExecute
    input = harness.terminalInput
    create = harness.terminalCreate
    resize = harness.terminalResize
    close = harness.terminalClose
    remove = harness.terminalRemove
    readOutput = harness.terminalReadOutput
    dispose = harness.terminalDispose
    getState() { return harness.terminalState }
    constructor(input: { resolveCommandMode: () => TerminalCommandMode }) {
      harness.terminalResolveMode = input.resolveCommandMode
    }
  },
}))

vi.mock('../../services/terminal/terminal-output-references', () => ({
  TerminalOutputReferences: class {
    bindSelection = harness.terminalBind
    getSelectedTerminalId = harness.terminalSelected
    observeState = vi.fn()
  },
  installTerminalOutputReferences: () => () => {},
}))

vi.mock('../../services/terminal/terminal-plugin-port', () => ({ createTerminalPluginPort: () => ({}) }))
vi.mock('../../services/extensions/extension-workbench-domain', () => ({ installExtensionWorkbenchDomain: () => () => {} }))
vi.mock('../../services/extensions/builtin-module-manager', () => ({
  isWorkbenchDeviceEnabled: () => true,
  subscribeBuiltinModuleChanges: () => () => {},
}))

import {
  enqueueRuntimeTaskNotification,
  listRuntimeTaskNotifications,
  reserveRuntimeTaskNotifications,
  resetRuntimeTaskNotificationsForTests,
} from '../../services/tools/runtime-command/runtime-task-notification-queue'
import { createMainOwnedWorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import { MainPathSelectorTokenStore } from './main-path-selector-token-store'
import {
  executeManualRuntimeCapabilitySelector,
  type ManualRuntimeCapabilityExecutionDependencies,
} from './manual-runtime-capability-execution'
import {
  registerRuntimeCapabilityHandlers,
  resolveRuntimeWorkflowCapabilityEntries,
} from './runtime-capability-handler'
import {
  __runtimeTaskNotificationRendererProjectionLimits,
  projectRuntimeTaskNotificationForRenderer,
} from './runtime-task-notification-renderer-projection'
import { registerTerminalWorkbenchHandlers } from './terminal-workbench-handler'

describe('Runtime capability IPC boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    harness.mockNotificationQueue = true
    harness.mockCapabilityExecutor = true
    electronHarness.resetIpcState()
    harness.assertHostPinnedMainFrame.mockReset()
    harness.runtimeTaskNotificationListener = null
    harness.runtimeWorkflowRunLedgerListener = null
    harness.onRuntimeWorkflowRunLedgerCommitted.mockImplementation((listener) => {
      harness.runtimeWorkflowRunLedgerListener = listener
      return harness.runtimeWorkflowRunLedgerUnsubscribe
    })
    harness.backgroundProviderNeutralCommandTask.mockResolvedValue({ ok: true, status: 'backgrounded' })
    harness.backgroundRuntimeCommandTask.mockResolvedValue({ ok: true, status: 'backgrounded', message: 'backgrounded' })
    harness.writeRuntimeCommandTaskInput.mockResolvedValue({ ok: true, status: 'running', message: 'written' })
    registerRuntimeCapabilityHandlers(() => null, undefined, {
      loadWorkspaces: () => [{ id: 'workspace-owned', name: 'Owned workspace', path: process.cwd(), branch: 'main' }],
      sessionExists: (sessionId) => sessionId === 'session-owned',
    })
  })

  it('adds Main-only workflow host tools without mutating session assembly and serves the tool catalog', async () => {
    const sessionEntries = [createBuiltinCapability('file_read')]
    const resolved = resolveRuntimeWorkflowCapabilityEntries(
      { loadWorkspaces: () => [], sessionExists: () => true, resolveCapabilityEntries: () => sessionEntries },
      'session-owned',
      process.cwd(),
    )
    expect(resolved?.map((entry) => entry.name)).toEqual(['file_read', 'list_files', 'document.register_output'])
    expect(sessionEntries.map((entry) => entry.name)).toEqual(['file_read'])

    const catalog = await electronHarness.ipcHandlers.get(RUNTIME_TOOL_CATALOG_CHANNEL)?.({})
    expect(catalog).toMatchObject({ schemaVersion: 1 })
    expect((catalog as { entries: Array<{ logicalName: string }> }).entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ logicalName: 'file_read' }),
        expect.objectContaining({ logicalName: 'view_image' }),
      ]),
    )
  })

  it('validates typed Main-owned WorkflowRun ledger commands, rejects forged authority fields, and broadcasts invalidations', async () => {
    const readHandler = electronHarness.ipcHandlers.get(RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL)
    await expect(readHandler?.({}, { schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION, sessionId: 'session-owned' }))
      .resolves.toMatchObject({ schemaVersion: 1, runs: [] })
    await expect(readHandler?.({}, { sessionId: 'session-owned' })).resolves.toBeNull()

    const commandHandler = electronHarness.ipcHandlers.get(RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL)
    await expect(commandHandler?.({}, {
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      command: 'create_plan_record',
      requestId: 'request-owned',
      sessionId: 'session-owned',
      workflowId: 'official.plan',
      workflowVersion: '1.0.0',
      planId: 'plan-owned',
      stepLabels: ['Draft', 'Review'],
    })).resolves.toMatchObject({
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      command: 'create_plan_record',
      requestId: 'request-owned',
      ok: true,
      status: 'pending',
    })
    expect(harness.upsertRuntimeWorkflowRunLedgerRecord).toHaveBeenCalledOnce()

    harness.upsertRuntimeWorkflowRunLedgerRecord.mockClear()
    await expect(commandHandler?.({}, {
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      command: 'create_plan_record',
      requestId: 'request-forged',
      sessionId: 'session-owned',
      workflowId: 'official.plan',
      workflowVersion: '1.0.0',
      stepLabels: ['Draft'],
      capability: { id: 'forged' },
      sandboxTools: ['run_command'],
      status: 'completed',
    })).rejects.toThrow('invalid_runtime_workflow_run_command')
    expect(harness.upsertRuntimeWorkflowRunLedgerRecord).not.toHaveBeenCalled()

    const win = { isDestroyed: () => false, webContents: { send: harness.bridgeSend } }
    registerRuntimeCapabilityHandlers(() => win as never, undefined, { loadWorkspaces: () => [], sessionExists: () => true })
    harness.runtimeWorkflowRunLedgerListener?.({ sessionId: 'session-owned', updatedAt: 123 })
    expect(harness.bridgeSend).toHaveBeenCalledWith(RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL, {
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      event: 'ledger_updated',
      sessionId: 'session-owned',
      updatedAtMs: 123,
    })
  })

  it('projects structured media bodies out of both bridge events and notification list IPC results', async () => {
    const win = { isDestroyed: () => false, webContents: { send: harness.bridgeSend } }
    registerRuntimeCapabilityHandlers(() => win as never, undefined, { loadWorkspaces: () => [], sessionExists: () => true })
    const bridgeNotification = {
      id: 'notification-1',
      priority: 'next' as const,
      kind: 'structured_result',
      createdAt: '2026-08-31T00:00:00.000Z',
      data: {
        content: [
          { type: 'image', mimeType: 'image/png', data: 'renderer-must-not-receive-this' },
          { type: 'text', text: 'renderer keeps this' },
          { type: 'encrypted_content', data: 'ciphertext-kept' },
        ],
      },
    }
    harness.runtimeTaskNotificationListener?.(bridgeNotification)
    expect(bridgeNotification.data.content[0]).toHaveProperty('data', 'renderer-must-not-receive-this')
    expect(harness.bridgeSend).toHaveBeenCalledWith('bridge:message', {
      type: 'runtime_task_notification',
      id: 'notification-1',
      priority: 'next',
      kind: 'structured_result',
      createdAt: '2026-08-31T00:00:00.000Z',
      timestamp: Date.parse('2026-08-31T00:00:00.000Z'),
      data: {
        content: [
          { type: 'image', mimeType: 'image/png', mediaBodyOmitted: true },
          { type: 'text', text: 'renderer keeps this' },
          { type: 'encrypted_content', data: 'ciphertext-kept' },
        ],
      },
    })

    const listNotification = {
      id: 'notification-list-1',
      priority: 'next' as const,
      kind: 'structured_result',
      createdAt: '2026-08-31T00:00:00.000Z',
      data: {
        content: [
          { type: 'image', source: { type: 'base64', data: 'list-must-not-receive-this' } },
          { type: 'text', text: 'list keeps this' },
        ],
      },
    }
    harness.listRuntimeTaskNotifications.mockReturnValueOnce([listNotification])
    const listed = await electronHarness.ipcHandlers.get('runtime-task-notifications:list')?.({}, { sessionId: 'session-owned' })
    expect(listNotification.data.content[0]).toHaveProperty('source', expect.objectContaining({ data: 'list-must-not-receive-this' }))
    expect(listed).toEqual([{
      id: 'notification-list-1',
      priority: 'next',
      kind: 'structured_result',
      createdAt: '2026-08-31T00:00:00.000Z',
      data: {
        content: [
          { type: 'image', source: { type: 'base64', mediaBodyOmitted: true } },
          { type: 'text', text: 'list keeps this' },
        ],
      },
    }])
  })

  it.each([
    ['runtime-command-tasks:write-input', harness.writeRuntimeCommandTaskInput],
    ['runtime-command-tasks:background', harness.backgroundRuntimeCommandTask],
    ['provider-neutral-command-tasks:background', harness.backgroundProviderNeutralCommandTask],
    ['provider-neutral-command-tasks:remove-history', harness.removeProviderNeutralCommandTaskHistory],
  ] as const)('routes %s only after Main validates session/workspace owner', async (channel, backend) => {
    const handler = electronHarness.ipcHandlers.get(channel)!
    await handler({}, { taskId: 'task-owned', taskIds: ['task-owned'], sessionId: 'session-owned', workspacePath: process.cwd(), input: 'hello' })
    expect(backend).toHaveBeenCalledOnce()

    backend.mockClear()
    await handler({}, { taskId: 'task-owned', sessionId: 'session-forged', workspacePath: process.cwd(), input: 'hello' })
    expect(backend).not.toHaveBeenCalled()
  })

  it('rejects malformed history removal input and forged Renderer capability identity before execution', async () => {
    const removeHandler = electronHarness.ipcHandlers.get('provider-neutral-command-tasks:remove-history')!
    for (const taskIds of ['task-owned', [42], null]) {
      expect(await removeHandler({}, { sessionId: 'session-owned', workspacePath: process.cwd(), taskIds })).toMatchObject({ ok: false, reasonCode: 'invalid_task_id' })
    }
    expect(harness.removeProviderNeutralCommandTaskHistory).not.toHaveBeenCalled()

    registerRuntimeCapabilityHandlers(() => ({ isDestroyed: () => false, webContents: { send: harness.bridgeSend } }) as never)
    const executeHandler = electronHarness.ipcHandlers.get('runtime:execute-capability')!
    await expect(executeHandler({}, {
      capability: { id: 'attacker-forged', kind: 'builtin.tool', name: 'attacker-forged', sourceRef: { kind: 'builtin', id: 'attacker-forged', name: 'attacker-forged' } },
      sessionId: 'attacker-forged-session',
      args: { command: 'echo must-not-run' },
    })).resolves.toMatchObject({ ok: false, status: 'blocked', error: 'manual_runtime_selector_authority_field_rejected' })
    expect(harness.executeCapability).not.toHaveBeenCalled()
    expect(harness.buildCommandExecutionDiagnosticSnapshot).not.toHaveBeenCalled()
    expect(harness.recordCommandExecutionDiagnosticSnapshot).not.toHaveBeenCalled()
    expect(harness.recordRuntimeCapabilityExecution).not.toHaveBeenCalled()
    expect(harness.bridgeSend).not.toHaveBeenCalled()
  })
})

describe('manual runtime capability execution boundary', () => {
  let workspacePath = ''
  let capabilityEntries: RuntimeCapabilityEntry[] = []
  let dependencies: ManualRuntimeCapabilityExecutionDependencies
  let releaseAuthorityPort: (() => void) | null = null

  beforeEach(() => {
    harness.mockNotificationQueue = false
    harness.mockCapabilityExecutor = false
    workspacePath = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-manual-runtime-')))
    fs.writeFileSync(path.join(workspacePath, 'probe.txt'), 'probe', 'utf8')
    capabilityEntries = [createBuiltinCapability('list_files')]
    dependencies = {
      loadWorkspaces: () => [{ id: 'workspace-owned', name: 'Owned workspace', path: workspacePath, branch: 'main' }],
      sessionExists: (sessionId) => sessionId === 'session-owned',
      resolveCapabilityEntries: () => capabilityEntries,
    }
    releaseAuthorityPort = installWorkspaceFilesystemAuthorityPort(
      createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: dependencies.loadWorkspaces }),
    )
  })

  afterEach(() => {
    releaseAuthorityPort?.()
    releaseAuthorityPort = null
    fs.rmSync(workspacePath, { recursive: true, force: true })
  })

  it('executes bounded list_files, file_write, and document.register_output through Main workspace authority', async () => {
    const listed = await executeManualRuntimeCapabilitySelector({
      capabilityId: createBuiltinCapability('list_files').id,
      sessionId: 'session-owned',
      workspacePath,
      args: { path: '.', recursive: false, maxEntries: 20 },
    }, dependencies)
    expect(listed).toMatchObject({
      ok: true,
      status: 'completed',
      capabilityName: 'list_files',
      dispatch: { handler: 'main-owned-manual-workspace-filesystem-authority' },
      output: { ok: true, toolName: 'list_files', data: { entries: ['probe.txt'] } },
    })

    const fileWrite = createBuiltinCapability('file_write')
    capabilityEntries = [fileWrite]
    const written = await executeManualRuntimeCapabilitySelector({
      capabilityId: fileWrite.id,
      sessionId: 'session-owned',
      workspacePath,
      args: { path: 'created.txt', content: 'created by test' },
    }, dependencies)
    expect(written.ok, JSON.stringify(written)).toBe(true)
    expect(fs.readFileSync(path.join(workspacePath, 'created.txt'), 'utf8')).toBe('created by test')

    const registerOutput = createBuiltinCapability('document.register_output')
    capabilityEntries = [registerOutput]
    fs.mkdirSync(path.join(workspacePath, 'outputs'))
    fs.writeFileSync(path.join(workspacePath, 'outputs', 'chapter.md'), '# Chapter\n', 'utf8')
    const registered = await executeManualRuntimeCapabilitySelector({
      capabilityId: registerOutput.id,
      sessionId: 'session-owned',
      workspacePath,
      args: { path: 'outputs/chapter.md', documentRoot: 'outputs' },
    }, dependencies)
    expect(registered).toMatchObject({ ok: true, output: { ok: true, toolName: 'document.register_output', data: { registered: true, rootPath: 'outputs' } } })
    expect(fs.existsSync(path.join(workspacePath, '.hongbaoshu', 'document-index.json'))).toBe(true)
  })

  it('rejects forged authority fields, forged selectors, symlink/junction aliases, and mid-admission registry drift', async () => {
    const listFiles = createBuiltinCapability('list_files')
    for (const field of ['capability', 'actionKind', 'sourceRef', 'executionContext']) {
      const result = await executeManualRuntimeCapabilitySelector({
        capabilityId: listFiles.id, sessionId: 'session-owned', workspacePath, [field]: { forged: true },
      }, dependencies)
      expect(result).toMatchObject({ ok: false, error: 'manual_runtime_selector_authority_field_rejected' })
    }

    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: listFiles.id, sessionId: 'session-forged', workspacePath }, dependencies)).error)
      .toBe('manual_runtime_session_not_found')
    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: listFiles.id, sessionId: 'session-owned', workspacePath: path.join(workspacePath, 'not-registered') }, dependencies)).error)
      .toMatch(/^hbs_workspace_binding_/u)
    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: 'builtin:profile-tools:forged', sessionId: 'session-owned', workspacePath }, dependencies)).error)
      .toBe('manual_runtime_capability_not_registered')

    const aliasPath = `${workspacePath}-junction`
    fs.symlinkSync(workspacePath, aliasPath, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      expect((await executeManualRuntimeCapabilitySelector({ capabilityId: listFiles.id, sessionId: 'session-owned', workspacePath: aliasPath }, dependencies)).error)
        .toBe('manual_runtime_workspace_selector_changed')
    } finally {
      fs.rmSync(aliasPath, { recursive: true, force: true })
    }

    let sessionChecks = 0
    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: listFiles.id, sessionId: 'session-owned', workspacePath }, {
      ...dependencies, sessionExists: () => ++sessionChecks === 1,
    })).error).toBe('manual_runtime_session_changed')

    let workspaceLoads = 0
    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: listFiles.id, sessionId: 'session-owned', workspacePath }, {
      ...dependencies, loadWorkspaces: () => (++workspaceLoads === 1 ? dependencies.loadWorkspaces() : []),
    })).error).toBe('workspace_selector_not_registered')
  })

  it('rejects disabled/unmounted, command-turn, view_image, MCP, duplicate, and wrong-source registry entries', async () => {
    const listFiles = createBuiltinCapability('list_files')
    for (const state of [
      { enabled: false, mounted: true, executable: true, state: 'ready' as const },
      { enabled: true, mounted: false, executable: true, state: 'ready' as const },
      { enabled: true, mounted: true, executable: false, state: 'unsupported' as const },
    ]) {
      capabilityEntries = [{ ...listFiles, enabled: state.enabled, mounted: state.mounted, audit: { ...listFiles.audit, executable: state.executable, state: state.state } }]
      expect((await executeManualRuntimeCapabilitySelector({ capabilityId: listFiles.id, sessionId: 'session-owned', workspacePath }, dependencies)).error)
        .toBe('manual_runtime_capability_not_executable')
    }

    const command = createBuiltinCapability('run_command')
    capabilityEntries = [command]
    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: command.id, sessionId: 'session-owned', workspacePath, args: { command: 'echo must-not-run' } }, dependencies)).error)
      .toBe('manual_runtime_command_turn_authority_required')

    const viewImage = createBuiltinCapability('view_image')
    capabilityEntries = [{ ...viewImage, enabled: true, mounted: true, audit: { ...viewImage.audit, executable: true, state: 'ready' } }]
    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: viewImage.id, sessionId: 'session-owned', workspacePath, args: { path: 'probe.txt' } }, dependencies)).error)
      .toBe('manual_runtime_capability_owner_unavailable')

    const mcp = {
      ...listFiles, id: 'mcp:server-1:tool-1', kind: 'mcp.tool' as const, name: 'tool-1', actionKind: 'mcp' as const,
      sourceRef: { kind: 'mcp-server' as const, id: 'server-1', name: 'Server 1', source: 'local' as const, manifestPath: 'stale/server.json' },
    }
    capabilityEntries = [mcp]
    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: mcp.id, sessionId: 'session-owned', workspacePath, args: { value: 'no' } }, dependencies)).error)
      .toBe('manual_runtime_capability_not_registered')

    capabilityEntries = [listFiles, listFiles]
    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: listFiles.id, sessionId: 'session-owned', workspacePath }, dependencies)).error)
      .toBe('manual_runtime_capability_not_registered')

    capabilityEntries = [{ ...listFiles, sourceRef: { ...listFiles.sourceRef, id: 'forged-source' } }]
    expect((await executeManualRuntimeCapabilitySelector({ capabilityId: listFiles.id, sessionId: 'session-owned', workspacePath }, dependencies)).error)
      .toBe('manual_runtime_capability_not_registered')
  })
})

describe('runtime task notification Renderer projection', () => {
  beforeEach(() => {
    harness.mockNotificationQueue = false
  })

  afterEach(() => {
    resetRuntimeTaskNotificationsForTests()
  })

  const enqueueWithData = (data: Record<string, unknown>) => enqueueRuntimeTaskNotification({
    priority: 'next', kind: 'structured_result', sessionId: 'session-1', workspacePath: 'D:/workspace/project', data,
  })

  it('strips structured media bodies, preserves ordinary objects, and leaves the canonical queue intact', () => {
    const notification = enqueueWithData({
      content: [
        { type: 'image', mimeType: 'image/png', data: 'image-base64-secret', status: 'completed' },
        { type: 'image', data: 'second-image-secret', error: { code: 'E_MEDIA', data: 'error-diagnostic-kept' } },
        { type: 'audio', mimeType: 'audio/wav', base64: 'audio-base64-secret' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'nested-source-secret' } },
        { type: 'blob_resource', resource: { uri: 'file:///nested.bin', blob: 'nested-resource-secret' } },
        { type: 'resource', uri: 'data:application/octet-stream;base64,resource-uri-secret' },
        { type: 'image_url', image_url: 'data:image/png;base64,image-url-secret', detail: 'low' },
        { type: 'image', content: 'direct-image-content-secret' },
        { type: 'image', source: 'data:image/png;base64,direct-source-secret' },
        { type: 'resource', resource: { uri: 'file:///sample.bin', mimeType: 'application/octet-stream', blob: 'blob-secret' } },
        { type: 'resource', uri: 'file:///direct.bin', blob: 'direct-blob-secret' },
        { type: 'text', text: 'ordinary text', data: 'ordinary-data' },
        { type: 'encrypted_content', data: 'ciphertext', status: 'completed' },
        { type: 'error', error: { code: 'E_TEST', message: 'keep this error' } },
      ],
    })
    const projected = projectRuntimeTaskNotificationForRenderer(notification)
    const serialized = JSON.stringify(projected)
    for (const secret of [
      'image-base64-secret', 'audio-base64-secret', 'second-image-secret', 'nested-source-secret',
      'nested-resource-secret', 'resource-uri-secret', 'image-url-secret', 'direct-image-content-secret',
      'direct-source-secret', 'blob-secret', 'direct-blob-secret',
    ]) expect(serialized).not.toContain(secret)
    expect(serialized).toContain('error-diagnostic-kept')
    expect(JSON.stringify(listRuntimeTaskNotifications())).toContain('image-base64-secret')
    expect(JSON.stringify(reserveRuntimeTaskNotifications({ sessionId: 'session-1', workspacePath: 'D:/workspace/project' })?.notifications))
      .toContain('image-base64-secret')

    const ordinary = enqueueWithData({ ordinary: { data: 'keep-data', blob: 'keep-blob', url: 'data:not-a-structured-media-block' } })
    expect(projectRuntimeTaskNotificationForRenderer(ordinary).data).toEqual(ordinary.data)
  })

  it('bounds cycles, excessive depth, many blocks, and large text notifications beneath the Renderer ceiling', () => {
    const blocks = Array.from({ length: 320 }, (_, index) => ({ type: index % 2 === 0 ? 'image' : 'audio', data: `body-${index}`, sequence: index }))
    const cycle: Record<string, unknown> = { label: 'cycle' }
    cycle.self = cycle
    let deep: Record<string, unknown> = { type: 'text', text: 'leaf' }
    for (let index = 0; index < 20; index += 1) deep = { child: deep }
    const projected = projectRuntimeTaskNotificationForRenderer(enqueueWithData({ blocks, cycle, deep }))
    const projectedBlocks = projected.data?.blocks as Array<Record<string, unknown>>
    expect(projectedBlocks).toHaveLength(320)
    expect(projectedBlocks.every((block) => block.mediaBodyOmitted === true)).toBe(true)
    expect(JSON.stringify(projected.data)).not.toContain('body-319')
    expect(projected.data?.cycle).toEqual({ label: 'cycle', self: { rendererProjectionOmitted: 'cycle' } })

    const text = `start-${'x'.repeat(2 * 1024 * 1024)}-end`
    const large = enqueueWithData({
      content: [{ type: 'text', text }],
      rows: Array.from({ length: 800 }, (_, index) => ({ index, value: `row-${index}` })),
    })
    const largeSerialized = JSON.stringify(projectRuntimeTaskNotificationForRenderer(large))
    expect(Buffer.byteLength(largeSerialized, 'utf8')).toBeLessThanOrEqual(__runtimeTaskNotificationRendererProjectionLimits.maxSerializedBytes)
    expect(largeSerialized).toContain('start-')
    expect(largeSerialized).toContain('renderer projection truncated')
    expect(large.data?.content).toEqual([{ type: 'text', text }])
  })
})

describe('MainPathSelectorTokenStore', () => {
  const roots: string[] = []
  const temporaryRoot = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-main-path-selector-'))
    roots.push(root)
    return root
  }

  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  it('enforces one-shot owner/purpose tokens, detects source identity changes, and bounds capacity', () => {
    const root = temporaryRoot()
    const source = path.join(root, 'source.txt')
    fs.writeFileSync(source, 'source')
    const store = new MainPathSelectorTokenStore(5 * 60_000, 3)

    const selected = store.issue({ purpose: 'external-import-source', ownerId: 'renderer:7', absolutePath: source })
    expect(selected).toEqual({ token: expect.stringMatching(/^main-path:/u), name: 'source.txt', kind: 'file' })
    expect(JSON.stringify(selected)).not.toContain(source)
    expect(() => store.consume({ purpose: 'local-space-root', ownerId: 'renderer:7', token: selected.token })).toThrow('main_path_selector_token_invalid')
    expect(() => store.consume({ purpose: 'external-import-source', ownerId: 'renderer:8', token: selected.token })).toThrow('main_path_selector_token_invalid')

    const lease = store.consume({ purpose: 'external-import-source', ownerId: 'renderer:7', token: selected.token })
    expect(lease.absolutePath).toBe(fs.realpathSync.native(source))
    expect(lease.isCurrent()).toBe(true)
    expect(() => store.consume({ purpose: 'external-import-source', ownerId: 'renderer:7', token: selected.token })).toThrow('main_path_selector_token_invalid')
    lease.release()
    expect(lease.isCurrent()).toBe(false)

    const changedToken = store.issue({ purpose: 'external-import-source', ownerId: 'renderer:7', absolutePath: source })
    fs.writeFileSync(source, 'after-with-a-different-size')
    expect(() => store.consume({ purpose: 'external-import-source', ownerId: 'renderer:7', token: changedToken.token })).toThrow('main_path_selector_source_changed')

    const filled = Array.from({ length: 3 }, () => store.issue({ purpose: 'external-import-source', ownerId: 'renderer:7', absolutePath: source }))
    expect(() => store.issue({ purpose: 'external-import-source', ownerId: 'renderer:7', absolutePath: source })).toThrow('main_path_selector_token_capacity_exceeded')
    store.consume({ purpose: 'external-import-source', ownerId: 'renderer:7', token: filled[0]!.token }).release()
    expect(() => store.issue({ purpose: 'external-import-source', ownerId: 'renderer:7', absolutePath: source })).not.toThrow()
  })
})

describe('terminal command IPC ownership', () => {
  const request = { sessionId: 'conversation', cwd: 'F:/workspace', columns: 100, rows: 30, sourceKey: 'block', command: 'Write-Output ok', language: 'pwsh' }
  const invoke = (name: string, input: unknown) => electronHarness.ipcHandlers.get(name)!({}, input)
  const makeState = (): TerminalWorkbenchState => ({
    enabled: true,
    revision: 1,
    selectedId: 'reused',
    sessions: [
      { id: 'reused', title: 'Terminal 1', cwd: request.cwd, shell: 'pwsh.exe', status: 'running', createdAt: 1, outputBytes: 20, exitCode: null, error: null, canClose: true, execution: { id: 'new-execution', sourceKey: 'block', command: request.command, language: 'pwsh', sequence: 3 } },
      { id: 'created-later', title: 'Terminal 2', cwd: request.cwd, shell: 'pwsh.exe', status: 'running', createdAt: 2, outputBytes: 10, exitCode: null, error: null, canClose: true, execution: { id: 'old-execution', sourceKey: 'block', command: request.command, language: 'pwsh', sequence: 2 } },
    ],
  })

  let shutdown: () => Promise<void>

  beforeEach(() => {
    vi.clearAllMocks()
    electronHarness.resetIpcState()
    harness.assertHostPinnedMainFrame.mockReset()
    harness.terminalState = makeState()
    harness.terminalExecute.mockReset().mockResolvedValue(harness.terminalState)
    harness.terminalInput.mockReset().mockResolvedValue(undefined)
    harness.terminalSelected.mockReset().mockReturnValue('reused')
    harness.terminalBind.mockReset()
    for (const op of [harness.terminalCreate, harness.terminalResize, harness.terminalClose, harness.terminalRemove, harness.terminalReadOutput, harness.terminalDispose]) {
      op.mockReset()
    }
    shutdown = registerTerminalWorkbenchHandlers(() => null, { kind: 'development-origin', origin: 'http://localhost:5173' }).shutdown
  })

  it('waits for log closure on confirmed shutdown and enforces pinned frame and strict input narrowing', async () => {
    expect(harness.once.mock.calls.some(([name]) => name === 'before-quit')).toBe(false)
    let drained!: () => void
    harness.terminalDispose.mockReturnValueOnce(new Promise(resolve => { drained = () => resolve(undefined) }))
    let closed = false
    const closing = shutdown().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    drained()
    await closing
    expect(harness.terminalDispose).toHaveBeenCalledOnce()

    invoke('terminal-workbench:create', { cwd: 'F:\\project', columns: 80, rows: 24, leaseToken: 'forged', environment: { SECRET: 'forged' }, executablePath: 'other.exe' })
    expect(harness.terminalCreate).toHaveBeenCalledWith({ cwd: 'F:\\project', columns: 80, rows: 24 })
    expect(() => invoke('terminal-workbench:create', { columns: 32768, rows: 24 })).toThrow('terminal_size_invalid')
    expect(() => invoke('terminal-workbench:input', { id: 'terminal', data: {} })).toThrow('terminal_input_invalid')
    expect(() => invoke('terminal-workbench:read-output', { id: 'terminal', offset: -1 })).toThrow('terminal_output_offset_invalid')
    expect(() => invoke('terminal-workbench:remove', { id: '' })).toThrow('terminal_request_invalid')
    invoke('terminal-workbench:remove', { id: 'terminal', deleteLogs: true, executablePath: 'forged.exe' })
    expect(harness.terminalRemove).toHaveBeenCalledExactlyOnceWith('terminal')

    harness.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('untrusted_frame') })
    expect(() => invoke('terminal-workbench:create', { columns: 80, rows: 24 })).toThrow('untrusted_frame')
    expect(() => invoke('terminal-workbench:input', { id: 'terminal', data: 'whoami\r' })).toThrow('untrusted_frame')
    expect(() => invoke('terminal-workbench:remove', { id: 'terminal' })).toThrow('untrusted_frame')
    expect(() => invoke('terminal-workbench:execute', request)).toThrow('untrusted_frame')
  })

  it('defaults implicit runs to reuse, forwards execution identity for tagged input, and rejects malformed modes', async () => {
    expect(harness.terminalResolveMode!()).toBe('reuse')
    await invoke('terminal-workbench:execute', request)
    expect(harness.terminalSelected).toHaveBeenCalledWith('conversation')
    expect(harness.terminalExecute).toHaveBeenLastCalledWith({ ...request, mode: undefined, preferredTerminalId: 'reused' })
    expect(harness.terminalBind).toHaveBeenLastCalledWith('reused', 'conversation')
    await invoke('terminal-workbench:execute', { ...request, mode: 'new' })
    expect(harness.terminalExecute).toHaveBeenLastCalledWith({ ...request, mode: 'new', preferredTerminalId: 'reused' })

    await invoke('terminal-workbench:input', { id: 'reused', data: 'hello\r', executionId: 'new-execution' })
    expect(harness.terminalInput).toHaveBeenLastCalledWith('reused', 'hello\r', undefined, 'new-execution')
    await invoke('terminal-workbench:input', { id: 'reused', data: '\x03' })
    expect(harness.terminalInput).toHaveBeenLastCalledWith('reused', '\x03', undefined, undefined)

    harness.terminalExecute.mockClear()
    harness.terminalInput.mockClear()
    for (const mode of ['future', 1, null, {}]) {
      await expect(invoke('terminal-workbench:execute', { ...request, mode })).rejects.toThrow('terminal_request_invalid')
    }
    expect(harness.terminalExecute).not.toHaveBeenCalled()
    expect(() => invoke('terminal-workbench:input', { id: 'reused', data: 'hello', executionId: 1 })).toThrow('terminal_request_invalid')
    expect(harness.terminalInput).not.toHaveBeenCalled()
  })
})
