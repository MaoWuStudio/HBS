// SPDX-License-Identifier: MPL-2.0

import type * as Electron from 'electron'
import { IPC_CACHE_TTL_MS, type PreloadBridgeContext } from './preload-ipc-cache'
import { PERMISSION_APPROVAL_SETTINGS_GET, PERMISSION_APPROVAL_SETTINGS_UPDATE, type PermissionApprovalSettingsResult, type UpdatePermissionApprovalSettingsInput } from '@shared/permissions/permissionApprovalSettings'
import { WINDOWS_COMMAND_ISOLATION_CHANNEL, WINDOWS_COMMAND_ISOLATION_ACTION_CHANNEL, WINDOWS_COMMAND_ISOLATION_CHANGED_CHANNEL, projectWindowsCommandIsolationState, type WindowsCommandIsolationScope, type WindowsCommandIsolationReadResult, type WindowsCommandIsolationState } from '@shared/permissions/windowsCommandIsolation'
import { APPROVAL_REVIEW_READ_CHANNEL, APPROVAL_REVIEW_CHANGED_CHANNEL, projectHbsApprovalReviewEvent, type HbsApprovalReviewEvent } from '@shared/permissions/approvalReview'
import { HBS_FULL_ACCESS_CONFIRMATION_GRANT_GET_CHANNEL, HBS_FULL_ACCESS_CONFIRMATION_GRANT_REVOKE_CHANNEL, type HbsFullAccessConfirmationGrantReadResult } from '@shared/permissions/permissionConfirmation'
import type { RuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { RUNTIME_CONTEXT_DEFAULTS_CHANNEL, type RuntimeContextDefaults } from '@shared/runtime/runtimeContextDefaults'
import { projectManualRuntimeCapabilityExecutionSelector, type RuntimeCapabilityExecutionRequest, type RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import { RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL, RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL, RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL, parseRuntimeWorkflowRunCommand, parseRuntimeWorkflowRunCommandResult, parseRuntimeWorkflowRunLedgerReadRequest, parseRuntimeWorkflowRunLedgerUpdateEvent, type RuntimeWorkflowRunCommand, type RuntimeWorkflowRunCommandResult, type RuntimeWorkflowRunLedgerReadRequest, type RuntimeWorkflowRunLedgerUpdateEvent } from '@shared/workflows/runtimeWorkflowRunProtocol'
import { HBS_PERMISSION_PROFILE_CHANGE_CHANNEL, HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL, HBS_PERMISSION_PROFILE_DEFAULT_SET_CHANNEL, HBS_PERMISSION_PROFILE_DEFAULT_CHANGED_CHANNEL, HBS_PERMISSION_PROFILE_GET_CHANNEL, HBS_WORKSPACE_ROOT_SELECTION_CHANGE_CHANNEL, type HbsSessionWorkspaceRootSelectionChangeResult, type HbsSessionPermissionProfileChangeResult, type HbsSessionPermissionProfileReadResult, type HbsDefaultPermissionProfileReadResult, type GetHbsDefaultPermissionProfileInput, type SetHbsDefaultPermissionProfileInput, type SetHbsDefaultPermissionProfileResult, type GetHbsSessionPermissionProfileInput, type RequestHbsSessionPermissionProfileChangeInput, type RequestHbsSessionWorkspaceRootSelectionChangeInput } from '@shared/permissions/permissionProfiles'
import { IMAGE_TRANSFER_PERMISSIONS, readImageTransferPermission, HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, HBS_TOOL_APPROVAL_RESOLVED_CHANNEL, HBS_TOOL_APPROVAL_RESPOND_CHANNEL, type HbsToolApprovalRequestedEvent, type HbsToolApprovalResolvedEvent, type RespondHbsToolApprovalInput, type RespondHbsToolApprovalResult } from '@shared/permissions/toolApprovals'
import { HBS_PERMISSION_REQUEST_HOOK_COMPLETED_CHANNEL, type HbsPermissionRequestHookCompletedEvent } from '@shared/permissions/permissionRequestHookEvents'
import type { RuntimeTaskNotification, RuntimeTaskNotificationDrainFilter } from '../services/tools/runtime-command/runtime-task-notification-queue'
import type { RuntimeCommandTaskControlInput, RuntimeCommandTaskControlResult, RuntimeCommandTaskListFilter, RuntimeCommandTaskSnapshot, RuntimeCommandTaskWriteInput } from '../services/tools/runtime-command/runtime-command-task-contracts'
import type { ProviderNeutralCommandTaskHistoryClearResult, ProviderNeutralCommandTaskUiBackgroundResult, ProviderNeutralCommandTaskUiCancelResult, ProviderNeutralCommandTaskLifecycleSnapshot, ProviderNeutralCommandTaskUiOutputPageResult } from '@shared/runtime/runtimeCommandTask'
import type { RuntimeContextAuditExecutionHistoryScope, RuntimeContextAuditExecutionRecord } from '@shared/runtime/runtimeContextAudit'
import type { RuntimeEventLedgerDenialListInput, RuntimeEventLedgerDenialListResult, RuntimeEventLedgerListInput, RuntimeEventLedgerListResult, RuntimeEventLedgerSyncInput, RuntimeEventLedgerSyncResult, RuntimeStorageLineageListInput, RuntimeStorageLineageListResult } from '@shared/runtime/runtimeEventLedger'
import type { RuntimePublicNpmjsReleaseGovernanceActionInput, RuntimePublicNpmjsReleaseGovernanceActionResult, RuntimePublicNpmjsRevocationOperationActionInput, RuntimePublicNpmjsRevocationOperationActionResult, RuntimeRecoveryCardActionInput, RuntimeRecoveryCardActionResult } from '@shared/runtime/runtimeGovernanceActions'
import type { RuntimeGovernancePanelRequest, RuntimeGovernancePanelResult } from '@shared/runtime/governance/runtimeGovernancePanelProjection'
import { RUNTIME_TOOL_CATALOG_CHANNEL, type RuntimeToolCatalogProjection } from '@shared/runtime/runtimeToolCatalog'

export function createRuntimePreloadApi({ ipcRenderer, cachedInvoke, clearCachedInvokes }: PreloadBridgeContext) {
  return {
    getRuntimeContextPolicy: (): Promise<RuntimeContextPolicy> =>
    ipcRenderer.invoke('config:runtime-context-policy:get'),
    getRuntimeContextDefaults: (): Promise<RuntimeContextDefaults> =>
    ipcRenderer.invoke(RUNTIME_CONTEXT_DEFAULTS_CHANNEL),
    setRuntimeContextPolicy: (policy: RuntimeContextPolicy): Promise<RuntimeContextPolicy> =>
    ipcRenderer.invoke('config:runtime-context-policy:set', policy),
    executeCapability: (params: RuntimeCapabilityExecutionRequest): Promise<RuntimeCapabilityExecutionResult> =>
    ipcRenderer.invoke(
      'runtime:execute-capability',
      projectManualRuntimeCapabilityExecutionSelector(params),
    ),
    getRuntimeToolCatalog: (): Promise<RuntimeToolCatalogProjection> =>
    cachedInvoke(RUNTIME_TOOL_CATALOG_CHANNEL, IPC_CACHE_TTL_MS.runtimeCapabilityCatalog),
    listRuntimeTaskNotifications: (params?: RuntimeTaskNotificationDrainFilter): Promise<RuntimeTaskNotification[]> =>
    cachedInvoke('runtime-task-notifications:list', IPC_CACHE_TTL_MS.runtimeTaskNotifications, params),
    commandRuntimeWorkflowRun: async (
    input: RuntimeWorkflowRunCommand,
  ): Promise<RuntimeWorkflowRunCommandResult> => {
    const command = parseRuntimeWorkflowRunCommand(input)
    if (!command) throw new Error('invalid_runtime_workflow_run_command')
    const result = parseRuntimeWorkflowRunCommandResult(
      await ipcRenderer.invoke(RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL, command),
    )
    if (!result || result.command !== command.command || result.requestId !== command.requestId) {
      throw new Error('invalid_runtime_workflow_run_command_result')
    }
    return result
  },
    getRuntimeWorkflowRunLedger: async (
    input: RuntimeWorkflowRunLedgerReadRequest,
  ): Promise<unknown> => {
    const request = parseRuntimeWorkflowRunLedgerReadRequest(input)
    if (!request) throw new Error('invalid_runtime_workflow_run_ledger_read_request')
    return await ipcRenderer.invoke(RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL, request)
  },
    onRuntimeWorkflowRunLedgerUpdated: (
    callback: (event: RuntimeWorkflowRunLedgerUpdateEvent) => void,
  ) => {
    const handler = (_event: Electron.IpcRendererEvent, rawEvent: unknown) => {
      const event = parseRuntimeWorkflowRunLedgerUpdateEvent(rawEvent)
      if (event) callback(event)
    }
    ipcRenderer.on(RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL, handler)
  },
    getRuntimeTodoList: (params: {
    sessionId: string
  }): Promise<unknown> =>
    cachedInvoke('runtime-todos:get', IPC_CACHE_TTL_MS.runtimeTodos, params),
    updateRuntimeTodos: (params: {
    sessionId: string
    todos?: unknown
    items?: unknown
    explanation?: unknown
    title?: unknown
    activeItemId?: unknown
    merge?: unknown
    source?: unknown
  }): Promise<{ ok: boolean; error?: string; todoList?: unknown; summary?: unknown }> =>
    (ipcRenderer.invoke('runtime-todos:update', params) as Promise<{ ok: boolean; error?: string; todoList?: unknown; summary?: unknown }>).then((result) => {
      clearCachedInvokes('runtime-todos:get')
      return result
    }),
    getRuntimeQualityGate: (params: {
    sessionId: string
  }): Promise<unknown> =>
    cachedInvoke('runtime-quality-gate:get', IPC_CACHE_TTL_MS.runtimeQualityGate, params),
    updateRuntimeQualityGate: (params: {
    sessionId: string
    touchedFiles?: unknown
    taskType?: unknown
    source?: unknown
    workspacePath?: unknown
  }): Promise<{ ok: boolean; error?: string; policy?: unknown; summary?: unknown }> =>
    (ipcRenderer.invoke('runtime-quality-gate:update', params) as Promise<{ ok: boolean; error?: string; policy?: unknown; summary?: unknown }>).then((result) => {
      clearCachedInvokes('runtime-quality-gate:get')
      return result
    }),
    listRuntimeCommandTasks: (params?: RuntimeCommandTaskListFilter): Promise<RuntimeCommandTaskSnapshot[]> =>
    cachedInvoke('runtime-command-tasks:list', IPC_CACHE_TTL_MS.runtimeCommandTasks, params),
    listProviderNeutralCommandTasks: (params: {
    sessionId: string
    workspacePath: string
    limit?: number
  }): Promise<readonly Readonly<ProviderNeutralCommandTaskLifecycleSnapshot>[]> =>
    cachedInvoke(
      'provider-neutral-command-tasks:list',
      IPC_CACHE_TTL_MS.runtimeCommandTasks,
      params,
    ),
    readProviderNeutralCommandTaskOutput: (params: {
    sessionId: string
    workspacePath: string
    taskId: string
    afterOffset?: number
  }): Promise<ProviderNeutralCommandTaskUiOutputPageResult | {
    ok: false
    reasonCode: 'invalid_task_scope'
  }> => ipcRenderer.invoke('provider-neutral-command-tasks:output', params),
    backgroundProviderNeutralCommandTask: (params: {
    sessionId: string
    workspacePath: string
    taskId: string
  }): Promise<ProviderNeutralCommandTaskUiBackgroundResult | {
    ok: false
    reasonCode: 'invalid_task_scope'
  }> => (ipcRenderer.invoke('provider-neutral-command-tasks:background', params) as Promise<
    ProviderNeutralCommandTaskUiBackgroundResult | {
      ok: false
      reasonCode: 'invalid_task_scope'
    }
  >).then((result) => {
    clearCachedInvokes('provider-neutral-command-tasks:list')
    return result
  }),
    cancelProviderNeutralCommandTask: (params: {
    sessionId: string
    workspacePath: string
    taskId: string
  }): Promise<ProviderNeutralCommandTaskUiCancelResult | {
    ok: false
    reasonCode: 'invalid_task_scope'
  }> => (ipcRenderer.invoke('provider-neutral-command-tasks:cancel', params) as Promise<
    ProviderNeutralCommandTaskUiCancelResult | {
      ok: false
      reasonCode: 'invalid_task_scope'
    }
  >).then((result) => {
    clearCachedInvokes('provider-neutral-command-tasks:list')
    return result
  }),
    removeProviderNeutralCommandTaskHistory: (params: { sessionId: string; workspacePath: string; taskIds: readonly string[] }): Promise<import('@shared/runtime/runtimeCommandTask').ProviderNeutralCommandTaskHistoryRemoveResult> =>
    (ipcRenderer.invoke('provider-neutral-command-tasks:remove-history', params) as Promise<import('@shared/runtime/runtimeCommandTask').ProviderNeutralCommandTaskHistoryRemoveResult>).then((result) => {
      clearCachedInvokes('provider-neutral-command-tasks:list')
      return result
    }),
    clearProviderNeutralCommandTaskHistory: (params: {
    sessionId: string
    workspacePath: string
  }): Promise<ProviderNeutralCommandTaskHistoryClearResult | {
    ok: false
    reasonCode: 'invalid_task_scope'
  }> => (ipcRenderer.invoke('provider-neutral-command-tasks:clear', params) as Promise<
    ProviderNeutralCommandTaskHistoryClearResult | {
      ok: false
      reasonCode: 'invalid_task_scope'
    }
  >).then((result) => {
    clearCachedInvokes('provider-neutral-command-tasks:list')
    return result
  }),
    abortRuntimeCommandTask: (params: RuntimeCommandTaskControlInput): Promise<RuntimeCommandTaskControlResult> =>
    (ipcRenderer.invoke('runtime-command-tasks:abort', params) as Promise<RuntimeCommandTaskControlResult>).then((result) => {
      clearCachedInvokes('runtime-command-tasks:list')
      return result
    }),
    hardKillRuntimeCommandTask: (params: RuntimeCommandTaskControlInput): Promise<RuntimeCommandTaskControlResult> =>
    (ipcRenderer.invoke('runtime-command-tasks:kill', params) as Promise<RuntimeCommandTaskControlResult>).then((result) => {
      clearCachedInvokes('runtime-command-tasks:list')
      return result
    }),
    writeRuntimeCommandTaskInput: (params: RuntimeCommandTaskWriteInput): Promise<RuntimeCommandTaskControlResult> =>
    (ipcRenderer.invoke('runtime-command-tasks:write-input', params) as Promise<RuntimeCommandTaskControlResult>).then((result) => {
      clearCachedInvokes('runtime-command-tasks:list')
      return result
    }),
    backgroundRuntimeCommandTask: (params: RuntimeCommandTaskControlInput): Promise<RuntimeCommandTaskControlResult> =>
    (ipcRenderer.invoke('runtime-command-tasks:background', params) as Promise<RuntimeCommandTaskControlResult>).then((result) => {
      clearCachedInvokes('runtime-command-tasks:list')
      return result
    }),
    readRuntimeContextAuditExecutionHistory: (params: {
    scope: RuntimeContextAuditExecutionHistoryScope
    limit?: number
  }): Promise<any> =>
    ipcRenderer.invoke('runtime-context-audit:execution-history:list', params),
    appendRuntimeContextAuditExecutionHistory: (params: {
    scope: RuntimeContextAuditExecutionHistoryScope
    record: RuntimeContextAuditExecutionRecord
    limit?: number
    now?: Date | number | string
  }): Promise<any> =>
    ipcRenderer.invoke('runtime-context-audit:execution-history:append', params),
    listRuntimeEventLedger: (params?: RuntimeEventLedgerListInput): Promise<RuntimeEventLedgerListResult & { ok: boolean; error?: string }> =>
    cachedInvoke('runtime-event-ledger:list', IPC_CACHE_TTL_MS.runtimeEventLedger, params ?? {}) as Promise<RuntimeEventLedgerListResult & { ok: boolean; error?: string }>,
    syncRuntimeEventLedgerSession: (params: RuntimeEventLedgerSyncInput): Promise<RuntimeEventLedgerSyncResult & { ok: boolean; error?: string }> =>
    (ipcRenderer.invoke('runtime-event-ledger:sync-session', params) as Promise<RuntimeEventLedgerSyncResult & { ok: boolean; error?: string }>).then((result) => {
      clearCachedInvokes('runtime-event-ledger:list')
      clearCachedInvokes('runtime-event-ledger:denials:list')
      clearCachedInvokes('runtime-event-ledger:storage-lineage:list')
      clearCachedInvokes('runtime-governance-panel:get')
      return result
    }),
    listRuntimeEventLedgerDenials: (params?: RuntimeEventLedgerDenialListInput): Promise<RuntimeEventLedgerDenialListResult & { ok: boolean; error?: string }> =>
    cachedInvoke('runtime-event-ledger:denials:list', IPC_CACHE_TTL_MS.runtimeEventLedger, params ?? {}) as Promise<RuntimeEventLedgerDenialListResult & { ok: boolean; error?: string }>,
    listStorageLineage: (params?: RuntimeStorageLineageListInput): Promise<RuntimeStorageLineageListResult & { ok: boolean; error?: string }> =>
    cachedInvoke('runtime-event-ledger:storage-lineage:list', IPC_CACHE_TTL_MS.runtimeEventLedger, params ?? {}) as Promise<RuntimeStorageLineageListResult & { ok: boolean; error?: string }>,
    getRuntimeGovernancePanel: (params?: RuntimeGovernancePanelRequest): Promise<RuntimeGovernancePanelResult> =>
    cachedInvoke('runtime-governance-panel:get', IPC_CACHE_TTL_MS.runtimeGovernancePanel, params ?? {}) as Promise<RuntimeGovernancePanelResult>,
    requestRuntimeRecoveryCardAction: (params: RuntimeRecoveryCardActionInput): Promise<RuntimeRecoveryCardActionResult & { error?: string }> =>
    (ipcRenderer.invoke('runtime-event-ledger:recovery-card:action', params) as Promise<RuntimeRecoveryCardActionResult & { error?: string }>).then((result) => {
      clearCachedInvokes('runtime-event-ledger:list')
      clearCachedInvokes('runtime-event-ledger:storage-lineage:list')
      clearCachedInvokes('runtime-governance-panel:get')
      return result
    }),
    requestRuntimePublicNpmjsReleaseGovernanceAction: (
    params: RuntimePublicNpmjsReleaseGovernanceActionInput,
  ): Promise<RuntimePublicNpmjsReleaseGovernanceActionResult & { error?: string }> =>
    (
      ipcRenderer.invoke(
        'runtime-event-ledger:public-npmjs-release-governance:action',
        params,
      ) as Promise<RuntimePublicNpmjsReleaseGovernanceActionResult & { error?: string }>
    ).then((result) => {
      clearCachedInvokes('runtime-event-ledger:list')
      clearCachedInvokes('runtime-event-ledger:storage-lineage:list')
      clearCachedInvokes('runtime-governance-panel:get')
      return result
    }),
    requestRuntimePublicNpmjsRevocationOperationAction: (
    params: RuntimePublicNpmjsRevocationOperationActionInput,
  ): Promise<RuntimePublicNpmjsRevocationOperationActionResult & { error?: string }> =>
    (
      ipcRenderer.invoke(
        'runtime-event-ledger:public-npmjs-revocation-operation:action',
        params,
      ) as Promise<RuntimePublicNpmjsRevocationOperationActionResult & { error?: string }>
    ).then((result) => {
      clearCachedInvokes('runtime-event-ledger:list')
      clearCachedInvokes('runtime-event-ledger:storage-lineage:list')
      clearCachedInvokes('runtime-governance-panel:get')
      return result
    }),
    getHbsDefaultPermissionProfile: (
    input: GetHbsDefaultPermissionProfileInput,
  ): Promise<HbsDefaultPermissionProfileReadResult> =>
    ipcRenderer.invoke(HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL, input),
    imageTransferPermissions: async (input: { sessionId: string } & ({ action: 'list' } | { action: 'revoke'; id: string })) => {
      const rows: unknown = await ipcRenderer.invoke(IMAGE_TRANSFER_PERMISSIONS, input)
      if (!Array.isArray(rows)) throw new Error('invalid_image_permissions')
      return rows.map((row: unknown) => {
        const grant = readImageTransferPermission(row)
        if (!grant) throw new Error('invalid_image_permission')
        return grant
      })
    },
    readPermissionApprovalSettings: (input: { workspaceId?: string }): Promise<PermissionApprovalSettingsResult> => ipcRenderer.invoke(PERMISSION_APPROVAL_SETTINGS_GET, input),
    updatePermissionApprovalSettings: (input: UpdatePermissionApprovalSettingsInput): Promise<PermissionApprovalSettingsResult> => ipcRenderer.invoke(PERMISSION_APPROVAL_SETTINGS_UPDATE, input),
    setHbsDefaultPermissionProfile: (input: SetHbsDefaultPermissionProfileInput): Promise<SetHbsDefaultPermissionProfileResult> =>
    ipcRenderer.invoke(HBS_PERMISSION_PROFILE_DEFAULT_SET_CHANNEL, input),
    getWindowsCommandIsolationState: (scope: WindowsCommandIsolationScope): Promise<WindowsCommandIsolationReadResult> => ipcRenderer.invoke(WINDOWS_COMMAND_ISOLATION_CHANNEL, scope),
    runWindowsCommandIsolationAction: (scope: WindowsCommandIsolationScope, action: 'retry'): Promise<WindowsCommandIsolationReadResult> => ipcRenderer.invoke(WINDOWS_COMMAND_ISOLATION_ACTION_CHANNEL, { scope, action }),
    onWindowsCommandIsolationChanged: (listener: (state: WindowsCommandIsolationState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => { const state = projectWindowsCommandIsolationState(value); if (state) listener(state) }
    ipcRenderer.on(WINDOWS_COMMAND_ISOLATION_CHANGED_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(WINDOWS_COMMAND_ISOLATION_CHANGED_CHANNEL, handler) }
  },
    getApprovalReviews: async (sessionId: string): Promise<readonly HbsApprovalReviewEvent[]> => {
    const result: unknown = await ipcRenderer.invoke(APPROVAL_REVIEW_READ_CHANNEL, { sessionId })
    return Array.isArray(result) ? result.flatMap(value => { const event = projectHbsApprovalReviewEvent(value); return event ? [event] : [] }) : []
  },
    onApprovalReviewChanged: (listener: (event: HbsApprovalReviewEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => { const event = projectHbsApprovalReviewEvent(value); if (event) listener(event) }
    ipcRenderer.on(APPROVAL_REVIEW_CHANGED_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(APPROVAL_REVIEW_CHANGED_CHANNEL, handler) }
  },
    onHbsDefaultPermissionProfileChanged: (listener: (scope: GetHbsDefaultPermissionProfileInput) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, scope: GetHbsDefaultPermissionProfileInput) => listener(scope)
    ipcRenderer.on(HBS_PERMISSION_PROFILE_DEFAULT_CHANGED_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(HBS_PERMISSION_PROFILE_DEFAULT_CHANGED_CHANNEL, handler) }
  },
    getHbsSessionPermissionProfile: (
    input: GetHbsSessionPermissionProfileInput,
  ): Promise<HbsSessionPermissionProfileReadResult> =>
    ipcRenderer.invoke(HBS_PERMISSION_PROFILE_GET_CHANNEL, input),
    requestHbsSessionPermissionProfileChange: (
    input: RequestHbsSessionPermissionProfileChangeInput,
  ): Promise<HbsSessionPermissionProfileChangeResult> =>
    ipcRenderer.invoke(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL, input),
    requestHbsSessionWorkspaceRootSelectionChange: (
    input: RequestHbsSessionWorkspaceRootSelectionChangeInput,
  ): Promise<HbsSessionWorkspaceRootSelectionChangeResult> =>
    ipcRenderer.invoke(HBS_WORKSPACE_ROOT_SELECTION_CHANGE_CHANNEL, input),
    getHbsFullAccessConfirmationGrant: (): Promise<HbsFullAccessConfirmationGrantReadResult> =>
    ipcRenderer.invoke(HBS_FULL_ACCESS_CONFIRMATION_GRANT_GET_CHANNEL),
    revokeHbsFullAccessConfirmationGrant: (): Promise<HbsFullAccessConfirmationGrantReadResult> =>
    ipcRenderer.invoke(HBS_FULL_ACCESS_CONFIRMATION_GRANT_REVOKE_CHANNEL),
    respondHbsToolApproval: (
    input: RespondHbsToolApprovalInput,
  ): Promise<RespondHbsToolApprovalResult> =>
    ipcRenderer.invoke(HBS_TOOL_APPROVAL_RESPOND_CHANNEL, input),
    onHbsToolApprovalRequested: (
    callback: (event: HbsToolApprovalRequestedEvent) => void,
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      approval: HbsToolApprovalRequestedEvent,
    ) => callback(approval)
    ipcRenderer.on(HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, handler)
  },
    onHbsToolApprovalResolved: (
    callback: (event: HbsToolApprovalResolvedEvent) => void,
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      approval: HbsToolApprovalResolvedEvent,
    ) => callback(approval)
    ipcRenderer.on(HBS_TOOL_APPROVAL_RESOLVED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(HBS_TOOL_APPROVAL_RESOLVED_CHANNEL, handler)
  },
    onHbsPermissionRequestHookCompleted: (
    callback: (event: HbsPermissionRequestHookCompletedEvent) => void,
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      completed: HbsPermissionRequestHookCompletedEvent,
    ) => callback(completed)
    ipcRenderer.on(HBS_PERMISSION_REQUEST_HOOK_COMPLETED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(HBS_PERMISSION_REQUEST_HOOK_COMPLETED_CHANNEL, handler)
  },
  }
}
