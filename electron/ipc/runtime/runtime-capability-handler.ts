// SPDX-License-Identifier: MPL-2.0
import { ensureBrowserControlPlugin } from '../../services/browser/browser-control-plugin'
import { ensureComputerUsePlugin } from '../../services/computer-use/computer-use-plugin'
import { ipcMain } from 'electron'
import type { BrowserWindow } from 'electron'
import {
  abortRuntimeCommandTask,
  backgroundRuntimeCommandTask,
  hardKillRuntimeCommandTask,
  writeRuntimeCommandTaskInput,
} from '../../services/tools/runtime-command/runtime-command-task-control'
import {
  listRuntimeCommandTasks,
  subscribeRuntimeCommandTaskUpdates,
} from '../../services/tools/runtime-command/runtime-command-task-registry'
import type {
  RuntimeCommandTaskControlInput,
  RuntimeCommandTaskListFilter,
} from '../../services/tools/runtime-command/runtime-command-task-contracts'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { RUNTIME_TOOL_CATALOG_CHANNEL } from '@shared/runtime/runtimeToolCatalog'
import {
  listRuntimeTaskNotifications,
  subscribeRuntimeTaskNotifications,
  type RuntimeTaskNotificationDrainFilter,
} from '../../services/tools/runtime-command/runtime-task-notification-queue'
import { projectRuntimeTaskNotificationForRenderer } from './runtime-task-notification-renderer-projection'
import { emitProtocolMessage } from '../../main/protocol-message-emitter'
import { subscribeRuntimeTurnCheckpointUpdates } from '../../services/harness/sessions/runtime-turn-checkpoint-store'
import { readRuntimeTodoList, updateRuntimeTodos } from '../../services/harness/long-tasks/runtime-todo-store'
import { readRuntimeVerificationPolicy, updateRuntimeVerificationPolicy } from '../../services/harness/long-tasks/runtime-quality-gate-store'
import {
  importLegacyRuntimeWorkflowRunRecordsOnce,
  mutateRuntimeWorkflowRunLedger,
  onRuntimeWorkflowRunLedgerCommitted,
  readRuntimeWorkflowRunLedger,
  upsertRuntimeWorkflowRunLedgerRecord,
} from '../../services/harness/long-tasks/runtime-workflow-run-ledger-store'
import {
  createRuntimeWorkflowRunService,
  type RuntimeWorkflowRunServiceStorePort,
} from '../../services/harness/long-tasks/runtime-workflow-run-service'
import { resolveSessionRuntimeAssembly } from '../../services/harness/agents/agent-runtime-assembly'
import {
  cancelProviderNeutralCommandTask,
  backgroundProviderNeutralCommandTask,
  clearProviderNeutralCommandTaskHistory,
  removeProviderNeutralCommandTaskHistory,
  listProviderNeutralCommandTasks,
  readProviderNeutralCommandTaskOutputPage,
  subscribeProviderNeutralCommandTaskUpdates,
} from '../../services/tools/runtime-command/provider-neutral-command-executor'
import { getSessionById } from '../../services/persistence/database/app-database'
import { WorkspaceRegistryService } from '../../services/workspace/registry/workspace-registry-service'
import {
  issueMainOwnedWorkspaceContext,
  resolveMainOwnedRegisteredWorkspace,
} from '../../services/workspace/files/workspace-filesystem-authority-composition'
import { releaseMainWorkspaceToolExecutionContext } from '../../services/sandbox/execution-context/tool-execution-context'
import { normalizeFilesystemPathForComparison } from '../../services/sandbox/filesystem/filesystem-path-normalization'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from './host-pinned-app-trust'
import { executeManualRuntimeCapabilitySelector } from './manual-runtime-capability-execution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import {
  RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL,
  RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL,
  RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL,
  RUNTIME_WORKFLOW_RUN_LEDGER_UPDATE_EVENT,
  RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
  parseRuntimeWorkflowRunCommand,
  parseRuntimeWorkflowRunCommandResult,
  parseRuntimeWorkflowRunLedgerReadRequest,
  parseRuntimeWorkflowRunLedgerUpdateEvent,
  type RuntimeWorkflowRunLedgerUpdateEvent,
} from '@shared/workflows/runtimeWorkflowRunProtocol'
import type { WorkflowRunLedgerRecord } from '@shared/workflows/workflowRunLedger'
import { projectHbsCoreChatRuntimeToolCatalog } from '../../services/harness/tool-bindings/chat-tool-catalog-projection'
import { ExpiringLruCache } from '../../services/persistence/expiring-lru-cache'

let unsubscribeRuntimeTaskNotificationBridge: (() => void) | null = null
let unsubscribeRuntimeCommandTaskBridge: (() => void) | null = null
let unsubscribeProviderNeutralCommandTaskBridge: (() => void) | null = null
let unsubscribeRuntimeCheckpointBridge: (() => void) | null = null
let unsubscribeRuntimeWorkflowRunLedgerBridge: (() => void) | null = null

const RUNTIME_COMMAND_TASK_LIST_CACHE_TTL_MS = 750

const runtimeCommandTaskListCache = new ExpiringLruCache<ReturnType<typeof listRuntimeCommandTasks>>({
  maxEntries: 64,
})
function clearRuntimeCommandTaskListCache() {
  runtimeCommandTaskListCache.clear()
}

function normalizeRuntimeCommandTaskListFilter(payload?: RuntimeCommandTaskListFilter): RuntimeCommandTaskListFilter {
  const filter: RuntimeCommandTaskListFilter = {
    limit: typeof payload?.limit === 'number' ? payload.limit : 50,
  }
  if (typeof payload?.sessionId === 'string') {
    filter.sessionId = payload.sessionId
  }
  if (typeof payload?.workspacePath === 'string') {
    filter.workspacePath = payload.workspacePath
  }
  return filter
}

function getRuntimeCommandTaskListCacheKey(filter: RuntimeCommandTaskListFilter) {
  return JSON.stringify({
    sessionId: filter.sessionId ?? null,
    workspacePath: filter.workspacePath ?? null,
    limit: filter.limit ?? 50,
  })
}

function getCachedRuntimeCommandTasks(filter: RuntimeCommandTaskListFilter) {
  const key = getRuntimeCommandTaskListCacheKey(filter)
  const cached = runtimeCommandTaskListCache.get(key)
  if (cached) return cached
  const result = listRuntimeCommandTasks(filter)
  runtimeCommandTaskListCache.set(key, result, RUNTIME_COMMAND_TASK_LIST_CACHE_TTL_MS)
  return result
}

export function shutdownRuntimeCapabilityHandlers() {
  unsubscribeRuntimeTaskNotificationBridge?.()
  unsubscribeRuntimeCommandTaskBridge?.()
  unsubscribeProviderNeutralCommandTaskBridge?.()
  unsubscribeRuntimeCheckpointBridge?.()
  unsubscribeRuntimeWorkflowRunLedgerBridge?.()
  unsubscribeRuntimeTaskNotificationBridge = null
  unsubscribeRuntimeCommandTaskBridge = null
  unsubscribeProviderNeutralCommandTaskBridge = null
  unsubscribeRuntimeCheckpointBridge = null
  unsubscribeRuntimeWorkflowRunLedgerBridge = null
  clearRuntimeCommandTaskListCache()
}

function normalizeProviderNeutralTaskUiString(value: unknown, maxLength: number) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  return normalized
    && normalized.length <= maxLength
    && !/[\u0000-\u001f\u007f]/u.test(normalized)
    ? normalized
    : ''
}

function resolveProviderNeutralTaskUiContext(payload?: {
  sessionId?: unknown
  workspacePath?: unknown
}, dependencies?: RuntimeCapabilityHandlerDependencies): ToolExecutionContext | null {
  const sessionId = normalizeProviderNeutralTaskUiString(payload?.sessionId, 512)
  const workspacePath = normalizeProviderNeutralTaskUiString(payload?.workspacePath, 32_767)
  if (!sessionId || !workspacePath || !dependencies?.sessionExists(sessionId)) return null
  try {
    const workspace = resolveMainOwnedRegisteredWorkspace(
      { loadWorkspaces: dependencies.loadWorkspaces },
      { folderPath: workspacePath },
    )
    return issueMainOwnedWorkspaceContext(
      { loadWorkspaces: dependencies.loadWorkspaces },
      {
        workspaceId: workspace.id,
        folderPath: workspace.path,
        accessMode: 'read-only',
        sessionId,
        actor: 'user',
        persistence: 'session',
      },
    )
  } catch {
    return null
  }
}

export interface RuntimeCapabilityHandlerDependencies {
  readonly loadWorkspaces: () => ReturnType<WorkspaceRegistryService['loadWorkspaces']>
  readonly sessionExists: (sessionId: string) => boolean
  readonly resolveCapabilityEntries?: (
    sessionId: string,
    canonicalWorkspacePath: string,
  ) => readonly RuntimeCapabilityEntry[] | null
}

function createRuntimeCapabilityHandlerDependencies(): RuntimeCapabilityHandlerDependencies {
  const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison })
  return Object.freeze({
    loadWorkspaces: () => registry.loadWorkspaces(),
    sessionExists: (sessionId: string) => Boolean(getSessionById(sessionId)),
  })
}

function normalizeString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneRuntimeWorkflowRunRecordForStore(
  record: Parameters<RuntimeWorkflowRunServiceStorePort['upsertRecord']>[1],
): WorkflowRunLedgerRecord {
  return {
    run: {
      ...record.run,
      metadata: structuredClone(record.run.metadata),
      artifactIds: [...record.run.artifactIds],
      ...(record.run.sandbox
        ? { sandbox: { allowedTools: [...record.run.sandbox.allowedTools] } }
        : {}),
      ...(record.run.recoveryPolicy
        ? { recoveryPolicy: structuredClone(record.run.recoveryPolicy) }
        : {}),
    },
    steps: record.steps.map((step) => ({
      ...step,
      inputRefs: [...step.inputRefs],
      outputArtifacts: [...step.outputArtifacts],
      checks: [...step.checks],
      ...(step.recoveryPolicy
        ? { recoveryPolicy: structuredClone(step.recoveryPolicy) }
        : {}),
    })),
  }
}

const RUNTIME_WORKFLOW_HOST_CAPABILITY_NAMES = Object.freeze([
  'list_files',
  'document.register_output',
] as const)

export function resolveRuntimeWorkflowCapabilityEntries(
  dependencies: Readonly<RuntimeCapabilityHandlerDependencies>,
  sessionId: string,
  workspacePath: string,
): readonly RuntimeCapabilityEntry[] | null {
  const entries = dependencies.resolveCapabilityEntries
    ? dependencies.resolveCapabilityEntries(sessionId, workspacePath)
    : resolveSessionRuntimeAssembly(sessionId, { workspacePath })?.capabilityEntries ?? null
  if (!entries) return null
  const resolved = [...entries]
  for (const name of RUNTIME_WORKFLOW_HOST_CAPABILITY_NAMES) {
    if (!resolved.some((entry) => entry.name === name)) {
      resolved.push(createBuiltinCapability(name))
    }
  }
  return Object.freeze(resolved)
}

export function registerRuntimeCapabilityHandlers(
  windowGetter?: () => BrowserWindow | null,
  hostPinnedAppLocation?: HostPinnedAppLocation,
  suppliedDependencies?: RuntimeCapabilityHandlerDependencies,
) {
  const dependencies = suppliedDependencies ?? createRuntimeCapabilityHandlerDependencies()
  unsubscribeRuntimeTaskNotificationBridge?.()
  unsubscribeRuntimeCommandTaskBridge?.()
  unsubscribeProviderNeutralCommandTaskBridge?.()
  unsubscribeRuntimeCheckpointBridge?.()
  unsubscribeRuntimeWorkflowRunLedgerBridge?.()
  unsubscribeRuntimeTaskNotificationBridge = subscribeRuntimeTaskNotifications((notification) => {
    const win = windowGetter?.() ?? null
    if (!win || win.isDestroyed()) {
      return
    }
    const projectedNotification = projectRuntimeTaskNotificationForRenderer(notification)
    emitProtocolMessage(win, {
      type: 'runtime_task_notification',
      ...projectedNotification,
    }, Date.parse(projectedNotification.createdAt) || Date.now())
  })
  unsubscribeRuntimeCommandTaskBridge = subscribeRuntimeCommandTaskUpdates((task) => {
    clearRuntimeCommandTaskListCache()
    const win = windowGetter?.() ?? null
    if (!win || win.isDestroyed()) {
      return
    }
    emitProtocolMessage(win, {
      type: 'runtime_command_task_update',
      task,
    })
  })
  unsubscribeRuntimeCheckpointBridge = subscribeRuntimeTurnCheckpointUpdates((payload) => {
    const win = windowGetter?.() ?? null
    if (!win || win.isDestroyed()) {
      return
    }
    emitProtocolMessage(win, {
      type: 'runtime_checkpoint_update',
      event: payload.event,
      checkpoint: payload.checkpoint,
      workspacePath: payload.workspacePath,
      checkpointPath: payload.checkpointPath,
      historyPath: payload.historyPath,
    }, Date.parse(payload.checkpoint.updatedAt) || Date.now())
  })

  ipcMain.handle('runtime-task-notifications:list', async (event, payload?: RuntimeTaskNotificationDrainFilter) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return listRuntimeTaskNotifications({
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
      workspacePath: typeof payload?.workspacePath === 'string' ? payload.workspacePath : undefined,
      includeLater: payload?.includeLater === true,
      limit: typeof payload?.limit === 'number' ? payload.limit : 20,
    }).map(projectRuntimeTaskNotificationForRenderer)
  })

  unsubscribeProviderNeutralCommandTaskBridge = subscribeProviderNeutralCommandTaskUpdates((update) => {
    const win = windowGetter?.() ?? null
    if (!win || win.isDestroyed()) {
      return
    }
    emitProtocolMessage(win, {
      type: 'provider_neutral_command_task_update',
      ...update,
    })
  })

  const runtimeWorkflowRunService = createRuntimeWorkflowRunService({
    store: Object.freeze({
      readSession: (sessionId) => readRuntimeWorkflowRunLedger(sessionId),
      upsertRecord: (sessionId, record, updatedAt) => {
        const result = upsertRuntimeWorkflowRunLedgerRecord({
          sessionId,
          record: cloneRuntimeWorkflowRunRecordForStore(record),
          updatedAt,
        })
        if (!result) throw new Error('runtime_workflow_run_ledger_upsert_failed')
      },
      mutate: (sessionId, mutation, updatedAt) => {
        const result = mutateRuntimeWorkflowRunLedger({
          sessionId,
          mutation,
          updatedAt,
        })
        if (!result) throw new Error('runtime_workflow_run_ledger_mutation_failed')
      },
      importLegacyRecordsOnce: (sessionId, records, importedAt) => {
        const result = importLegacyRuntimeWorkflowRunRecordsOnce({
          sessionId,
          records: records.map(cloneRuntimeWorkflowRunRecordForStore),
          importedAt,
        })
        if (!result) throw new Error('runtime_workflow_run_legacy_import_failed')
        return {
          importedRunCount: result.importedRunCount,
          skippedRunCount: result.skippedRunCount,
        }
      },
    } satisfies RuntimeWorkflowRunServiceStorePort),
    sessionExists: dependencies.sessionExists,
    resolveCapabilities: (sessionId, workspacePath) => (
      resolveRuntimeWorkflowCapabilityEntries(dependencies, sessionId, workspacePath)
    ),
    dispatchCapability: async (request) => await executeManualRuntimeCapabilitySelector({
      capabilityId: request.capability.id,
      ...(request.args === undefined ? {} : { args: request.args }),
      sessionId: request.sessionId ?? '',
      workspacePath: request.workspacePath ?? null,
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    }, {
      ...dependencies,
      resolveCapabilityEntries: (sessionId, workspacePath) => (
        resolveRuntimeWorkflowCapabilityEntries(dependencies, sessionId, workspacePath)
      ),
    }),
    normalizeWorkspacePath: normalizeFilesystemPathForComparison,
  })

  unsubscribeRuntimeWorkflowRunLedgerBridge = onRuntimeWorkflowRunLedgerCommitted((update) => {
    const win = windowGetter?.() ?? null
    if (!win || win.isDestroyed()) return
    const event: RuntimeWorkflowRunLedgerUpdateEvent = {
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      event: RUNTIME_WORKFLOW_RUN_LEDGER_UPDATE_EVENT,
      sessionId: update.sessionId,
      updatedAtMs: update.updatedAt,
    }
    const parsed = parseRuntimeWorkflowRunLedgerUpdateEvent(event)
    if (parsed) win.webContents.send(RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL, parsed)
  })

  ipcMain.handle(RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL, async (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const request = parseRuntimeWorkflowRunLedgerReadRequest(payload)
    return request ? await runtimeWorkflowRunService.readLedger(request.sessionId) : null
  })

  ipcMain.handle(RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL, async (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const command = parseRuntimeWorkflowRunCommand(payload)
    if (!command) throw new Error('invalid_runtime_workflow_run_command')
    const result = parseRuntimeWorkflowRunCommandResult(
      await runtimeWorkflowRunService.execute(command),
    )
    if (!result || result.command !== command.command || result.requestId !== command.requestId) {
      throw new Error('invalid_runtime_workflow_run_command_result')
    }
    return result
  })

  ipcMain.handle(RUNTIME_TOOL_CATALOG_CHANNEL, async (event) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    await ensureBrowserControlPlugin()
    await ensureComputerUsePlugin()
    return projectHbsCoreChatRuntimeToolCatalog()
  })

  ipcMain.handle('runtime-todos:get', async (event, payload?: {
    sessionId?: string
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (!sessionId) {
      return null
    }
    return readRuntimeTodoList(sessionId)
  })

  ipcMain.handle('runtime-todos:update', async (event, payload?: {
    sessionId?: string
    todos?: unknown
    items?: unknown
    explanation?: unknown
    title?: unknown
    activeItemId?: unknown
    merge?: unknown
    source?: unknown
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!payload) {
      return { ok: false, error: 'invalid_runtime_todo_payload' }
    }
    return updateRuntimeTodos({
      ...payload,
      source: typeof payload.source === 'string' ? payload.source : 'renderer_runtime_todos',
    })
  })

  ipcMain.handle('runtime-quality-gate:get', async (event, payload?: {
    sessionId?: string
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (!sessionId) {
      return null
    }
    return readRuntimeVerificationPolicy(sessionId)
  })

  ipcMain.handle('runtime-quality-gate:update', async (event, payload?: {
    sessionId?: string
    touchedFiles?: unknown
    taskType?: unknown
    source?: unknown
    workspacePath?: unknown
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!payload) {
      return { ok: false, error: 'invalid_runtime_quality_gate_payload' }
    }
    return updateRuntimeVerificationPolicy({
      ...payload,
      source: typeof payload.source === 'string' ? payload.source : 'renderer_runtime_quality_gate',
    })
  })

  ipcMain.handle('runtime-command-tasks:list', async (event, payload?: RuntimeCommandTaskListFilter) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return getCachedRuntimeCommandTasks(normalizeRuntimeCommandTaskListFilter(payload))
  })

  ipcMain.handle('provider-neutral-command-tasks:list', async (event, payload?: {
    sessionId?: string
    workspacePath?: string
    limit?: number
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const context = resolveProviderNeutralTaskUiContext(payload, dependencies)
    if (!context?.sessionId || !context.workspaceRoot) {
      return []
    }
    try {
      return listProviderNeutralCommandTasks({
        sessionId: context.sessionId,
        workspacePath: context.workspaceRoot,
        limit: typeof payload?.limit === 'number' ? payload.limit : 50,
      })
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
  })

  ipcMain.handle('provider-neutral-command-tasks:output', async (event, payload?: {
    sessionId?: unknown
    workspacePath?: unknown
    taskId?: unknown
    afterOffset?: unknown
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const context = resolveProviderNeutralTaskUiContext(payload, dependencies)
    if (!context) {
      return { ok: false, reasonCode: 'invalid_task_scope' as const }
    }
    try {
      return await readProviderNeutralCommandTaskOutputPage(context, {
        taskId: normalizeProviderNeutralTaskUiString(payload?.taskId, 128),
        afterOffset: payload?.afterOffset === undefined
          ? 0
          : typeof payload.afterOffset === 'number' ? payload.afterOffset : Number.NaN,
      })
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
  })

  ipcMain.handle('provider-neutral-command-tasks:cancel', async (event, payload?: {
    sessionId?: unknown
    workspacePath?: unknown
    taskId?: unknown
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const context = resolveProviderNeutralTaskUiContext(payload, dependencies)
    if (!context) {
      return { ok: false, reasonCode: 'invalid_task_scope' as const }
    }
    try {
      return await cancelProviderNeutralCommandTask(context, {
        taskId: normalizeProviderNeutralTaskUiString(payload?.taskId, 128),
      })
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
  })

  ipcMain.handle('provider-neutral-command-tasks:background', async (event, payload?: {
    sessionId?: unknown
    workspacePath?: unknown
    taskId?: unknown
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const context = resolveProviderNeutralTaskUiContext(payload, dependencies)
    if (!context) {
      return { ok: false, reasonCode: 'invalid_task_scope' as const }
    }
    try {
      return await backgroundProviderNeutralCommandTask(context, {
        taskId: normalizeProviderNeutralTaskUiString(payload?.taskId, 128),
      })
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
  })

  ipcMain.handle('provider-neutral-command-tasks:remove-history', async (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, reasonCode: 'invalid_task_scope' }
    const input = payload as Record<string, unknown>
    const context = resolveProviderNeutralTaskUiContext(input, dependencies)
    if (!context) return { ok: false, reasonCode: 'invalid_task_scope' }
    try {
      if (!Array.isArray(input.taskIds) || !input.taskIds.every((id): id is string => typeof id === 'string')) return { ok: false, reasonCode: 'invalid_task_id' }
      return await removeProviderNeutralCommandTaskHistory(context, input.taskIds)
    } finally { releaseMainWorkspaceToolExecutionContext(context) }
  })

  ipcMain.handle('provider-neutral-command-tasks:clear', async (event, payload?: {
    sessionId?: unknown
    workspacePath?: unknown
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const context = resolveProviderNeutralTaskUiContext(payload, dependencies)
    if (!context) {
      return { ok: false, reasonCode: 'invalid_task_scope' as const }
    }
    try {
      return await clearProviderNeutralCommandTaskHistory(context)
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
  })

  ipcMain.handle('runtime-command-tasks:abort', async (event, payload?: RuntimeCommandTaskControlInput) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const result = abortRuntimeCommandTask({
      taskId: typeof payload?.taskId === 'string' ? payload.taskId : '',
      reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
    })
    clearRuntimeCommandTaskListCache()
    return result
  })

  ipcMain.handle('runtime-command-tasks:kill', async (event, payload?: RuntimeCommandTaskControlInput) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const result = hardKillRuntimeCommandTask({
      taskId: typeof payload?.taskId === 'string' ? payload.taskId : '',
      reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
    })
    clearRuntimeCommandTaskListCache()
    return result
  })

  ipcMain.handle('runtime-command-tasks:write-input', async (event, payload?: {
    taskId?: unknown
    sessionId?: unknown
    workspacePath?: unknown
    input?: unknown
    appendNewline?: unknown
    reason?: unknown
  }) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const context = resolveProviderNeutralTaskUiContext(payload, dependencies)
    if (!context?.sessionId || !context.workspaceRoot) {
      return { ok: false, status: 'not_found' as const, message: 'Runtime command task scope is invalid.' }
    }
    try {
      return await writeRuntimeCommandTaskInput({
        taskId: normalizeProviderNeutralTaskUiString(payload?.taskId, 128),
        sessionId: context.sessionId,
        workspacePath: context.workspaceRoot,
        input: typeof payload?.input === 'string' ? payload.input : '',
        appendNewline: payload?.appendNewline !== false,
        reason: normalizeProviderNeutralTaskUiString(payload?.reason, 1_024) || undefined,
      })
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
  })

  ipcMain.handle('runtime-command-tasks:background', async (event, payload?: RuntimeCommandTaskControlInput) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const context = resolveProviderNeutralTaskUiContext(payload, dependencies)
    if (!context?.sessionId || !context.workspaceRoot) {
      return { ok: false, status: 'not_found' as const, message: 'Runtime command task scope is invalid.' }
    }
    try {
      return await backgroundRuntimeCommandTask({
        taskId: normalizeProviderNeutralTaskUiString(payload?.taskId, 128),
        sessionId: context.sessionId,
        workspacePath: context.workspaceRoot,
        reason: normalizeProviderNeutralTaskUiString(payload?.reason, 1_024) || undefined,
      })
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
  })

  ipcMain.handle('runtime:execute-capability', async (event, payload?: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return await executeManualRuntimeCapabilitySelector(payload, dependencies)
  })
}
