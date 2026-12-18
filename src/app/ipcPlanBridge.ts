// SPDX-License-Identifier: MPL-2.0
import type {
  ProtocolMessage,
  WorkbenchCommandMessage,
} from '@shared/chat/workbenchMessageProtocol'
import type { PlanOperationOwner } from '@shared/chat/workbenchProtocol'
import type { createTranslator } from '@shared/i18n/core'
import { bridgeNowMs, logSlowBridgeStep } from './ipcBridgeDiagnostics'

export type IpcPlanCommandMessage = Exclude<
  WorkbenchCommandMessage,
  Readonly<{ type: 'clarification_response' }>
>

interface IpcPlanBridgeDependencies {
  workbench: Window['workbench']
  emitMessage: (message: ProtocolMessage) => void
  refreshLocale: () => Promise<void>
  getTranslator: () => ReturnType<typeof createTranslator>
}

function stripPlanOperationOwner<T extends { operationOwner?: PlanOperationOwner }>(
  message: T,
): Omit<T, 'operationOwner'> {
  const { operationOwner: _operationOwner, ...mainRequest } = message
  return mainRequest
}

function emitPlanCleared(
  dependencies: IpcPlanBridgeDependencies,
  operationOwner?: PlanOperationOwner,
): void {
  dependencies.emitMessage({
    type: 'plan_update',
    steps: [],
    ...(operationOwner ? { operationOwner } : {}),
  } as ProtocolMessage)
}

function emitPlanManageResult(
  dependencies: IpcPlanBridgeDependencies,
  planId: string,
  action: string,
  success: boolean,
  message: string,
  operationOwner?: PlanOperationOwner,
): void {
  dependencies.emitMessage({
    type: 'plan_manage_result',
    planId,
    action,
    success,
    message,
    ...(operationOwner ? { operationOwner } : {}),
  } as ProtocolMessage)
}

async function handlePlanCreate(
  dependencies: IpcPlanBridgeDependencies,
  message: Extract<IpcPlanCommandMessage, { type: 'plan_create' }>,
): Promise<void> {
  try {
    await dependencies.refreshLocale()
    const result = await dependencies.workbench.planCreate(stripPlanOperationOwner(message))
    dependencies.emitMessage({
      type: 'plan_update',
      ...result.update,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
    dependencies.emitMessage({
      type: 'plan_list',
      plans: result.list.plans,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
    emitPlanManageResult(
      dependencies,
      result.planId,
      'create',
      true,
      dependencies.getTranslator()('ipc.planCreated'),
      message.operationOwner,
    )
  } catch (error) {
    console.error('[IPC] 创建计划失败:', error)
    emitPlanManageResult(
      dependencies,
      'unknown',
      'create',
      false,
      error instanceof Error ? error.message : String(error),
      message.operationOwner,
    )
  }
}

async function handlePlanListRequest(
  dependencies: IpcPlanBridgeDependencies,
  message: Extract<IpcPlanCommandMessage, { type: 'plan_list_request' }>,
): Promise<void> {
  const startedAt = bridgeNowMs()
  try {
    const result = await dependencies.workbench.planList(stripPlanOperationOwner(message))
    logSlowBridgeStep('planListRequest', startedAt, {
      planCount: result.plans.length,
      focusPlanId: result.focus?.metadata?.id,
    })
    dependencies.emitMessage({
      type: 'plan_list',
      source: 'ui_request',
      ...(message.sessionId ? { sessionId: message.sessionId } : {}),
      ...(message.projectPath ? { projectPath: message.projectPath } : {}),
      plans: result.plans,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
    if (result.focus) {
      dependencies.emitMessage({
        type: 'plan_update',
        ...result.focus,
        ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
      } as ProtocolMessage)
    }
  } catch (error) {
    emitPlanManageResult(
      dependencies,
      message.planId ?? 'unknown',
      'list',
      false,
      error instanceof Error ? error.message : String(error),
      message.operationOwner,
    )
    console.error('[IPC] 拉取计划列表失败:', error)
  }
}

async function handlePlanManage(
  dependencies: IpcPlanBridgeDependencies,
  message: Extract<IpcPlanCommandMessage, { type: 'plan_manage' }>,
): Promise<void> {
  try {
    await dependencies.refreshLocale()
    const result = await dependencies.workbench.planManage(stripPlanOperationOwner(message))
    if (result.update) {
      dependencies.emitMessage({
        type: 'plan_update',
        ...result.update,
        ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
      } as ProtocolMessage)
    } else {
      emitPlanCleared(dependencies, message.operationOwner)
    }
    dependencies.emitMessage({
      type: 'plan_list',
      plans: result.list.plans,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
    emitPlanManageResult(
      dependencies,
      message.planId,
      message.action,
      true,
      message.action === 'delete'
        ? dependencies.getTranslator()('ipc.planDeleted')
        : dependencies.getTranslator()('ipc.planUpdated'),
      message.operationOwner,
    )
  } catch (error) {
    emitPlanManageResult(
      dependencies,
      message.planId,
      message.action,
      false,
      error instanceof Error ? error.message : String(error),
      message.operationOwner,
    )
  }
}

async function handlePlanStepEdit(
  dependencies: IpcPlanBridgeDependencies,
  message: Extract<IpcPlanCommandMessage, { type: 'plan_step_edit' }>,
): Promise<void> {
  try {
    const result = await dependencies.workbench.planStepEdit(stripPlanOperationOwner(message))
    dependencies.emitMessage({
      type: 'plan_update',
      ...result.update,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
    dependencies.emitMessage({
      type: 'plan_list',
      plans: result.list.plans,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
  } catch (error) {
    console.error('[IPC] 编辑计划步骤失败:', error)
    emitPlanManageResult(
      dependencies,
      message.planId,
      message.field,
      false,
      error instanceof Error ? error.message : String(error),
      message.operationOwner,
    )
  }
}

async function handlePlanStepMove(
  dependencies: IpcPlanBridgeDependencies,
  message: Extract<IpcPlanCommandMessage, { type: 'plan_step_move' }>,
): Promise<void> {
  try {
    await dependencies.refreshLocale()
    const result = await dependencies.workbench.planStepMove(stripPlanOperationOwner(message))
    dependencies.emitMessage({
      type: 'plan_update',
      ...result.update,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
    dependencies.emitMessage({
      type: 'plan_list',
      plans: result.list.plans,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
    emitPlanManageResult(
      dependencies,
      message.planId,
      'reorder',
      true,
      dependencies.getTranslator()('ipc.planReordered'),
      message.operationOwner,
    )
  } catch (error) {
    emitPlanManageResult(
      dependencies,
      message.planId,
      'reorder',
      false,
      error instanceof Error ? error.message : String(error),
      message.operationOwner,
    )
  }
}

async function handlePlanApprovalResponse(
  dependencies: IpcPlanBridgeDependencies,
  message: Extract<IpcPlanCommandMessage, { type: 'plan_approval_response' }>,
): Promise<void> {
  try {
    await dependencies.refreshLocale()
    const result = await dependencies.workbench.planApprovalResponse(
      stripPlanOperationOwner(message),
    )
    dependencies.emitMessage({
      type: 'plan_update',
      ...result.update,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
    dependencies.emitMessage({
      type: 'plan_list',
      plans: result.list.plans,
      ...(message.operationOwner ? { operationOwner: message.operationOwner } : {}),
    } as ProtocolMessage)
    emitPlanManageResult(
      dependencies,
      message.planId,
      'approval',
      true,
      message.approved
        ? dependencies.getTranslator()('ipc.planApproved')
        : message.feedback
          ? dependencies.getTranslator()('ipc.planRejectedWithFeedback', { feedback: message.feedback })
          : dependencies.getTranslator()('ipc.planRejected'),
      message.operationOwner,
    )
  } catch (error) {
    emitPlanManageResult(
      dependencies,
      message.planId,
      'approval',
      false,
      error instanceof Error ? error.message : String(error),
      message.operationOwner,
    )
  }
}

export function dispatchIpcPlanCommand(
  dependencies: IpcPlanBridgeDependencies,
  message: IpcPlanCommandMessage,
): void {
  switch (message.type) {
    case 'plan_create':
      void handlePlanCreate(dependencies, message)
      break
    case 'plan_list_request':
      void handlePlanListRequest(dependencies, message)
      break
    case 'plan_manage':
      void handlePlanManage(dependencies, message)
      break
    case 'plan_step_edit':
      void handlePlanStepEdit(dependencies, message)
      break
    case 'plan_step_move':
      void handlePlanStepMove(dependencies, message)
      break
    case 'plan_approval_response':
      void handlePlanApprovalResponse(dependencies, message)
      break
    default:
      message satisfies never
  }
}
