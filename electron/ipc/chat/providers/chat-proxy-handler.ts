// SPDX-License-Identifier: MPL-2.0
import { markVideoStopRequested } from '../../../services/tools/video-generation/video-lifecycle'
import { ipcMain, type BrowserWindow } from 'electron'
import { registerChatTurnControlHandler } from '../dispatch/chat-turn-control-handler'
import { registerAgentTaskHandler } from '../../agents/agent-task-handler'
import { registerStageWorkflowHandler } from '../../agents/stage-workflow-handler'
import { normalizeProviderStructuredToolsCapabilityProjection } from '@shared/providers/modelCapabilities'
import {
  isExternalAgentBackend,
  type ExecutionBackendType,
} from '@shared/providers/executionRoute'
import { parseRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import { isServiceTierProviderId } from '@shared/providers/modelServiceTier'
import { isModelSpeedTier } from '@shared/providers/openaiServiceTier'
import { HBS_TOOL_APPROVAL_RESPOND_CHANNEL } from '@shared/permissions/toolApprovals'
import {
  CHAT_CONTINUE_CHANNEL,
  CHAT_SEND_CHANNEL,
  CHAT_STOP_CHANNEL,
  type RendererChatErrorEvent,
} from '@shared/chat/chatTurnCommand'
import {
  projectRendererSelectionAiCompleteRequest,
  SELECTION_AI_COMPLETE_CHANNEL,
} from '@shared/selection-ai/selectionAiCompletion'
import {
  projectRendererRuntimeContextLedgerRequest,
  RUNTIME_CONTEXT_LEDGER_CHANNEL,
} from '@shared/runtime/runtimeContextLedger'
import {
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  SELECTION_AI_PERSISTED_RUN_CANCEL_CHANNEL,
  SELECTION_AI_PERSISTED_RUN_COMPLETE_CHANNEL,
  SELECTION_AI_PERSISTED_RUN_RESERVE_CHANNEL,
} from '@shared/selection-ai/selectionAiPersistedRun'
import type {
  ChatContinueParams,
  DispatchChatParams,
  SelectionAiCompleteParams,
} from '../../../services/chat/dispatch/chat-runtime'
import { projectRendererChatSendParams, verifyRendererChatTurnImages } from '../../../services/chat/dispatch/chat-user-turn-admission'
export { projectRendererChatSendParams } from '../../../services/chat/dispatch/chat-user-turn-admission'
import { buildSelectionAiSystemPrompt } from '../../../services/chat/selection-ai/selection-ai-persisted-prompt'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../../runtime/host-pinned-app-trust'
import { projectRendererSessionHistoryCommit } from '../../../services/persistence/session-history-commit-read-model'
import { emitRendererChatResponse } from '../../../services/chat/dispatch/renderer-chat-response-ipc'
import { emitProtocolMessage } from '../../../main/protocol-message-emitter'

type ChatHandlerModule = typeof import('../../../services/chat/dispatch/chat-runtime')

export const CHAT_RUNTIME_INITIALIZATION_ERROR_CODE = 'chat_runtime_initialization_failed' as const
export const CHAT_DISPATCH_ERROR_CODE = 'chat_dispatch_failed' as const
export const CHAT_DISPATCH_INVALID_REQUEST_ERROR_CODE = 'chat_dispatch_invalid_request' as const
export const CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE = 'chat_privileged_ipc_sender_untrusted' as const
export const RUNTIME_CONTEXT_LEDGER_INVALID_REQUEST_ERROR_CODE =
  'runtime_context_ledger_invalid_request' as const

const CHAT_RUNTIME_INITIALIZATION_ERROR_MESSAGE = 'The chat runtime failed to initialize.'
const CHAT_DISPATCH_ERROR_MESSAGE = 'The interactive chat dispatch failed before completion.'
const CHAT_DISPATCH_INVALID_REQUEST_ERROR_MESSAGE = 'The interactive chat dispatch requires a non-empty sessionId.'
const SELECTION_AI_INVALID_REQUEST_ERROR_CODE = 'selection_ai_invalid_request' as const
const SELECTION_AI_INVALID_REQUEST_ERROR_MESSAGE = 'The Selection AI request is invalid.'

export class ChatRuntimeInitializationError extends Error {
  readonly code = CHAT_RUNTIME_INITIALIZATION_ERROR_CODE

  constructor() {
    super(CHAT_RUNTIME_INITIALIZATION_ERROR_CODE)
    this.name = 'ChatRuntimeInitializationError'
  }
}

let getMainWindow: () => BrowserWindow | null = () => null
let pinnedAppLocation: HostPinnedAppLocation | null = null
let chatHandler: ChatHandlerModule | null = null
let chatHandlerPromise: Promise<ChatHandlerModule> | null = null
let chatRuntimeUnavailable = false
let persistedSelectionAiCoordinatorPromise: Promise<
  import('../../../services/chat/selection-ai/selection-ai-persisted-run-coordinator').SelectionAiPersistedRunCoordinator
> | null = null
let persistedSelectionAiUnavailable = false

function persistedSelectionAiInitializationFailure() {
  return {
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    status: 'rejected' as const,
    errorCode: 'selection_ai_runtime_initialization_failed',
    errorMessage: 'The Selection AI runtime failed to initialize.',
    retryable: true,
  }
}

function emitPersistedSelectionAiHistoryCommit(
  source: 'selection_ai_admission' | 'selection_ai_terminal',
  mutation: Readonly<import('../../../services/persistence/database/app-database').DbSessionHistoryMutationWithSessionResult>,
): void {
  const win = getMainWindow()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  emitProtocolMessage(win, {
    ...projectRendererSessionHistoryCommit(source, mutation),
  })
}

export async function loadPersistedSelectionAiCoordinator() {
  if (persistedSelectionAiUnavailable) {
    throw new Error('selection_ai_runtime_initialization_failed')
  }
  if (!persistedSelectionAiCoordinatorPromise) {
    persistedSelectionAiCoordinatorPromise = import('../../../services/chat/selection-ai/selection-ai-persisted-run-coordinator')
      .then(({ SelectionAiPersistedRunCoordinator }) => new SelectionAiPersistedRunCoordinator({
        onHistoryCommit: emitPersistedSelectionAiHistoryCommit,
      }))
      .catch(() => {
        persistedSelectionAiUnavailable = true
        persistedSelectionAiCoordinatorPromise = null
        throw new Error('selection_ai_runtime_initialization_failed')
      })
  }
  return persistedSelectionAiCoordinatorPromise
}

export async function loadChatHandler() {
  if (chatRuntimeUnavailable) {
    throw new ChatRuntimeInitializationError()
  }
  if (chatHandler) {
    return chatHandler
  }
  if (!chatHandlerPromise) {
    chatHandlerPromise = import('../../../services/chat/dispatch/chat-runtime')
      .then((module) => {
        if (chatRuntimeUnavailable) {
          throw new ChatRuntimeInitializationError()
        }
        module.initializeChatRuntime(getMainWindow, pinnedAppLocation ?? undefined)
        if ('enableAutoSessionTitleGeneration' in module && typeof module.enableAutoSessionTitleGeneration === 'function') {
          module.enableAutoSessionTitleGeneration()
        }
        chatHandler = module
        return module
      })
      .catch((error: unknown) => {
        throw error instanceof ChatRuntimeInitializationError
          ? error
          : new ChatRuntimeInitializationError()
      })
  }
  return chatHandlerPromise
}

/**
 * Load and initialize the heavyweight chat runtime before the BrowserWindow can
 * accept input. Concurrent warm-up and IPC dispatches share the same promise;
 * a failed initialization remains unavailable for the process lifetime instead
 * of retrying into a partially initialized runtime.
 */
export async function warmChatProxyHandlers(): Promise<void> {
  const module = await loadChatHandler()
  module.warmChatRuntimeAssets?.()
  try {
    await loadPersistedSelectionAiCoordinator()
  } catch {
    // Selection AI is independently fail-closed and must not disable ordinary chat.
  }
}

/** Keep the proxy fail-closed after an actual initialization failure. */
export function markChatProxyHandlersUnavailable() {
  chatRuntimeUnavailable = true
}

function isInteractiveChatDispatch(params: Pick<DispatchChatParams, 'emitResponses'>) {
  return params.emitResponses !== false
}

function hasValidChatSessionId(params: unknown): params is DispatchChatParams {
  return !!params
    && typeof params === 'object'
    && typeof (params as { sessionId?: unknown }).sessionId === 'string'
    && Boolean((params as { sessionId: string }).sessionId.trim())
}

function projectChatContinueParams(params: unknown): ChatContinueParams {
  const candidate = params && typeof params === 'object' && !Array.isArray(params)
    ? params as Record<string, unknown>
    : {}
  const continuationReason = candidate.continuationReason === 'length'
    || candidate.continuationReason === 'user_stopped'
    || candidate.continuationReason === 'error_recover'
    || candidate.continuationReason === 'manual'
    ? candidate.continuationReason
    : undefined
  const continuationMode = candidate.continuationMode === 'append'
    || candidate.continuationMode === 'new_assistant_message'
    ? candidate.continuationMode
    : undefined
  const selection = candidate.speedSelection
  const speedSelection = selection && typeof selection === 'object'
    && 'provider' in selection && isServiceTierProviderId(selection.provider)
    && 'model' in selection && typeof selection.model === 'string'
    && 'tier' in selection && isModelSpeedTier(selection.tier)
    ? { provider: selection.provider, model: selection.model, tier: selection.tier } : undefined
  return {
    sessionId: typeof candidate.sessionId === 'string' ? candidate.sessionId : '',
    continuationMessageId: typeof candidate.continuationMessageId === 'string'
      ? candidate.continuationMessageId
      : '',
    ...(continuationReason ? { continuationReason } : {}),
    ...(continuationMode ? { continuationMode } : {}),
    ...(speedSelection ? { speedSelection } : {}),
    ...(candidate.waitFor === 'admission' ? { waitFor: 'admission' } : {}),
  }
}

function emitInteractiveChatError(
  params: DispatchChatParams,
  code: string,
  message: string,
  details: Pick<RendererChatErrorEvent, 'recoveryPolicy' | 'modelCapability'> = {},
) {
  const win = getMainWindow()
  if (!win) {
    return
  }
  try {
    const windowDestroyed = typeof win.isDestroyed === 'function' && win.isDestroyed()
    const webContentsDestroyed = typeof win.webContents.isDestroyed === 'function'
      && win.webContents.isDestroyed()
    if (windowDestroyed || webContentsDestroyed) {
      return
    }
    emitRendererChatResponse(win, {
      type: 'error',
      code,
      message,
      sessionId: params.sessionId,
      backendType: normalizeChatResponseBackendType(params.backendType),
      model: params.model,
      modelLabel: params.modelLabel,
      providerLabel: params.providerLabel,
      ...details,
      timestamp: Date.now(),
    })
  } catch {
    // The renderer can disappear after the detached dispatch rejects. The
    // original failure remains sanitized and must not become an unhandled one.
  }
}

function chatRuntimeInitializationFailure() {
  return {
    ok: false as const,
    errorCode: CHAT_RUNTIME_INITIALIZATION_ERROR_CODE,
    errorMessage: CHAT_RUNTIME_INITIALIZATION_ERROR_MESSAGE,
    assistantResponseText: '',
  }
}

function invalidChatDispatchFailure() {
  return {
    ok: false as const,
    errorCode: CHAT_DISPATCH_INVALID_REQUEST_ERROR_CODE,
    errorMessage: CHAT_DISPATCH_INVALID_REQUEST_ERROR_MESSAGE,
    assistantResponseText: '',
  }
}

export function registerChatProxyHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
) {
  getMainWindow = windowGetter
  pinnedAppLocation = hostPinnedAppLocation
  registerChatTurnControlHandler(windowGetter, hostPinnedAppLocation, loadChatHandler)
  registerAgentTaskHandler(windowGetter, hostPinnedAppLocation, loadChatHandler)
  registerStageWorkflowHandler(windowGetter, hostPinnedAppLocation, loadChatHandler)

  ipcMain.handle(CHAT_SEND_CHANNEL, async (event, rawParams: unknown) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    const projection = projectRendererChatSendParams(rawParams)
    if (!projection.ok) {
      if (projection.message) return {
        ok: false as const,
        errorCode: projection.reasonCode ?? CHAT_DISPATCH_INVALID_REQUEST_ERROR_CODE,
        errorMessage: projection.message,
        assistantResponseText: '',
      }
      return invalidChatDispatchFailure()
    }
    const rendererParams = projection.params
    if (rendererParams.userTurnAdmission?.attachments.length) {
      const invalidImage = await verifyRendererChatTurnImages(rendererParams.userTurnAdmission.attachments)
      if (invalidImage) return { ok: false as const, errorCode: 'chat_user_turn_image_invalid',
        errorMessage: invalidImage.error, assistantResponseText: '' }
    }
    if (!hasValidChatSessionId(rendererParams)) {
      if (rendererParams && typeof rendererParams === 'object' && isInteractiveChatDispatch(rendererParams)) {
        emitInteractiveChatError(
          rendererParams,
          CHAT_DISPATCH_INVALID_REQUEST_ERROR_CODE,
          CHAT_DISPATCH_INVALID_REQUEST_ERROR_MESSAGE,
        )
      }
      return invalidChatDispatchFailure()
    }
    const params = rendererParams
    let module: ChatHandlerModule
    try {
      module = await loadChatHandler()
    } catch {
      if (isInteractiveChatDispatch(params)) {
        emitInteractiveChatError(
          params,
          CHAT_RUNTIME_INITIALIZATION_ERROR_CODE,
          CHAT_RUNTIME_INITIALIZATION_ERROR_MESSAGE,
        )
      }
      return chatRuntimeInitializationFailure()
    }
    // Start dispatch before acknowledging so the chat coordinator owns the
    // session synchronously. This preserves an immediate chat:stop while the
    // provider turn continues independently of the renderer IPC request.
    let dispatch: ReturnType<ChatHandlerModule['beginChatSend']>
    try {
      dispatch = module.beginChatSend(params)
    } catch {
      if (isInteractiveChatDispatch(params)) {
        emitInteractiveChatError(params, CHAT_DISPATCH_ERROR_CODE, CHAT_DISPATCH_ERROR_MESSAGE)
      }
      return {
        ok: false as const,
        errorCode: CHAT_DISPATCH_ERROR_CODE,
        errorMessage: CHAT_DISPATCH_ERROR_MESSAGE,
        assistantResponseText: '',
      }
    }
    if (!isInteractiveChatDispatch(params)) {
      return await dispatch.completion
    }
    const admission = await dispatch.admission
    if (!admission.ok) return admission
    void dispatch.completion.then((result) => {
      if (!result || result.ok !== false || module.wasChatDispatchTerminalProjected?.(result)) {
        return
      }
      const errorCode = typeof result.errorCode === 'string' && result.errorCode.trim()
        ? result.errorCode.trim()
        : CHAT_DISPATCH_ERROR_CODE
      const errorMessage = typeof result.errorMessage === 'string' && result.errorMessage.trim()
        ? result.errorMessage.trim()
        : CHAT_DISPATCH_ERROR_MESSAGE
      const recoveryPolicy = 'recoveryPolicy' in result
        ? parseRuntimeRecoveryPolicy(result.recoveryPolicy)
        : null
      const modelCapability = 'modelCapability' in result
        ? normalizeProviderStructuredToolsCapabilityProjection(result.modelCapability)
        : undefined
      emitInteractiveChatError(params, errorCode, errorMessage, {
        ...(recoveryPolicy ? { recoveryPolicy } : {}),
        ...(modelCapability ? { modelCapability } : {}),
      })
    }).catch(() => {
      emitInteractiveChatError(params, CHAT_DISPATCH_ERROR_CODE, CHAT_DISPATCH_ERROR_MESSAGE)
    })
    return { ok: true as const }
  })

  ipcMain.handle(SELECTION_AI_COMPLETE_CHANNEL, async (event, input: unknown) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    const projection = projectRendererSelectionAiCompleteRequest(input)
    if (!projection.ok) {
      return {
        ok: false as const,
        completed: false as const,
        assistantResponseText: '',
        errorCode: SELECTION_AI_INVALID_REQUEST_ERROR_CODE,
        errorMessage: SELECTION_AI_INVALID_REQUEST_ERROR_MESSAGE,
      }
    }
    const request = projection.request
    const params: SelectionAiCompleteParams = {
      requestId: request.requestId,
      systemPrompt: buildSelectionAiSystemPrompt({
        surface: request.surface,
        outputMode: request.outputMode,
      }),
      userPrompt: request.userPrompt,
      backendType: request.backendType,
      ...(request.apiProvider ? { apiProvider: request.apiProvider } : {}),
      ...(request.model ? { model: request.model } : {}),
      thinkingTier: request.thinkingTier,
    }
    const module = await loadChatHandler()
    return module.handleSelectionAiComplete(params)
  })

  ipcMain.handle(SELECTION_AI_PERSISTED_RUN_RESERVE_CHANNEL, async (event) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    try {
      return (await loadPersistedSelectionAiCoordinator()).reserve()
    } catch {
      return null
    }
  })

  ipcMain.handle(SELECTION_AI_PERSISTED_RUN_COMPLETE_CHANNEL, async (event, payload: unknown) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    try {
      return await (await loadPersistedSelectionAiCoordinator()).complete(payload)
    } catch {
      return persistedSelectionAiInitializationFailure()
    }
  })

  ipcMain.handle(SELECTION_AI_PERSISTED_RUN_CANCEL_CHANNEL, async (event, payload: unknown) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    try {
      return (await loadPersistedSelectionAiCoordinator()).cancel(payload)
    } catch {
      return persistedSelectionAiInitializationFailure()
    }
  })

  ipcMain.handle(CHAT_CONTINUE_CHANNEL, async (event, params: unknown) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    const module = await loadChatHandler()
    return module.handleChatContinue(projectChatContinueParams(params))
  })

  ipcMain.handle(CHAT_STOP_CHANNEL, async (event, rawSessionId?: unknown) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    if (rawSessionId !== undefined && rawSessionId !== null && typeof rawSessionId !== 'string') {
      throw new Error(CHAT_DISPATCH_INVALID_REQUEST_ERROR_CODE)
    }
    const module = await loadChatHandler()
    if (typeof rawSessionId === 'string' && rawSessionId.trim()) markVideoStopRequested(rawSessionId.trim())
    return module.handleChatStop(typeof rawSessionId === 'string' ? rawSessionId : undefined)
  })

  ipcMain.handle(HBS_TOOL_APPROVAL_RESPOND_CHANNEL, async (event, payload: unknown) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    const module = await loadChatHandler()
    return module.handleHbsToolApprovalResponse(payload)
  })

  ipcMain.handle('chat:clear-session', async (event, rawSessionId: unknown) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    if (typeof rawSessionId !== 'string' || !rawSessionId.trim()) {
      throw new Error(CHAT_DISPATCH_INVALID_REQUEST_ERROR_CODE)
    }
    const module = await loadChatHandler()
    return module.handleChatClearSession(rawSessionId.trim())
  })

  ipcMain.handle(RUNTIME_CONTEXT_LEDGER_CHANNEL, async (event, rawRequest: unknown) => {
    assertHostPinnedMainFrame(
      event,
      windowGetter,
      hostPinnedAppLocation,
      CHAT_PRIVILEGED_IPC_SENDER_UNTRUSTED_ERROR_CODE,
    )
    const projection = projectRendererRuntimeContextLedgerRequest(rawRequest)
    if (!projection.ok) throw new Error(RUNTIME_CONTEXT_LEDGER_INVALID_REQUEST_ERROR_CODE)
    const module = await loadChatHandler()
    return module.handleRuntimeContextLedger(projection.request)
  })
}

export async function shutdownChatProxyHandlers(): Promise<void> {
  if (persistedSelectionAiCoordinatorPromise) {
    try {
      const coordinator = await persistedSelectionAiCoordinatorPromise
      coordinator.shutdown()
    } catch {
      // A failed lazy initialization is already fail-closed for IPC callers.
    }
  }
  if (chatHandler) {
    await chatHandler.shutdownChatHandlers()
    return
  }
  if (chatHandlerPromise) {
    try {
      const module = await chatHandlerPromise
      await module.shutdownChatHandlers()
    } catch {
      // Initialization already failed closed; shutdown preserves that result.
    }
  }
}

function normalizeChatResponseBackendType(value: unknown): ExecutionBackendType | null {
  if (value === 'native_agent' || isExternalAgentBackend(value)) return value
  return null
}
