// SPDX-License-Identifier: MPL-2.0
/**
 * Workbench Bridge 高级 API
 *
 * 所有方法封装为 Promise，内部通过桥接消息回调匹配响应。
 * 当前底层走 Electron IPC 桥接，而不是直接 WebSocket。
 */

import { workbenchConnection } from '@/app/ipcConnection';
import type { PlanChangeExplainQuery } from '@shared/plans/planChangeExplain';
import type {
  DirectModelBackendType,
  ExecutionBackendType,
} from '@shared/providers/executionRoute';
import type {
  ChatAttachment,
  RuntimeTaskNotificationClaim,
  ToolSurfaceEntryContext,
  WorkbenchCommandMessage,
} from '@shared/chat/workbenchMessageProtocol'
import type { ChatUserTurnDraft } from '@shared/chat/chatUserTurnDraft'
import type {
  RendererChatCommandResult,
  RendererChatContinueRequest,
  RendererChatSendRequest,
} from '@shared/chat/chatTurnCommand'
import type {
  SelectionAiCompletionOutputMode,
  SelectionAiCompletionSurface,
} from '@shared/selection-ai/selectionAiCompletion'
import {
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  type SelectionAiPersistedDirectModelRunRequest,
  type SelectionAiPersistedRunCancelRequest,
  type SelectionAiPersistedRunCommandResult,
  type SelectionAiPersistedRunIdentityResponse,
} from '@shared/selection-ai/selectionAiPersistedRun'
import type {
  PlanCreatePayload,
  PlanOperationKind,
  PlanStepEditField,
  PlanStepEditValue,
  PlanUpdatePayload,
} from '@shared/chat/workbenchProtocol'
import {
  resolveSelectedModelOption,
  useWorkbenchStore,
} from '@/store';
import { ensureSessionWorkspace } from '@/features/sessions/sessionWorkspace';
import { readChatModelSpeedTier } from '@/features/chat/models/modelSelectorPreferences'
import {
  type ReasoningTier,
} from '@shared/runtime/reasoningRuntime';
import {
  getCapturedConversationContextFromMessage,
  type ConversationContextMetadata,
} from '@/features/chat/context/conversationContext';
import {
  createToolSurfaceEntryContext,
  normalizeToolSurfaceEntryContext,
} from '@shared/tools/toolSurfaceScenarioActivation';
import type {
  ContextCompactionSubmissionInput,
  ContextCompactionSubmissionResult,
} from '@shared/chat/contextCompactionCommand'
import type {
  ClarificationResponseAck,
  ClarificationResponsePayload,
} from '@shared/tools/clarification'
import { beginPlanOperation } from '@/features/plan/planOperationOwnership'

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

/** 生成唯一 ID (简易版) */
function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function capturePlanOperationOwner(input: Readonly<{
  kind: PlanOperationKind
  planId?: string | null
  sessionId?: string | null
  projectPath?: string | null
  inferCurrentSession?: boolean
}>) {
  return beginPlanOperation(useWorkbenchStore.getState(), input)
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

export type WorkbenchChatResult = RendererChatCommandResult

export async function compactContext(
  input: ContextCompactionSubmissionInput,
): Promise<ContextCompactionSubmissionResult> {
  if (typeof window === 'undefined' || !window.workbench?.compactContext) {
    throw new Error('Context compaction bridge is unavailable.')
  }
  return await window.workbench.compactContext(input)
}

export type SelectionAiCompletionOptions = {
  requestId: string
  surface: SelectionAiCompletionSurface
  outputMode: SelectionAiCompletionOutputMode
  userPrompt: string
  backendType: DirectModelBackendType
  apiProvider?: string
  model?: string
  thinkingTier?: ReasoningTier
}

function findCapturedConversationContextBeforeMessage(
  messages: Array<{ capturedContext?: unknown; meta?: unknown; role?: string }>,
  targetIndex: number,
): ConversationContextMetadata | null {
  for (let index = Math.min(targetIndex, messages.length - 1); index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role && message.role !== 'user') {
      continue
    }
    const capturedContext = getCapturedConversationContextFromMessage(message)
    if (capturedContext) {
      return capturedContext
    }
  }
  return null
}

/**
 * 发送聊天消息
 *
 * 不返回完整响应 — 响应通过 onMessage / store 流式处理。
 * HBS Chat only accepts direct-model transports; external Agents use a
 * separate Backend-owned delegation surface.
 */
export async function sendChatMessage(
  sessionId: string,
  content: string,
  options: {
    userTurn?: ChatUserTurnDraft;
    attachments?: ChatAttachment[];
    backendType: ExecutionBackendType;
    apiProvider?: string;
    allowedTools?: string[];
    model?: string;
    modelLabel?: string;
    providerLabel?: string;
    thinkingTier?: ReasoningTier;
    speedTier?: RendererChatSendRequest['speedTier'];
    astra?: RendererChatSendRequest['astra'];
    toolSurfaceContext?: ToolSurfaceEntryContext;
    historyExclusionContent?: string;
    userMessageId?: string;
    conversationContext?: ConversationContextMetadata | null;
    emitResponses?: boolean;
    runtimeTaskNotificationClaim?: RuntimeTaskNotificationClaim;
  },
): Promise<void | WorkbenchChatResult> {
  if (
    options?.userTurn
    && (
      options.userMessageId !== undefined
      || options.historyExclusionContent !== undefined
      || options.attachments !== undefined
    )
  ) {
    throw new Error('A new userTurn cannot be combined with legacy user-message fields.')
  }
  if (options.backendType !== 'native_agent') {
    throw new Error('HBS chat accepts direct model transports only.')
  }
  // Worktree provisioning is a product-host prerequisite for the bound session,
  // including side conversations. Its path is deliberately not sent back as
  // Renderer-authored chat authority.
  await ensureSessionWorkspace(sessionId, { announce: true, requireHostBinding: true })

  // Renderer only supplies current-turn inputs. Main owns canonical history
  // reconstruction for every route so a paged UI cannot truncate the request.
  const rawUserContent = options?.userTurn?.displayContent
    ?? options?.historyExclusionContent
    ?? content
  const requestId = uid()
  const speedTier = options.speedTier ?? readChatModelSpeedTier(useWorkbenchStore.getState().availableModels.find(
    model => model.providerId === options.apiProvider && model.modelId === options.model,
  ))
  const requestedToolSurfaceContext = normalizeToolSurfaceEntryContext(options.toolSurfaceContext)
  const toolSurfaceContext = createToolSurfaceEntryContext({
    planMode: requestedToolSurfaceContext.planMode === true,
  })
  const request = {
    content,
    ...(options?.userTurn
      ? { userTurn: options.userTurn }
      : {
          rawUserContent,
          userMessageId: options?.userMessageId,
        }),
    requestId,
    runtimeTaskNotificationClaim: options?.runtimeTaskNotificationClaim,
    sessionId,
    backendType: 'native_agent',
    apiProvider: options?.apiProvider,
    model: options?.model,
    modelLabel: options?.modelLabel,
    providerLabel: options?.providerLabel,
    ...(options?.thinkingTier === undefined ? {} : { thinkingTier: options.thinkingTier }),
    ...(speedTier ? { speedTier } : {}),
    ...(options.astra ? { astra: options.astra } : {}),
    allowedTools: options?.allowedTools,
    toolSurfaceContext,
    emitResponses: options?.emitResponses,
    capturedContext: options?.conversationContext ?? undefined,
  } satisfies RendererChatSendRequest

  if (typeof window === 'undefined' || !window.workbench?.sendChat) {
    throw new Error('Chat IPC bridge is unavailable.')
  }
  const admission = await window.workbench.sendChat(request)
  if (admission?.ok === false) {
    throw new Error(admission.errorMessage || admission.errorCode || 'Chat dispatch was rejected.')
  }
  return admission
}

export async function completeSelectionAiRequest(
  options: SelectionAiCompletionOptions,
): Promise<WorkbenchChatResult> {
  if (typeof window === 'undefined' || !window.workbench?.completeSelectionAi) {
    throw new Error('Selection AI completion bridge is unavailable.')
  }

  return await window.workbench.completeSelectionAi({
    requestId: options.requestId,
    surface: options.surface,
    outputMode: options.outputMode,
    userPrompt: options.userPrompt,
    backendType: options.backendType,
    apiProvider: options.apiProvider,
    model: options.model,
    thinkingTier: options.thinkingTier ?? 'off',
  }) as WorkbenchChatResult
}

function hasSessionMessageAfter(sessionId: string, messageId: string): boolean {
  const state = useWorkbenchStore.getState()
  const messages = sessionId === state.currentSessionId
    ? state.messages
    : state.messagesBySession[sessionId] ?? []
  const index = messages.findIndex((message) => message.id === messageId)
  return index >= 0 && index < messages.length - 1
}

export async function continueChatMessage(
  sessionId: string,
  continuationMessageId: string,
  options?: {
    waitFor?: 'admission';
    continuationReason?: 'length' | 'user_stopped' | 'error_recover' | 'manual';
  },
): Promise<RendererChatCommandResult | void> {
  const state = useWorkbenchStore.getState()
  const model = state.currentSessionId === sessionId
    ? resolveSelectedModelOption(state.availableModels, state.selectedModel, state.selectedBackendType) : undefined
  const tier = readChatModelSpeedTier(model)
  const request = {
    sessionId,
    continuationMessageId,
    ...(tier && model?.providerId ? { speedSelection: { provider: model.providerId, model: model.modelId, tier } } : {}),
    continuationReason: options?.continuationReason ?? 'manual',
    continuationMode: 'append',
    ...(options?.waitFor ? { waitFor: options.waitFor } : {}),
  } satisfies RendererChatContinueRequest
  if (typeof window === 'undefined' || !window.workbench?.continueChat) return
  const result = await window.workbench.continueChat(request)
  if (
    result?.ok === false
    && !result.completed
    && !result.outcome
    && !hasSessionMessageAfter(sessionId, continuationMessageId)
  ) {
    throw new Error(result.errorMessage || result.errorCode || 'Chat continuation was rejected.')
  }
  return result
}

export async function reservePersistedSelectionAiRun(): Promise<
  Readonly<SelectionAiPersistedRunIdentityResponse>
> {
  if (typeof window === 'undefined' || !window.workbench?.reservePersistedSelectionAiRun) {
    throw new Error('Persisted Selection AI identity bridge is unavailable.')
  }
  const identity = await window.workbench.reservePersistedSelectionAiRun()
  if (!identity) {
    throw new Error('Persisted Selection AI identity capacity is unavailable.')
  }
  return identity
}

export async function completePersistedSelectionAiRun(
  request: SelectionAiPersistedDirectModelRunRequest,
): Promise<SelectionAiPersistedRunCommandResult> {
  if (typeof window === 'undefined' || !window.workbench?.completePersistedSelectionAiRun) {
    throw new Error('Persisted Selection AI completion bridge is unavailable.')
  }
  return window.workbench.completePersistedSelectionAiRun(request)
}

export async function cancelPersistedSelectionAiRun(input: Readonly<{
  requestId: string
  executionSessionId: string
  runId: string
}>): Promise<SelectionAiPersistedRunCommandResult> {
  if (typeof window === 'undefined' || !window.workbench?.cancelPersistedSelectionAiRun) {
    throw new Error('Persisted Selection AI cancellation bridge is unavailable.')
  }
  const request: SelectionAiPersistedRunCancelRequest = {
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    requestId: input.requestId,
    executionSessionId: input.executionSessionId,
    runId: input.runId,
  }
  return window.workbench.cancelPersistedSelectionAiRun(request)
}

/**
 * 停止当前 AI 处理
 */
export function stopGeneration(sessionId?: string): void {
  if (typeof window === 'undefined' || !window.workbench?.stopChat) return
  const targetSessionId = sessionId ?? useWorkbenchStore.getState().currentSessionId
  if (!targetSessionId) return
  void window.workbench.stopChat(targetSessionId).catch((error) => {
    console.error('[WorkbenchBridge] Failed to stop chat generation:', error);
  });
}

/** Cancel one transient Selection AI request by its external correlation id. */
export function cancelSelectionAiRequest(requestId: string): void {
  stopGeneration(requestId)
}

/**
 * 审批 Plan
 */
export function respondToPlanApproval(
  planId: string,
  approved: boolean,
  feedback?: string,
): void {
  const operationOwner = capturePlanOperationOwner({
    kind: 'approval',
    planId,
    inferCurrentSession: true,
  })
  workbenchConnection.send({
    type: 'plan_approval_response',
    planId,
    approved,
    feedback,
    operationOwner,
  });
}

/**
 * 发送 Plan 管理操作（暂停/恢复/归档/删除/添加步骤等）
 */
export function sendPlanManage(
  planId: string,
  action: 'pause' | 'resume' | 'complete' | 'archive' | 'delete' | 'add_step' | 'remove_step' | 'reorder' | 'update',
  payload?: unknown,
): void {
  const operationOwner = capturePlanOperationOwner({
    kind: action === 'reorder' ? 'reorder' : 'manage',
    planId,
    inferCurrentSession: true,
  })
  workbenchConnection.send({
    type: 'plan_manage',
    planId,
    action,
    payload,
    operationOwner,
  });
}

export async function getPlanRevisions(planId: string, limit = 20) {
  const wb = window.workbench
  if (!wb?.planRevisions) {
    return []
  }
  return wb.planRevisions({ planId, limit })
}

export async function getPlanChangeExplain(planId: string, query: PlanChangeExplainQuery = {}) {
  const wb = window.workbench
  if (!wb?.planChangeExplain) {
    return null
  }
  return wb.planChangeExplain({ planId, ...query })
}

export async function getPlanStorageDebug(planId?: string) {
  const wb = window.workbench
  if (!wb?.planStorageDebug) {
    return null
  }
  return wb.planStorageDebug(planId ? { planId } : {})
}

/**
 * 发送 Plan 步骤移动（改变父级关系和/或重新排序）
 */
export function sendPlanStepMove(
  planId: string,
  stepId: string,
  newParentStepId: string | null,
  newIndex?: number | null,
): void {
  const operationOwner = capturePlanOperationOwner({
    kind: 'reorder',
    planId,
    inferCurrentSession: true,
  })
  workbenchConnection.send({
    type: 'plan_step_move',
    planId,
    stepId,
    newParentStepId,
    newIndex: newIndex ?? null,
    operationOwner,
  });
}

/**
 * 发送 Plan 步骤编辑
 */
export function sendPlanStepEdit(
  planId: string,
  stepId: string,
  field: PlanStepEditField,
  nextValue: PlanStepEditValue,
): void {
  const operationOwner = capturePlanOperationOwner({
    kind: 'step',
    planId,
    inferCurrentSession: true,
  })
  workbenchConnection.send({
    type: 'plan_step_edit',
    planId,
    stepId,
    field,
    ...(typeof nextValue === 'string'
      ? { newValue: nextValue }
      : { value: nextValue }),
    operationOwner,
  });
}

/**
 * 用户手动创建 Plan（人机协同——用户像创建文档一样写计划）
 */
export function createPlan(
  title: string,
  steps: Array<{ title: string; index: number; description?: string }>,
  context?: string,
  scope?: string,
  sessionId?: string,
  projectPath?: string,
): void {
  const normalizedScope: NonNullable<PlanCreatePayload['scope']> = scope === 'global'
    ? 'global'
    : 'session'
  const normalizedProjectPath = projectPath?.trim() || null
  const operationOwner = capturePlanOperationOwner({
    kind: 'create',
    sessionId: sessionId ?? null,
    ...(projectPath === undefined ? {} : { projectPath: normalizedProjectPath }),
    inferCurrentSession: normalizedScope !== 'global',
  })
  workbenchConnection.send({
    type: 'plan_create',
    title,
    context,
    steps,
    scope: normalizedScope,
    ...(operationOwner.sessionId ? { sessionId: operationOwner.sessionId } : {}),
    ...(operationOwner.projectPath ? { projectPath: operationOwner.projectPath } : {}),
    operationOwner,
  });
}

export const sendPlanManageAction = sendPlanManage

/**
 * 请求 Plan 列表（fire-and-forget，响应由 useWorkbenchBridge plan_list handler 接收）
 */
export function buildPlanListRequest(
  sessionId?: string,
  scope?: 'global' | 'session',
  focusPlanId?: string,
  projectPath?: string | null,
): WorkbenchCommandMessage {
  const operationOwner = capturePlanOperationOwner({
    kind: focusPlanId ? 'focus' : 'list',
    ...(focusPlanId ? { planId: focusPlanId } : {}),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(projectPath === undefined ? {} : { projectPath }),
  })
  return {
    type: 'plan_list_request',
    scope: scope ?? null,
    ...(operationOwner.sessionId ? { sessionId: operationOwner.sessionId } : {}),
    ...(focusPlanId ? { planId: focusPlanId } : {}),
    ...(operationOwner.projectPath ? { projectPath: operationOwner.projectPath } : {}),
    operationOwner,
  }
}

export function requestPlanList(
  sessionId?: string,
  scope?: 'global' | 'session',
  focusPlanId?: string,
  projectPath?: string | null,
): void {
  workbenchConnection.send(buildPlanListRequest(sessionId, scope, focusPlanId, projectPath));
}

/**
 * 回应一次互动澄清请求（数据通道，非授权）。
 * 把用户的选择 / 跳过 / 关闭回灌后端 await 桥；后端做权威脱敏投影后兑现 agent loop。
 */
export function respondToClarificationRequest(
  requestId: string,
  payload: Omit<ClarificationResponsePayload, 'requestId'>,
): Promise<ClarificationResponseAck> {
  return window.workbench.respondClarificationRequest({
    requestId,
    status: payload.status,
    ...(payload.answers ? { answers: payload.answers } : {}),
  })
}

export function refreshAvailableModels(force = true): Promise<void> {
  return workbenchConnection.refreshModels(force)
}
