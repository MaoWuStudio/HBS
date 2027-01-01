// SPDX-License-Identifier: MPL-2.0
import { isModelSpeedTier, type ModelSpeedTier } from '@shared/providers/modelSpeedTier'
import { normalizeProviderRecoveryState } from '@shared/providers/providerRecovery'
import { syncSecretaryWorkAfterResume } from '../../secretary/secretary-work-service'
import { loadConfig } from '../../config/config-store'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { resolveSessionCacheAffinityId } from '../../harness/agents/agent-task-session'
import { resolveApiProviderConfig } from '../../routing/api-provider-config'
import { withSessionPromptCache } from '../../routing/session-prompt-cache'
import { resolveModelTuning } from '@shared/prompts/modelTuning'
import { liveFrameAttachments, livePerception } from '../../voice/live-perception-coordinator'
import { publishLiveWorkChange } from '../../voice/live-background-work'
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../../config/app-shutdown-activity'
import { net, powerMonitor } from 'electron'
import { projectVoiceFrameImages, voiceDelegationForInput, voiceDelegationContext } from '../../voice/voice-delegated-turn'
import { secretaryHistoryChanged } from '../../secretary/secretary-im'
import { executeManualCompaction } from '../context/manual-compaction'
import { contextCompactionCommandService } from '../../harness/compaction/context-compaction-command-service'
/**
 * Chat IPC Handler — 处理前端的聊天请求和配置
 *
 * 接收前端发来的消息，调用 AI Provider，流式推送响应回前端。
 * 配置变更同时写入磁盘持久化。
 */
import { HarnessTurnInterruptedError } from '@hongbaoshu/harness-core'
import { AGENT_TASK_CHANGED_CHANNEL } from '@shared/agents/agentTasks'
import { readSessionOrchestratorConfig } from '@shared/agents/orchestratorSettings'
import type { ChatSessionHistoryCommitSource } from '@shared/chat/chatSessionHistoryCommit'
import type { RendererChatStopResult } from '@shared/chat/chatTurnCommand'
import { CHAT_STEERING_ACCEPTED_CHANNEL, CHAT_TURN_CONTROL_CHANGED_CHANNEL } from '@shared/chat/chatTurnControl'
import type { RespondHbsToolApprovalResult } from '@shared/permissions/toolApprovals'
import { readConversationInputBudgetPolicy } from '@shared/chat/conversationContextPolicy'
import type { RendererRuntimeContextLedgerRequest } from '@shared/runtime/runtimeContextLedger'
import { STAGE_WORKFLOW_CHANGED_CHANNEL } from '@shared/workflows/stageWorkflows'
import { readReasoningTier, type ReasoningTier } from '@shared/runtime/reasoningRuntime'
import {
  readPreferredSessionExecutionRoute,
  readSessionExecutionRoute,
} from '@shared/runtime/sessionExecutionRoute'
import { sceneAllowsBuiltin } from '@shared/workspace/workspaceCollections'
import {
  createToolSurfaceEntryContext,
  normalizeToolSurfaceEntryContext
} from '@shared/tools/toolSurfaceScenarioActivation'
import type { BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { ProviderManager } from '../../ai/provider-manager'
import type {
  ProviderSessionState
} from '../../ai/types'
import { resolveAgentTaskWork, type AgentTaskWork } from '../../harness/agents/agent-task-authority'
import {
  drainSessionRuntimeAssetInventory,
  resolveSessionRuntimeAssemblyForDispatch,
  warmRuntimeAssetInventory,
} from '../../harness/agents/agent-runtime-assembly'
import { isLiveLeanDisclosurePinned, LIVE_LEAN_DISCLOSURE_METADATA_KEY, liveCallDisclosure } from '../../harness/tool-bindings/live-call-tool'
import { toolPolicyAllows } from '../../harness/tool-bindings/programmatic-catalog'
import { createResponsesHarnessModelRequest } from '../../providers/openai-responses/harness-request'
import { isMainSessionExecutionDirectory } from '../../tools/permissions/session-execution-directory'
import { createNativeAgentTaskAdapter } from '../../harness/agents/agent-task-native-adapter'
import { currentAgentTaskService, installAgentTaskService, shutdownAgentTaskService } from '../../harness/agents/agent-task-service'
import { bindExtensionAgentDispatch } from '../../extensions/extension-agent-runtime'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { completeSecretaryHandoff, finishSecretaryTurn, secretaryTurnFailed, bindSecretaryQueue, secretaryAdmissionRoute, deliverSecretaryRoutine, resumeResearch, stopSecretaryServices } from '../../secretary/secretary-runtime'
import { deliverPersonalAutomation, recoverPersonalAutomations } from '../../extensions/personal-runtime'
import { deliverPluginAutomation, bindPluginAutomations } from '../../extensions/plugin-automations'
import { deliverBackgroundTask, startBackgroundTasks } from '../../extensions/background-runtime'
import { currentScheduledTaskService, installScheduledTaskService } from '../../harness/schedules/scheduled-task-service'
import { assertAgentTaskAuthorization, assertAgentTaskSessionAvailable } from '../../harness/agents/agent-task-session'
import { currentStageWorkflowService, installStageWorkflowService, shutdownStageWorkflowService } from '../../harness/agents/stage-workflow-service'
import { currentChatGoalController, installChatGoalController } from '../../harness/sessions/chat-goal-controller'
import {
  buildProviderSessionStateMetadata,
  hydrateSessionExecutionRoute,
  normalizeProviderSessionStateFromMetadata,
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY
} from '../../harness/model-adapters/chat-route-and-provider-state'
import { currentChatTurnControlService, installChatTurnControlService } from '../../harness/sessions/chat-turn-control-service'
import { projectHbsChatMessageToHarnessContent } from '../../harness/model-adapters/harness-message-codec'
import { resolveRuntimeCheckpointLedger, resolveRuntimeContextLedger } from '../../harness/context/runtime-context-ledger'
import {
  cancelAutoSessionTitleGeneration,
  enableAutoSessionTitleGeneration,
  shutdownAutoSessionTitleGenerations,
} from '../../harness/sessions/session-title-generator'
import { isInternalChatSession, publishWorkbenchAttention } from '../../notifications/workbench-notification-events'
import { AgentTaskStore } from '../../persistence/database/agent-task-store'
import {
  clearLegacyProviderTranscriptRowsForSession,
  getDb,
  getMessagePage,
  getMessagesByIds,
  getSessionMetadata,
  patchMainSessionMetadataFields,
  type DbSessionHistoryMutationWithSessionResult,
} from '../../persistence/database/app-database'
import { CanonicalUserTurnAdmissionError } from '../../persistence/database/canonical-user-turn-admission'
import { ChatTurnControlStore } from '../../persistence/database/chat-turn-control-store'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../../persistence/database/harness-session-transcript-owner'
import { createHbsHarnessCoreUserMetadata } from '../../persistence/database/hbs-harness-core-presentation'
import {
  readHbsHarnessCoreInterruptedContinuation,
  readHbsHarnessCoreSamplingRetry,
  readHbsHarnessCoreSessionMessagePageInDatabase,
} from '../../persistence/database/hbs-harness-core-session-history-read'
import { readCoreWakeStateInDatabase } from '../../persistence/database/hbs-harness-storage'
import { buildHbsUserTurnAttachmentManifest } from '../../persistence/database/hbs-user-file-attachments'
import { inspectOrdinaryChatSessionAdmissibilityInDatabase } from '../../persistence/database/ordinary-chat-session-admissibility'
import { replaceLatestSessionUserTurn, restoreReplacedSessionUserTurn } from '../../persistence/database/session-history-rewind'
import {
  hasActiveSessionComposerDraft,
  readSessionWakeState,
  recordAllSessionsStopFence,
  recordSessionStopFence,
} from '../../persistence/database/session-async-state-store'
import { StageWorkflowStore } from '../../persistence/database/stage-workflow-store'
import { projectRendererSessionHistoryMutationWithSession } from '../../persistence/renderer-message-page-read-model'
import { projectRendererSessionHistoryCommit } from '../../persistence/session-history-commit-read-model'
import {
  getMainSessionRuntimeAuthorityGeneration,
  registerMainSessionRuntimeAuthorityRevoker,
  revokeMainSessionRuntimeAuthority,
  type MainSessionRuntimeAuthorityRevocationReason,
} from '../../persistence/session-runtime-authority-lifecycle'
import { clearSessionRateLimits } from '../../providers/usage/provider-rate-observations'
import { clearMainSessionTitleUserEdit } from '../../persistence/session-title-lifecycle'
import { isMainStartupHistoryRecoveryReady } from '../../persistence/startup-history-recovery-lifecycle'
import { projectProviderPromptImagesFromAttachments } from '../../providers/assets/provider-prompt-image'
import { getOpenAIResponsesProviderTranscriptStore } from '../../providers/openai-responses-provider-transcript/openai-responses-provider-transcript-store'
import { getActiveMainSessionOperationOwner, subscribeMainSessionOperationChanges } from '../../session-operations/main-session-operation-admission'
import {
  revokeAllHbsApprovalReviewEvidenceLedgers,
  revokeHbsApprovalReviewEvidenceLedgersForSession,
} from '../../tools/permissions/approval-review-evidence-ledger'
import {
  revokeAllHbsMcpToolApprovalSessions,
  revokeHbsMcpToolApprovalSession,
} from '../../tools/mcp/mcp-tool-approval-memory'
import { cancelProviderNeutralCommandTurns, hasBlockingOneShotProviderNeutralCommandTasks, quiesceProviderNeutralCommandSessionScopes, subscribeProviderNeutralCommandTaskUpdates } from '../../tools/runtime-command/provider-neutral-command-executor'
import { createChatBackgroundCommandResumeController } from './chat-background-command-resume'
import { installGlobalSessionInboxWakeArbiter, subscribeSessionComposerDraftChanged } from '../../harness/sessions/session-inbox-signals'
import {
  createSessionInboxWakeArbiter,
  type SessionInboxWakeArbiter,
} from './session-inbox-wake-arbiter'
import {
  clearChatDispatchProviderPayloadSignature
} from './chat-dispatch-provider-payload-signature'
import { createChatPermissionRuntimeController } from '../permissions/chat-permission-runtime-controller'
import { initializeSessionRuntimeCacheLifecycle, revokeSessionRuntimeCaches, shutdownSessionPermissionRuntimeState } from '../history/chat-session-runtime-cache-lifecycle'
import { emitRendererChatResponse } from './renderer-chat-response-ipc'
import {
  stopAllSelectionAiProviderSessions,
  stopSelectionAiProviderSession,
} from '../selection-ai/selection-ai-provider-session'
import {
  dismissAllPendingClarifications,
  dismissPendingClarificationsForSession,
  shutdownPendingClarificationRequests
} from '../permissions/clarification'
import type { HostPinnedAppLocation } from '../../host/host-pinned-app-location'
import { publishSessionHistoryRewindCommit } from '../history/publish-rewind-commit'

import {
  type ChatDispatchEntry,
  type ChatDispatchHandle,
  type ChatDispatchResult,
  createChatDispatchEntry,
  dispatchEntryMatchesIdentifier,
  entryChatDispatchHandle,
  fingerprintChatDispatch,
  resolveChatDispatchAdmission,
  revokeChatDispatchEntryRuntimeAuthority,
  settledChatDispatchHandle,
} from './chat-dispatch-entry'
import {
  commitOrdinaryAssistantTerminal,
  commitStoppedChatDispatchEntry,
  createAdmittedChatTranscriptLifecycle,
  observeChatSessionTranscriptOwner,
  readAdmittedCoreTurnHistory,
} from './chat-dispatch-transcript-commit'
import { createAdmittedChatDispatcher } from './chat-dispatch-execution'
import {
  buildOpenAIVoiceTurn1PrewarmRequest,
  persistLiveLeanDisclosurePin,
} from './chat-dispatch-live-lean'
import type {
  ChatContinueParams,
  ChatDispatchAdmissionErrorCode,
  ChatDispatchAdmissionFailure,
  DispatchChatParams,
} from './chat-dispatch-support'
import { resolveHostBoundWorkspaceBinding } from '../../harness/sessions/host-workspace-binding'
import {
  cancelledChatDispatchResult,
  chatDispatchTerminalProjectionResults,
  emitProtocolMessage,
  isRecord,
  markChatDispatchTerminalProjection,
  readMetadataString,
} from './chat-dispatch-support'
import { activateAdmittedChatTurnProjection } from './chat-active-turn-projection'
import { describeCanonicalUserTurnAdmissionFailure } from './chat-dispatch-canonical-user-turn-error'
import { settleChatDispatchWithStop } from './chat-dispatch-stop-settlement'
import { createHbsHarnessCoreTurnId } from '../../harness/sessions/harness-turn-id'
import { type AdmittedChatTranscriptLifecycle } from './chat-dispatch-transcript-lifecycle'
import { tryAcquireChatSessionOperation } from '../history/chat-session-operation-admission'
import { ChatSessionTranscriptOwnerUnavailableError } from '../history/chat-session-transcript-owner-admission'
import { drainChatTerminalsBeforeProviderTeardown, runChatShutdownCleanup } from './chat-shutdown-terminal-drain'
import {
  CHAT_USER_TURN_MESSAGE_ID_MAX_BYTES,
  normalizeQueuedChatSendRequest,
  normalizeRendererChatUserTurnDraft,
  projectAdmittedUserTurnDraft,
  projectRendererChatSendParams,
} from './chat-user-turn-admission'
import { readMainRuntimeContextLedger } from '../context/runtime-context-ledger-read'

export { __chatHandlerStreamProjectionTestHooks, resolveProviderDispatchRecordSourceFromManifestProtocol, resolveToolBridgeStrategy, wasChatDispatchTerminalProjected } from './chat-dispatch-support'
export type { ChatDispatchHandle } from './chat-dispatch-entry'
export type { ChatContinueParams, DispatchChatParams, ToolBridgeStrategy } from './chat-dispatch-support'
export { handleSelectionAiComplete } from '../selection-ai/selection-ai-completion'
export type { SelectionAiCompleteParams, SelectionAiCompleteResult } from '../selection-ai/selection-ai-completion'


let getMainWindow: () => BrowserWindow | null = () => null
let hostPinnedAppLocation: HostPinnedAppLocation | null = null
let unsubscribeTurnControlOperations: (() => void) | undefined

const chatPermissionRuntimeController = createChatPermissionRuntimeController({
  getMainWindow: () => getMainWindow(),
  getHostPinnedAppLocation: () => hostPinnedAppLocation,
  interruptReviewerTurn: ({ sessionId, turnId, reasonCode }) => {
    const entry = chatDispatchCoordinators.get(sessionId)?.active
    const assistantMessageId = entry?.turnProjection.assistantMessageId
    if (!entry || entry.state !== 'active' || entry.revoked || entry.coreTerminalCommitted
        || entry.abortController.signal.aborted || !assistantMessageId
        || createHbsHarnessCoreTurnId(assistantMessageId) !== turnId) return
    // A policy interruption belongs to this turn, not to the user's stop action.
    // Its signal settles the active calls; queued user input keeps its own admission.
    entry.abortController.abort(new HarnessTurnInterruptedError(
      reasonCode,
      'Automatic approval review rejected too many requests in this turn. The turn was interrupted by the approval policy.',
    ))
  },
})
const providerManager = new ProviderManager({
  isSessionDispatchActive: sessionId => Boolean(chatDispatchCoordinators.get(sessionId)?.active),
  requestGrokBuildToolPermission: chatPermissionRuntimeController.requestGrokBuildToolPermission,
})
let chatRuntimeInitialized = false
let unregisterSessionRuntimeAuthorityRevoker: (() => void) | undefined

function blocksAssistantTerminalPersistence(
  reason: MainSessionRuntimeAuthorityRevocationReason,
): boolean {
  // A user stop retires runtime authority but deliberately preserves the
  // interrupted assistant turn. Every other current reason accompanies a
  // destructive history/session mutation or a failed terminal transaction.
  return reason !== 'chat_generation_stopped'
}

async function revokeChatSessionRuntimeAuthority(
  sessionId: string,
  reason: MainSessionRuntimeAuthorityRevocationReason,
): Promise<void> {
  revokeHbsApprovalReviewEvidenceLedgersForSession(sessionId)
  chatPermissionRuntimeController.cancelSession(sessionId)
  revokeHbsMcpToolApprovalSession(sessionId)
  cancelQueuedChatDispatchesForSession(
    sessionId,
    `The provider dispatch was cancelled because session authority was revoked (${reason}).`,
    true,
    blocksAssistantTerminalPersistence(reason),
  )
  dismissPendingClarificationsForSession(sessionId, 'chat session authority revoked')
  stopSelectionAiProviderSession(sessionId)
  clearChatDispatchProviderPayloadSignature(sessionId)
  providerManager.clearSession(sessionId)
  if (reason !== 'chat_generation_stopped') {
    cancelAutoSessionTitleGeneration(sessionId)
  }
  if (
    reason === 'session_deleted'
    || reason === 'sessions_deleted'
    || reason === 'provisional_session_aborted'
    || reason === 'chat_session_cleared'
    || reason === 'messages_cleared'
    || reason === 'context_reset'
  ) {
    clearSessionRateLimits(sessionId)
    clearMainSessionTitleUserEdit(sessionId)
  }
  if (reason === 'chat_session_cleared') {
    // This lifecycle seam has no accompanying messages-table transaction.
    // Canonical history mutations clear these durable rows in their own
    // SQLite transaction; session deletion removes them by foreign-key cascade.
    clearLegacyProviderTranscriptRowsForSession(getDb(), sessionId)
    getOpenAIResponsesProviderTranscriptStore().deleteSession(sessionId)
    persistProviderState(sessionId, null)
  }
}

export function warmChatRuntimeAssets(): void {
  warmRuntimeAssetInventory()
}

function admitOpenAIVoiceProviderConfig(
  providerId: 'openai' | 'openai-codex',
  sessionId: string,
  modelId: string,
  appConfig: ReturnType<typeof loadConfig>,
  sessionMetadata: Record<string, unknown> | null | undefined,
  samplingParameters?: ReturnType<typeof resolveModelTuning>['samplingParameters'],
) {
  const config = resolveApiProviderConfig(
    providerId,
    modelId,
    withSessionPromptCache(appConfig, providerId, modelId, sessionMetadata),
    resolveSessionCacheAffinityId(sessionId),
    samplingParameters,
  )
  const isValidCodexOAuth = (value: typeof config) => Boolean(
    value?.oauthCredentials
    && value.oauthCredentials.provider === 'openai-codex'
    && value.oauthCredentials.credentialId?.trim()
    && value.oauthCredentials.access?.trim(),
  )
  const staticCredential = !config?.credentialRouting || config.credentialRouting.staticSingleCredential === true
  if (
    !config
    || config.provider !== providerId
    || config.model !== modelId
    || config.verificationProbe
    || config.modelPolicyIssue?.()
    || (providerId === 'openai'
      ? !staticCredential || Boolean(config.oauthCredentials)
      : !isValidCodexOAuth(config))
  ) {
    return null
  }
  return config
}

export function warmVoiceSessionTransport(
  sessionId: string,
  modelId: string,
  signal?: AbortSignal,
  apiProvider: 'openai' | 'openai-codex' = 'openai',
): void {
  if (!chatRuntimeInitialized || signal?.aborted || !sessionId || !modelId) return
  if (!providerManager.hasSessionHarnessCoreModel(sessionId)
    && !chatDispatchCoordinators.get(sessionId)?.active
    && getActiveMainSessionOperationOwner(sessionId) === null) {
    try {
      const sessionMetadata = getSessionMetadata(sessionId)
      if (!hasExtensionAgentProfile(sessionMetadata ?? undefined)) {
        const appConfig = loadConfig()
        const modelTuning = resolveModelTuning(appConfig.modelTuning, {
          backendType: 'native_agent',
          apiProvider,
          model: modelId,
        })
        const admitted = admitOpenAIVoiceProviderConfig(
          apiProvider,
          sessionId,
          modelId,
          appConfig,
          sessionMetadata,
          modelTuning.samplingParameters,
        )
        if (admitted) {
          providerManager.configureForExecutionRoute(Object.freeze({
            kind: 'direct_model',
            backendType: 'native_agent',
            providerId: apiProvider,
            modelId,
            authOwner: 'host',
          }), {
            providerConfig: admitted,
            sessionId,
            persistedState: normalizeProviderSessionStateFromMetadata(sessionMetadata),
          })
        }
      }
    } catch (error) {
      console.warn(
        '[ChatRuntime] Speculative voice transport warm failed:',
        error instanceof Error ? error.message : String(error),
      )
    }
  }
  providerManager.warmVoiceSessionTransport(sessionId, modelId, signal)
}

/**
 * Two-tier sustained-speech prewarm (triggered after >= 500ms of voice activity):
 * 1) Universal 0-cost prewarm across all 14 providers: pin fresh live-lean
 *    metadata (when eligible) and warm runtime asset inventory + prompt/plugin
 *    assembly in memory so Turn 1 skips cold dispatch preparation.
 * 2) OpenAI Responses WS exclusive (when visual sharing or screen-reply mode is
 *    active on a fresh idle session): run Codex-style generate:false KV-cache
 *    prewarm on the frozen Turn-1 configuration.
 */
export async function prewarmVoiceSession(
  sessionId: string,
  input: Readonly<{
    apiProvider: string
    model: string
    thinkingTier: ReasoningTier
    speedTier?: ModelSpeedTier | undefined
    screenReplies: boolean
    visualActive: boolean
  }>,
  signal?: AbortSignal,
): Promise<void> {
  if (!chatRuntimeInitialized || signal?.aborted || !sessionId || !input.model) return
  if (chatDispatchCoordinators.get(sessionId)?.active || getActiveMainSessionOperationOwner(sessionId) !== null) return
  try {
    let sessionMetadata = getSessionMetadata(sessionId) ?? {}
    if (hasExtensionAgentProfile(sessionMetadata) || hasSecretaryProfile(sessionMetadata)) return
    let hasNoPriorHistory = false
    try {
      const db = getDb()
      const owner = resolveHarnessSessionTranscriptOwnerInDatabase(db, sessionId)
      const priorMessages = owner === 'core_v1'
        ? readHbsHarnessCoreSessionMessagePageInDatabase(db, { sessionId, limit: 1, beforeMessageId: null }).messages.length
        : owner === 'unassigned_v1'
          ? 0
          : getMessagePage({ sessionId, limit: 1 }).messages.length
      hasNoPriorHistory = priorMessages === 0
        && sessionMetadata.hbsHarnessCoreToolPrefixV1 === undefined
    } catch (error) {
      console.warn(
        '[ChatRuntime] Failed to inspect prior history during voice prewarm:',
        error instanceof Error ? error.message : String(error),
      )
      hasNoPriorHistory = false
    }
    const orchestratorEnabled = Boolean(readSessionOrchestratorConfig(sessionMetadata)?.enabled)
    const binding = resolveHostBoundWorkspaceBinding(sessionId, undefined, sessionMetadata)
    const projectWorkspacePath = isMainSessionExecutionDirectory(binding) ? undefined : binding?.canonicalPath
    const live = liveCallDisclosure(sessionId)
    let speculativelyPinnedLean = false
    if (
      hasNoPriorHistory
      && live.liveCallId
      && !orchestratorEnabled
      && sessionMetadata[LIVE_LEAN_DISCLOSURE_METADATA_KEY] === undefined
    ) {
      speculativelyPinnedLean = true
      sessionMetadata = { ...sessionMetadata, [LIVE_LEAN_DISCLOSURE_METADATA_KEY]: true }
      persistLiveLeanDisclosurePin(sessionId, 'pin', 'ChatRuntime')
    }
    const promptRoute = {
      backendType: 'native_agent' as const,
      apiProvider: input.apiProvider,
      model: input.model,
    }
    const assembly = await resolveSessionRuntimeAssemblyForDispatch(sessionId, {
      metadata: sessionMetadata,
      workspacePath: projectWorkspacePath ?? null,
      route: promptRoute,
      persistMetadata: false,
      signal,
    })
    if (!assembly || signal?.aborted) return
    const catalogAllowed = sceneAllowsBuiltin(assembly.builtinTools, 'access_tool_catalog')
      && toolPolicyAllows(assembly.capabilityPolicy, 'access_tool_catalog')
    const rolledBackSpeculativeLean = speculativelyPinnedLean && (!catalogAllowed || Boolean(assembly.scene))
    if (rolledBackSpeculativeLean) {
      const { [LIVE_LEAN_DISCLOSURE_METADATA_KEY]: _removed, ...rest } = sessionMetadata
      sessionMetadata = rest
      persistLiveLeanDisclosurePin(sessionId, 'remove', 'ChatRuntime')
    }
    const responsesProviderId = input.apiProvider === 'openai' || input.apiProvider === 'openai-codex'
      ? input.apiProvider
      : undefined
    if (
      !responsesProviderId
      || (!input.visualActive && !input.screenReplies)
      || !hasNoPriorHistory
      || orchestratorEnabled
      || rolledBackSpeculativeLean
      || signal?.aborted
      || chatDispatchCoordinators.get(sessionId)?.active
      || getActiveMainSessionOperationOwner(sessionId) !== null
    ) {
      return
    }
    const appConfig = loadConfig()
    const admittedProviderConfig = admitOpenAIVoiceProviderConfig(
      responsesProviderId,
      sessionId,
      input.model,
      appConfig,
      sessionMetadata,
      assembly.samplingParameters ?? resolveModelTuning(appConfig.modelTuning, promptRoute).samplingParameters,
    )
    if (
      !admittedProviderConfig
      || signal?.aborted
      || chatDispatchCoordinators.get(sessionId)?.active
      || getActiveMainSessionOperationOwner(sessionId) !== null
    ) {
      return
    }
    providerManager.configureForExecutionRoute(Object.freeze({
      kind: 'direct_model',
      backendType: 'native_agent',
      providerId: responsesProviderId,
      modelId: input.model,
      authOwner: 'host',
    }), {
      providerConfig: admittedProviderConfig,
      sessionId,
      persistedState: normalizeProviderSessionStateFromMetadata(sessionMetadata),
    })
    warmVoiceSessionTransport(sessionId, input.model, signal, responsesProviderId)
    const liveLean = Boolean(live.liveCallId && catalogAllowed && isLiveLeanDisclosurePinned(sessionMetadata))
    const prewarmRequest = await buildOpenAIVoiceTurn1PrewarmRequest({
      sessionId,
      model: input.model,
      thinkingTier: input.thinkingTier,
      speedTier: input.speedTier,
      appConfig,
      apiProviderConfig: admittedProviderConfig,
      sessionMetadata,
      assembly,
      binding,
      projectWorkspacePath,
      live,
      liveLean,
      catalogAllowed,
      userMessagesEnabled: Boolean(getMainWindow()),
      signal,
    })
    if (!prewarmRequest || signal?.aborted) return
    await providerManager.prewarmOpenAIVoiceSession(sessionId, input.model, (config) => {
      const wire = createResponsesHarnessModelRequest(config, prewarmRequest, undefined, { allowEmptyHistory: true })
      const { stream: _stream, background: _background, ...requestConfig } = wire
      return requestConfig
    }, signal)
  } catch (error) {
    console.warn(
      '[ChatRuntime] Speculative voice prewarm failed:',
      error instanceof Error ? error.message : String(error),
    )
  }
}

export function initializeChatRuntime(
  windowGetter: () => BrowserWindow | null = () => null,
  pinnedAppLocation?: HostPinnedAppLocation,
) {
  getMainWindow = windowGetter
  hostPinnedAppLocation = pinnedAppLocation ?? null
  if (chatRuntimeInitialized) {
    return
  }
  chatRuntimeInitialized = true
  initializeSessionRuntimeCacheLifecycle()
  installChatTurnControlService({
    completed: async (sessionId, request, result) => {
      if (request.startsWith('delegation:') && (!result.ok || result.outcome?.status === 'incomplete')) secretaryTurnFailed(sessionId, request)
      await completeSecretaryHandoff(sessionId, request, result)
    },
    store: new ChatTurnControlStore(getDb),
    isBusy: (sessionId) => {
      const coordinator = chatDispatchCoordinators.get(sessionId)
      return chatDispatchShuttingDown || !isMainStartupHistoryRecoveryReady()
        || Boolean(coordinator?.active || coordinator?.queue.length)
        || getActiveMainSessionOperationOwner(sessionId) !== null
    },
    assertSession: (sessionId) => {
      const database = getDb()
      const admission = database.transaction(() => inspectOrdinaryChatSessionAdmissibilityInDatabase(database, sessionId))()
      if (admission.status !== 'admissible') throw new Error('chat_turn_control_session_unavailable')
    },
    normalizeSend: normalizeQueuedChatSendRequest,
    normalizeDraft: (value) => {
      const result = normalizeRendererChatUserTurnDraft(value)
      if (!result.ok) throw new Error(result.message ?? result.reasonCode)
      return projectAdmittedUserTurnDraft(result.admission)
    },
    hasMessage: (sessionId, messageId) => getMessagesByIds(sessionId, [messageId]).some(message => message.role === 'user'),
    compact: (sessionId, focusInstruction) => executeManualCompaction(windowGetter, contextCompactionCommandService, { sessionId, mode: 'commit', focusInstruction }),
    isScheduledDeliveryCurrent: send => {
      const check = currentScheduledTaskService()?.checkGoalDelivery(send.sessionId, send.requestId, send.content)
      return !check || check.current && currentChatGoalController()?.allowsScheduledDelivery(send.sessionId, check.origin, 'dispatch') === true
    },
    dispatch: (send, scheduledDelivery) => {
      const projected = projectRendererChatSendParams(send)
      if (!projected.ok) throw new Error('chat_turn_control_invalid_send')
      const handle = beginChatDispatchToSession({ ...projected.params, scheduledDelivery })
      const metadata = getSessionMetadata(send.sessionId)
      if (hasSecretaryProfile(metadata)) {
        const settle = (error?: string) => {
          if (error) secretaryTurnFailed(send.sessionId,send.requestId,error)
          if (error && !metadata?.secretaryBackground) secretaryHistoryChanged(send.sessionId, error)
        }
        void handle.completion.then(result => settle(result.ok ? undefined : String('errorMessage' in result ? result.errorMessage : '消息发送失败。')), error => settle(String(error)))
      }
      return handle
    },
    prepareSteering: async (send, boundary) => {
      const entry = chatDispatchCoordinators.get(send.sessionId)?.active
      if (!entry || entry.abortController.signal.aborted || boundary.signal.aborted
          || createHbsHarnessCoreTurnId(entry.turnProjection.assistantMessageId!) !== boundary.turnId) {
        throw new Error('chat_turn_control_turn_changed')
      }
      const projected = projectRendererChatSendParams(send)
      if (!projected.ok || !projected.params.userTurnAdmission) throw new Error('chat_turn_control_invalid_send')
      const user = projected.params.userTurnAdmission
      const delegated = voiceDelegationForInput(send.sessionId, user.messageId)
      const metadata = createHbsHarnessCoreUserMetadata({
        userMessageId: user.messageId, requestId: send.requestId, displayContent: user.displayContent,
        delegated, quotes: user.quotes, attachments: user.attachments,
      })
      const projectedParts = projectHbsChatMessageToHarnessContent({
        role: 'user',
        content: [projected.params.content, voiceDelegationContext(delegated, send.sessionId, user.messageId, boundary)].filter(Boolean).join('\n\n'),
        images: projectVoiceFrameImages(
          projectProviderPromptImagesFromAttachments(user.attachments), delegated,
          providerManager.getSessionProviderName(send.sessionId), entry.turnProjection.modelId,
        ),
      })
      const manifest = buildHbsUserTurnAttachmentManifest(
        user.messageId,
        metadata,
        projectedParts.filter((part) => part.type === 'image'),
      )
      return { id: user.messageId, metadata, message: [
        ...projectedParts.filter((part) => part.type === 'text'),
        ...(manifest ? [{ type: 'text' as const, text: manifest }] : []),
        ...projectedParts.filter((part) => part.type !== 'text'),
      ] }
    },
    changed: (snapshot) => {
      publishLiveWorkChange(snapshot)
      const win = getMainWindow()
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(CHAT_TURN_CONTROL_CHANGED_CHANNEL, snapshot)
    },
    inputAccepted: (event) => {
      const entry = chatDispatchCoordinators.get(event.sessionId)?.active
      if (!entry?.turnProjection.assistantMessageId) throw new Error('chat_turn_control_turn_changed')
      const history = projectRendererSessionHistoryCommit('chat_user_admission', readAdmittedCoreTurnHistory(event.sessionId, entry, 'running'))
      const win = getMainWindow()
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(CHAT_STEERING_ACCEPTED_CHANNEL, {
        sessionId: event.sessionId, assistantMessageId: entry.turnProjection.assistantMessageId,
        inputMessageId: event.inputMessage.id, history,
      })
    },
    onError: (error) => console.warn('[ChatHandler] Pending message delivery failed:', error),
    replaceHistory: (sessionId, messageId) => {
      publishSessionHistoryRewindCommit(getMainWindow(), 'chat_history_rewind', replaceLatestSessionUserTurn({ sessionId, userMessageId: messageId }))
    },
    restoreHistory: (sessionId, messageId) => {
      const restored = restoreReplacedSessionUserTurn({ sessionId, userMessageId: messageId })
      if (restored) publishSessionHistoryRewindCommit(getMainWindow(), 'chat_history_rewind_undo', restored)
    },
  })
  bindExtensionAgentDispatch(async (sessionId, requestId, request, attachments, metadata, signal) => {
    const { extensionModelRoute, runEphemeralExtensionInference } = await import('../../extensions/extension-agent-inference')
    signal.throwIfAborted()
    const route = extensionModelRoute(request, undefined,
      typeof metadata.extensionInstallationId === 'string' ? metadata.extensionInstallationId : undefined,
      typeof metadata.extensionModelScope === 'string')
    if (request.ephemeral) return runEphemeralExtensionInference(sessionId, requestId, request, attachments, metadata, signal, route)
    const projected = projectRendererChatSendParams({ sessionId, requestId, backendType: 'native_agent', apiProvider: route.apiProvider,
      model: route.model, thinkingTier: route.thinkingTier, content: request.inputText,
      userTurn: { version: 1, messageId: requestId + ':input', displayContent: request.inputText, attachments, quotes: [] } })
    if (!projected.ok) throw new Error('Invalid plugin agent input.')
    const result = await beginChatDispatchToSession({ ...projected.params, emitResponses: false }).completion
    if (!result.ok) throw new Error('errorMessage' in result ? String(result.errorMessage) : 'Plugin agent turn failed.')
    if ('outcome' in result && isRecord(result.outcome) && result.outcome.status === 'incomplete') throw new Error('Plugin agent turn ended before completion.')
    return result.assistantResponseText
  }, handleChatStop)
  bindSecretaryQueue((sessionId, requestId, content, model, attachments, quotes, speedSelection) => {
    const metadata = getSessionMetadata(sessionId)
    const secretary = hasSecretaryProfile(metadata)
    const route = secretary ? secretaryAdmissionRoute(sessionId) : metadata
    const engineering = secretary ? null : readPreferredSessionExecutionRoute(metadata)
    const preferred = secretary ? readPreferredSessionExecutionRoute(route) : undefined
    const speedTier = preferred && !model && metadata?.secretaryBackground === false
      && isRecord(speedSelection) && speedSelection.apiProvider === preferred.apiProvider
      && speedSelection.model === preferred.model && isModelSpeedTier(speedSelection.speedTier)
      ? speedSelection.speedTier : undefined
    const backendType = engineering?.backendType ?? (metadata?.preferredBackendType === 'codex' || metadata?.preferredBackendType === 'claude_code' ? metadata.preferredBackendType : 'native_agent')
    if (secretary && !route?.preferredModelId) throw new Error('请在「设置 → 扩展 → 秘书」选择可用的默认对话模型。')
    const send = normalizeQueuedChatSendRequest(hydrateSessionExecutionRoute({
      sessionId, requestId, content, backendType, model: model ?? engineering?.selectionId ?? (typeof route?.preferredModelId === 'string' ? route.preferredModelId : undefined),
      apiProvider: engineering?.apiProvider ?? (typeof route?.preferredApiProvider === 'string' ? route.preferredApiProvider : undefined),
      ...(speedTier ? { speedTier } : {}),
      thinkingTier: readReasoningTier(route?.preferredThinkingTier),
      userTurn: { version: 1, messageId: requestId + ':input', displayContent: content, attachments: attachments ?? [], quotes: quotes ?? [] },
    }, route))
    const queue = currentChatTurnControlService()
    if (!queue) throw new Error('secretary_queue_unavailable')
    queue.enqueue({ type: 'enqueue', sessionId, mode: 'queue', send })
  })
  installScheduledTaskService({
    database: getDb,
    isOnline: () => net.isOnline(),
    subscribeResume: callback => {
      powerMonitor?.on('resume',callback)
      return () => { powerMonitor?.removeListener('resume',callback) }
    },
    afterResume: () => {
      void resumeResearch().catch(() => {})
      void syncSecretaryWorkAfterResume()
        .catch(error => console.warn('[Secretary] Resume:', error))
    },
    deliver: (task, requestId, meta) => {
      if (deliverPersonalAutomation(task, requestId)) return
      if (deliverBackgroundTask(task, requestId, meta.scheduledAt)) return
      if (deliverPluginAutomation(task,requestId,meta.scheduledAt)) return
      if (deliverSecretaryRoutine(task, requestId, meta)) return
      assertAgentTaskSessionAvailable(task.sessionId)
      if (task.goalOrigin) {
        const goals = currentChatGoalController()
        if (!goals) throw new Error('schedule_chat_queue_unavailable')
        if (!goals.allowsScheduledDelivery(task.sessionId, task.goalOrigin)) throw new Error('schedule_goal_suspended')
      }
      const child = currentAgentTaskService()?.documentForChild(task.sessionId)
      if (child) { currentAgentTaskService()!.followup(child.parentSessionId, child.id, requestId, task.prompt); return }
      const metadata = getSessionMetadata(task.sessionId)
      const send = normalizeQueuedChatSendRequest(hydrateSessionExecutionRoute({
        sessionId: task.sessionId, requestId, content: task.prompt, backendType: 'native_agent',
        thinkingTier: readReasoningTier(metadata?.preferredThinkingTier),
        userTurn: { version: 1, messageId: `${requestId}:input`, displayContent: task.prompt, attachments: [], quotes: [] },
      }, metadata))
      const queue = currentChatTurnControlService()
      if (!queue) throw new Error('schedule_chat_queue_unavailable')
      queue.enqueue({ type: 'enqueue', sessionId: task.sessionId, mode: 'queue', send }, { scheduledDelivery: true })
    },
    onError: error => console.warn('[ScheduledTask]', error),
  }, () => {
    if (getDb().prepare("SELECT 1 FROM sqlite_master WHERE name='plugin_automations'").get()) bindPluginAutomations()
    startBackgroundTasks()
    recoverPersonalAutomations()
  })
  installChatGoalController({
    store: new ChatTurnControlStore(getDb),
    assertSession: (sessionId) => {
      const database = getDb()
      const admission = database.transaction(() => inspectOrdinaryChatSessionAdmissibilityInDatabase(database, sessionId))()
      if (admission.status !== 'admissible') throw new Error('chat_goal_session_unavailable')
    },
    normalizeSend: normalizeQueuedChatSendRequest,
    readUser: (sessionId, messageId) => {
      const user = getMessagesByIds(sessionId, [messageId])[0]
      return user?.role === 'user' ? { id: user.id, content: user.content, timestamp: user.timestamp } : null
    },
    isBusy: (sessionId) => {
      const coordinator = chatDispatchCoordinators.get(sessionId)
      return chatDispatchShuttingDown || !isMainStartupHistoryRecoveryReady()
        || Boolean(coordinator?.active || coordinator?.queue.length) || getActiveMainSessionOperationOwner(sessionId) !== null
    },
    userMessagesPending: (sessionId) => currentChatTurnControlService()?.hasPendingUserWork(sessionId) === true,
    hasActiveAgentTasks: (sessionId, goalId) => currentAgentTaskService()?.activeForGoal(sessionId, goalId) === true
      || currentStageWorkflowService()?.activeForGoal(sessionId, goalId) === true,
    changed: (sessionId) => currentChatTurnControlService()?.goalsChanged(sessionId),
    onError: (error) => console.warn('[ChatHandler] Goal control failed:', error),
    interrupt: async (sessionId, goalId, turnIds, completingTurnId) => {
      const active = chatDispatchCoordinators.get(sessionId)?.active
      const completion = active?.params.goalWork?.goalId === goalId
        && (!completingTurnId || !active.turnProjection.assistantMessageId
          || createHbsHarnessCoreTurnId(active.turnProjection.assistantMessageId) !== completingTurnId) ? active : undefined
      if (completion) {
        interruptDispatch(completion, 'The user paused or cancelled the goal.')
        // The active entry owns its cancellation and durable terminal. Do not
        // stop the whole session or cancel queued human messages.
      }
      const workflows = currentStageWorkflowService()
      if (workflows) for (const workflow of workflows.list(sessionId).filter(value => value.goalId === goalId && value.status !== 'completed' && value.status !== 'cancelled')) {
        const type = currentChatGoalController()?.readCurrent(sessionId)?.status === 'ended' ? 'cancel' : 'pause'
        await workflows.action({ type, sessionId, workflowId: workflow.id, requestId: `goal-stop:${goalId}:${workflow.revision}` })
      }
      await Promise.all([
        completion?.promise,
        currentAgentTaskService()?.revokeTurns(sessionId, turnIds),
        cancelProviderNeutralCommandTurns(sessionId, turnIds),
      ])
    },
    dispatch: (goal, work) => {
      if (goal.initialPending && goal.initialSend) {
        const projected = projectRendererChatSendParams(goal.initialSend)
        if (!projected.ok) throw new Error('chat_goal_initial_send_invalid')
        let params = projected.params
        if (goal.resumeRequested) {
          const selection: Pick<DispatchChatParams, 'apiProvider' | 'model' | 'backendType'> = {}
          const preferred = hydrateSessionExecutionRoute(selection, getSessionMetadata(goal.sessionId))
          params = { ...params, ...(preferred.apiProvider ? { apiProvider: preferred.apiProvider } : {}), ...(preferred.model ? { model: preferred.model } : {}) }
        }
        return beginChatDispatchToSession({ ...params, goalWork: work })
      }
      const database = getDb()
      const { latest, latestUser, user } = database.transaction(() => {
        const core = resolveHarnessSessionTranscriptOwnerInDatabase(database, goal.sessionId) === 'core_v1'
        const turn = core ? database.prepare(`SELECT turn_id AS id, status, input_message_id AS inputMessageId,
          outcome_json IS NOT NULL AS hasOutcome FROM hbs_harness_core_turns
          WHERE session_id=? ORDER BY turn_ordinal DESC LIMIT 1`).get(goal.sessionId) as
          { id: string; status: string; inputMessageId: string; hasOutcome: number } | undefined : undefined
        const tail = core && !turn ? database.prepare(`SELECT id, role FROM messages WHERE session_id=?
          ORDER BY history_sequence DESC LIMIT 1`).get(goal.sessionId) as { id: string; role: string } | undefined : undefined
        const inputId = turn?.inputMessageId ?? (tail?.role === 'user' ? tail.id : goal.sourceMessageId)
        const lastUser = database.prepare(`SELECT id, timestamp FROM messages WHERE session_id=? AND role='user'
          AND is_complete=1 ORDER BY history_sequence DESC LIMIT 1`).get(goal.sessionId) as { id: string; timestamp: number } | undefined
        return { latest: turn, latestUser: lastUser, user: getMessagesByIds(goal.sessionId, [inputId], { imageRead: 'text' })[0] }
      })()
      if (user?.role !== 'user') throw new Error('chat_goal_source_missing')
      if (latest?.status === 'running') throw new Error('chat_goal_turn_unsettled')
      if (latest && (latest.status !== 'completed' || latest.hasOutcome) && !goal.resumeRequested) throw new Error('chat_goal_turn_requires_resume')
      const approvalSource = currentChatGoalController()?.approvalSource(work, latestUser)
      return beginChatDispatchToSession({
        sessionId: goal.sessionId, requestId: `goal:${work.workId}`, userMessageId: user.id,
        content: user.content, rawUserContent: user.content, goalWork: work,
        ...(latest ? {} : { rendererUserTurnClaim: 'existing' as const }),
        goalContinuation: { goalId: goal.id, ...(latest ? { fromTurnId: latest.id } : {}),
          allowInterrupted: goal.resumeRequested, ...(approvalSource ? { approvalSourceMessageId: approvalSource.id } : {}) },
      })
    },
  })
  installAgentTaskService({
    store: new AgentTaskStore(getDb),
    assertSession: (sessionId) => {
      assertAgentTaskSessionAvailable(sessionId)
      if (getActiveMainSessionOperationOwner(sessionId) === 'history_mutation') throw new Error('agent_task_session_history_busy')
    },
    isTurnActive: (sessionId, turnId) => {
      const database = getDb()
      return database.transaction(() => resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId) === 'core_v1'
        && Boolean(database.prepare('SELECT 1 FROM hbs_harness_core_turns WHERE session_id=? AND turn_id=?').get(sessionId, turnId)))()
    },
    adapter: createNativeAgentTaskAdapter({
      dispatch: (input) => {
        const origin = voiceDelegationForInput(input.sessionId, input.userMessageId)
        const frame = origin?.callId ? livePerception.latest(input.sessionId, origin.callId) : undefined
        const projected = projectRendererChatSendParams({ sessionId: input.sessionId, requestId: input.requestId, content: input.content,
          backendType: 'native_agent', apiProvider: input.apiProvider, ...(input.model ? { model: input.model } : {}),
          thinkingTier: input.thinkingTier, ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
          userTurn: { version: 1, messageId: input.userMessageId, displayContent: input.content, attachments: liveFrameAttachments(frame), quotes: [] } })
        if (!projected.ok) throw new Error('agent_task_dispatch_invalid')
        return beginChatDispatchToSession({
          ...projected.params,
          agentTaskWork: input.work,
          ...(input.finalOutput ? { finalOutput: input.finalOutput } : {}),
        })
      },
      stop: async (sessionId) => {
        currentStageWorkflowService()?.revokeSession(sessionId)
        await handleChatStop(sessionId)
        await currentAgentTaskService()?.revokeSession(sessionId, false)
        const proof = await quiesceProviderNeutralCommandSessionScopes([{ sessionId }])
        proof.release()
      },
      drainChildren: async (sessionId, work, signal) => {
        await currentStageWorkflowService()?.drainForParent(sessionId, signal)
        await currentAgentTaskService()?.drainChildren(sessionId, work, signal)
      },
      drainBackground: waitForAgentBackgroundWork,
    }),
    reported: publishLiveWorkChange,
    changed: (task) => {
      publishLiveWorkChange(task)
      try {
        const win = getMainWindow()
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(AGENT_TASK_CHANGED_CHANNEL, { sessionId: task.rootSessionId, taskId: task.id, revision: task.revision })
          if (task.parentSessionId !== task.rootSessionId) win.webContents.send(AGENT_TASK_CHANGED_CHANNEL, { sessionId: task.parentSessionId, taskId: task.id, revision: task.revision })
        }
      } catch (error) { console.warn('[AgentTask] UI notification failed:', error) }
      try { currentChatGoalController()?.observeAgentTask(task) }
      catch (error) { console.warn('[AgentTask] Goal observation failed:', error) }
      try { currentStageWorkflowService()?.observeAgentTask(task) }
      catch (error) { console.warn('[AgentTask] Workflow observation failed:', error) }
      sessionInboxWakeArbiter?.wake(task.parentSessionId)
    },
    onError: (error) => console.warn('[AgentTask]', error),
  })
  installStageWorkflowService({
    store: new StageWorkflowStore(getDb), agents: currentAgentTaskService()!,
    assertSession: assertAgentTaskSessionAvailable,
    validate: (workflow) => {
      assertAgentTaskSessionAvailable(workflow.rootSessionId)
      assertAgentTaskSessionAvailable(workflow.parentSessionId)
      assertAgentTaskAuthorization(workflow.authorization)
      for (const sessionId of [workflow.rootSessionId, workflow.parentSessionId]) {
        if (getActiveMainSessionOperationOwner(sessionId) === 'history_mutation') throw new Error('stage_workflow_session_history_busy')
      }
    },
    changed: workflow => {
      try {
        const win = getMainWindow()
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(STAGE_WORKFLOW_CHANGED_CHANNEL, { sessionId: workflow.rootSessionId, workflowId: workflow.id, revision: workflow.revision })
          if (workflow.parentSessionId !== workflow.rootSessionId) win.webContents.send(STAGE_WORKFLOW_CHANGED_CHANNEL, { sessionId: workflow.parentSessionId, workflowId: workflow.id, revision: workflow.revision })
        }
      } catch (error) { console.warn('[StageWorkflow] UI notification failed:', error) }
      try {
        if (workflow.goalId) currentChatGoalController()?.delegatedWorkChanged(workflow.rootSessionId, workflow.goalId)
      } catch (error) { console.warn('[StageWorkflow] Goal notification failed:', error) }
      sessionInboxWakeArbiter?.wake(workflow.parentSessionId)
    },
    onError: error => console.warn('[StageWorkflow]', error),
  })
  unsubscribeTurnControlOperations = subscribeMainSessionOperationChanges(sessionId => {
    currentChatTurnControlService()?.activityChanged(sessionId)
    currentChatGoalController()?.wake(sessionId)
    backgroundCommandResumeController?.wake(sessionId)
    sessionInboxWakeArbiter?.wake(sessionId)
  })
  const isSessionBusyForAutoWake = (sessionId: string) => {
    const coordinator = chatDispatchCoordinators.get(sessionId)
    return chatDispatchShuttingDown || !isMainStartupHistoryRecoveryReady()
      || Boolean(coordinator?.active || coordinator?.queue.length)
      || getActiveMainSessionOperationOwner(sessionId) !== null
      || currentChatTurnControlService()?.hasPendingUserWork(sessionId) === true
  }
  backgroundCommandResumeController = createChatBackgroundCommandResumeController({
    allowCrossUserTurnResume: true,
    hasLiveComposerDraft: (sessionId) => {
      try { return hasActiveSessionComposerDraft(getDb(), sessionId) } catch { return false }
    },
    canResume: (sessionId, sourceTurnId) => currentChatGoalController()?.ownsTurn(sessionId, sourceTurnId) !== true
      && (!currentAgentTaskService()?.documentForChild(sessionId) || Boolean(currentAgentTaskService()?.activeWorkForChild(sessionId))),
    isBusy: isSessionBusyForAutoWake,
    readState: (sessionId) => {
      const workspace = resolveHostBoundWorkspaceBinding(sessionId, undefined, getSessionMetadata(sessionId))
      const database = getDb()
      return {
        snapshot: database.transaction(() => readCoreWakeStateInDatabase(database, sessionId))(),
        workspacePath: workspace?.canonicalPath,
        runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
        stopEpoch: readSessionWakeState(database, sessionId).stopEpoch,
      }
    },
    dispatch: async (request) => {
      const user = getMessagesByIds(request.sessionId, [request.userMessageId])[0]
      if (user?.role !== 'user') return
      return await dispatchChatToSession({
        sessionId: request.sessionId,
        requestId: randomUUID(),
        userMessageId: user.id,
        content: user.content,
        rawUserContent: user.content,
        agentTaskWork: currentAgentTaskService()?.activeWorkForChild(request.sessionId),
        // Rebuild normal session selections, preserving an original caller's
        // explicit restriction. The broker omits separately bound management tools.
        // Older turns did not retain the caller selection; keep their old scope.
        allowedTools: request.toolSelection
          ? request.toolSelection.allowedTools && [...request.toolSelection.allowedTools]
          : [...getCapabilityBroker().snapshot(request.sessionId).activeTools],
        runtimeTaskContinuation: {
          fromTurnId: request.fromTurnId,
          notificationId: request.notificationId,
          workspacePath: request.workspacePath,
        },
      })
    },
    onError: (error) => console.warn('[ChatHandler] Background command continuation failed:', error),
  })
  unsubscribeComposerDraftResume = subscribeSessionComposerDraftChanged((sessionId) => {
    backgroundCommandResumeController?.wake(sessionId)
  })
  sessionInboxWakeArbiter = createSessionInboxWakeArbiter({
    resolveDatabase: getDb,
    isBusy: isSessionBusyForAutoWake,
    hasPendingInteraction: (sessionId) => {
      try {
        return currentAgentTaskService()?.list(sessionId).some(
          task => task.executions.some(
            execution => execution.waitReason === 'approval' || execution.waitReason === 'question',
          ),
        ) === true
      } catch {
        return false
      }
    },
    readSessionSnapshot: (database, sessionId) => (
      database.transaction(() => readCoreWakeStateInDatabase(database, sessionId))()
    ),
    canWakeSession: (sessionId) => {
      try {
        assertAgentTaskSessionAvailable(sessionId)
      } catch {
        return false
      }
      return !currentAgentTaskService()?.documentForChild(sessionId)
        || Boolean(currentAgentTaskService()?.activeWorkForChild(sessionId))
    },
    isTurnOwnedByGoal: (sessionId, sourceTurnId) => (
      currentChatGoalController()?.ownsTurn(sessionId, sourceTurnId) === true
    ),
    isWorkflowNodeTask: (sessionId, taskId) => (
      currentStageWorkflowService()?.isWorkflowNodeTask(sessionId, taskId) === true
    ),
    isExecutionSourceRevoked: (_database, taskId, executionId) => (
      currentAgentTaskService()?.isExecutionSourceRevoked(taskId, executionId) === true
    ),
    allowCrossUserTurnResume: true,
    dispatch: async (request) => {
      const user = getMessagesByIds(request.sessionId, [request.userMessageId])[0]
      if (user?.role !== 'user') return
      return await dispatchChatToSession({
        sessionId: request.sessionId,
        requestId: request.dispatchId,
        userMessageId: user.id,
        content: user.content,
        rawUserContent: user.content,
        agentTaskWork: currentAgentTaskService()?.activeWorkForChild(request.sessionId),
        allowedTools: request.toolSelection
          ? request.toolSelection.allowedTools && [...request.toolSelection.allowedTools]
          : [...getCapabilityBroker().snapshot(request.sessionId).activeTools],
        inboxContinuation: {
          fromTurnId: request.fromTurnId,
          eventIds: request.eventIds,
        },
      })
    },
    onError: (error) => console.warn('[ChatHandler] Session inbox wake continuation failed:', error),
  })
  installGlobalSessionInboxWakeArbiter(sessionInboxWakeArbiter)
  unregisterSessionRuntimeAuthorityRevoker = registerMainSessionRuntimeAuthorityRevoker((revocation) => {
    if (revocation.reason === 'history_rewound') {
      // An edit replaced the latest turn/segment: only work that segment started stops.
      const turnIds = revocation.archivedTurnIds ?? []
      const rewindOptions = {
        ...(revocation.archivedMessageIds ? { archivedMessageIds: revocation.archivedMessageIds } : {}),
        ...(revocation.archivedToolCallIds ? { archivedToolCallIds: revocation.archivedToolCallIds } : {}),
      }
      currentStageWorkflowService()?.revokeTurns(revocation.sessionId, turnIds, rewindOptions)
      void currentAgentTaskService()?.revokeTurns(revocation.sessionId, turnIds, rewindOptions)
        .catch(error => console.warn('[AgentTask] Turn retirement failed:', error))
      currentChatGoalController()?.handleHistoryRewound(revocation.sessionId, {
        archivedTurnIds: turnIds,
        ...(revocation.archivedMessageIds ? { archivedMessageIds: revocation.archivedMessageIds } : {}),
      })
      void revokeChatSessionRuntimeAuthority(revocation.sessionId, revocation.reason)
        .catch((error) => console.warn('[ChatHandler] Failed to release revoked session route:', error))
      return
    }
    if (revocation.reason !== 'chat_generation_stopped') currentStageWorkflowService()?.revokeSession(revocation.sessionId)
    if (revocation.reason !== 'chat_generation_stopped') void currentAgentTaskService()?.revokeSession(revocation.sessionId)
      .catch(error => console.warn('[AgentTask] Session retirement failed:', error))
    if (!chatDispatchShuttingDown) {
      currentChatTurnControlService()?.pause(revocation.sessionId,
        revocation.reason === 'chat_generation_stopped' ? 'user_stopped' : 'session_changed')
      currentChatGoalController()?.pause(revocation.sessionId,
        revocation.reason === 'chat_generation_stopped' ? 'user_stopped' : 'session_changed')
    }
    // Cancellation and Provider retirement happen synchronously before this
    // callback returns. Network-route disposal may finish asynchronously, but
    // it cannot preserve a revoked dispatch or mutation policy.
    void revokeChatSessionRuntimeAuthority(revocation.sessionId, revocation.reason)
      .catch((error) => console.warn('[ChatHandler] Failed to release revoked session route:', error))
  })
}

function loadPersistedProviderState(sessionId: string): ProviderSessionState | null {
  return normalizeProviderSessionStateFromMetadata(getSessionMetadata(sessionId))
}

/** Let the normal command-completion continuation settle before declaring the child finished. */
async function waitForAgentBackgroundWork(sessionId: string, work: AgentTaskWork, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let checking = false, closed = false, wasWaiting = false
    let unsubscribeTasks = () => {}, unsubscribeOperations = () => {}
    const clean = () => { closed = true; unsubscribeTasks(); unsubscribeOperations(); signal.removeEventListener('abort', abort) }
    const abort = () => { clean(); reject(signal.reason ?? new Error('agent_task_interrupted')) }
    const check = () => {
      if (checking || closed) return
      checking = true
      setImmediate(() => {
        checking = false
        if (closed) return
        try {
          resolveAgentTaskWork(work, sessionId)
          const workspace = resolveHostBoundWorkspaceBinding(sessionId, undefined, getSessionMetadata(sessionId))
          const commandRunning = workspace ? hasBlockingOneShotProviderNeutralCommandTasks({ sessionId, workspacePath: workspace.canonicalPath }) : false
          const coordinator = chatDispatchCoordinators.get(sessionId)
          if (!commandRunning && !coordinator?.active && !coordinator?.queue.length && getActiveMainSessionOperationOwner(sessionId) === null) {
            clean(); if (wasWaiting) currentAgentTaskService()?.waiting(work); resolve()
          } else if (!wasWaiting) { wasWaiting = true; currentAgentTaskService()?.waiting(work, 'background') }
        } catch (error) { clean(); reject(error) }
      })
    }
    unsubscribeTasks = subscribeProviderNeutralCommandTaskUpdates(update => { if (update.sessionId === sessionId) check() })
    unsubscribeOperations = subscribeMainSessionOperationChanges(changed => { if (changed === sessionId) check() })
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort(); else check()
  })
}

function persistProviderState(sessionId: string, state: ProviderSessionState | null) {
  const encoded = buildProviderSessionStateMetadata({ sessionId, state })
  patchMainSessionMetadataFields(sessionId, state
    ? {
        set: {
          [PROVIDER_RUNTIME_STATE_KEY]: encoded[PROVIDER_RUNTIME_STATE_KEY],
          [PROVIDER_SESSION_STATE_KEY]: encoded[PROVIDER_SESSION_STATE_KEY],
        },
      }
    : { remove: [PROVIDER_RUNTIME_STATE_KEY, PROVIDER_SESSION_STATE_KEY] })
}

const dispatchAdmittedChatToSession = createAdmittedChatDispatcher({
  getMainWindow: () => getMainWindow(),
  emitChatDispatchAdmissionError,
  providerManager,
  loadPersistedProviderState,
  persistProviderState,
  requestCommandApproval: chatPermissionRuntimeController.requestCommandApproval,
})
type SessionChatDispatchCoordinator = {
  generation: number
  active?: ChatDispatchEntry
  queue: ChatDispatchEntry[]
}

// Follow-up turns wait for the active owner or an explicit session lifecycle cancellation.
// A wall-clock expiry can discard a valid coding turn while the owner is still settling.
const chatDispatchCoordinators = new Map<string, SessionChatDispatchCoordinator>()
// The session lease covers the active dispatch. Follow-ups have their own
// completion promise even while waiting for the preceding turn to settle.
registerAppShutdownActivity(sink => {
  for (const coordinator of chatDispatchCoordinators.values()) {
    for (const entry of coordinator.queue) if (entry.state === 'queued') sink.operation(entry)
  }
})
let chatDispatchShuttingDown = false
let chatHandlerShutdownPromise: Promise<void> | undefined
let backgroundCommandResumeController: ReturnType<typeof createChatBackgroundCommandResumeController> | undefined
let sessionInboxWakeArbiter: SessionInboxWakeArbiter | undefined
let unsubscribeComposerDraftResume: (() => void) | undefined

function emitChatDispatchAdmissionError(
  params: DispatchChatParams,
  sessionId: string,
  errorCode: ChatDispatchAdmissionErrorCode,
  message: string,
  assistantMessageId?: string,
  turnAdmitted = false,
) {
  const win = getMainWindow()
  const requestId = readMetadataString(params.requestId)
  const userMessageId = readMetadataString(
    params.userMessageId,
    CHAT_USER_TURN_MESSAGE_ID_MAX_BYTES,
  )
  const continuationMessageId = readMetadataString(
    params.continuation?.messageId
      ?? (!turnAdmitted
        ? (params.samplingRetry?.assistantMessageId ?? params.interruptedContinuation?.assistantMessageId)
        : undefined),
  )
  let emitted = false
  if (win && params.emitResponses !== false) {
    try {
      const windowDestroyed = typeof win.isDestroyed === 'function' && win.isDestroyed()
      const webContentsDestroyed = typeof win.webContents.isDestroyed === 'function'
        && win.webContents.isDestroyed()
      if (!windowDestroyed && !webContentsDestroyed) {
        emitRendererChatResponse(win, {
          type: 'error',
          code: errorCode,
          sessionId,
          message,
          ...(assistantMessageId && (turnAdmitted || !continuationMessageId)
            ? { messageId: assistantMessageId }
            : {}),
          ...(requestId ? { requestId } : {}),
          ...(userMessageId ? { userMessageId } : {}),
          ...(continuationMessageId
            ? { continuationMessageId }
            : {}),
        })
        emitted = true
      }
    } catch (error) {
      console.warn('[ChatHandler] Failed to emit dispatch admission error:', error)
    }
  }
  return markChatDispatchTerminalProjection({
    ok: false as const,
    errorCode,
    errorMessage: message,
    assistantResponseText: '',
  }, emitted)
}

function settleQueuedChatDispatch(
  entry: ChatDispatchEntry,
  errorCode: ChatDispatchAdmissionErrorCode,
  message: string,
) {
  if (entry.state !== 'queued') return
  entry.revoked = true
  entry.abortController.abort()
  entry.state = 'settled'
  const failure = emitChatDispatchAdmissionError(
    entry.params,
    entry.params.sessionId.trim(),
    errorCode,
    message,
  )
  resolveChatDispatchAdmission(entry, failure)
  entry.resolve(failure)
}

function promoteNextChatDispatch(
  sessionId: string,
  coordinator: SessionChatDispatchCoordinator,
) {
  while (!coordinator.active && coordinator.queue.length > 0) {
    const next = coordinator.queue.shift()!
    if (next.state !== 'queued') continue
    if (chatDispatchShuttingDown || isAppShutdownCommitted() || next.generation !== coordinator.generation) {
      settleQueuedChatDispatch(
        next,
        'chat_session_dispatch_cancelled',
        'The queued provider dispatch was cancelled before it started.',
      )
      continue
    }
    if (startChatDispatch(sessionId, coordinator, next)) return
  }
  if (!coordinator.active && coordinator.queue.length === 0) {
    chatDispatchCoordinators.delete(sessionId)
  }
}

function emitSessionHistoryCommit(
  source: ChatSessionHistoryCommitSource,
  mutation: DbSessionHistoryMutationWithSessionResult,
): void {
  if (currentAgentTaskService()?.documentForChild(mutation.session.id)) {
    currentAgentTaskService()?.transcriptChanged(mutation.session.id)
  }
  const win = getMainWindow()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  try {
    emitProtocolMessage(win, { ...projectRendererSessionHistoryCommit(source, mutation) })
  } catch (error) {
    console.warn(`[ChatHandler] Failed to emit ${source} history commit:`, error)
  }
}

/** A reminder observes an admitted task; projection or notification failure cannot settle it. */
function publishAdmittedChatTerminal(sessionId: string, entry: ChatDispatchEntry, kind: 'completed' | 'incomplete' | 'failed'): void {
  if (!entry.userDurablyCommitted || entry.params.emitResponses === false) return
  const id = entry.requestId ?? entry.turnProjection.assistantMessageId ?? entry.userMessageId
  if (!id) return
  try {
    if (isInternalChatSession(getSessionMetadata(sessionId)) || currentAgentTaskService()?.documentForChild(sessionId)) return
    const window = getMainWindow()
    if (window && !window.isDestroyed()) publishWorkbenchAttention({ window, kind, sessionId, id, ...(entry.turnProjection.assistantMessageId ? {assistantMessageId:entry.turnProjection.assistantMessageId} : {}) })
  } catch (error) { console.warn('[ChatHandler] Could not present committed task attention:', error) }
}

function projectUnhandledChatDispatchFailure(
  sessionId: string,
  entry: ChatDispatchEntry,
  error: unknown,
): ChatDispatchAdmissionFailure {
  const canonicalFailure = describeCanonicalUserTurnAdmissionFailure(error)
  if (canonicalFailure) return emitChatDispatchAdmissionError(
    entry.params, sessionId, ...canonicalFailure, entry.turnProjection.assistantMessageId, entry.userDurablyCommitted)
  console.error('[ChatHandler] Unhandled chat dispatch failure:', error)
  const message = 'The chat dispatch failed before a terminal result was produced.'
  return emitChatDispatchAdmissionError(
    entry.params,
    sessionId,
    'chat_dispatch_internal_error',
    message,
    entry.turnProjection.assistantMessageId,
    entry.userDurablyCommitted,
  )
}

function projectAssistantTerminalCommitFailure(
  sessionId: string,
  entry: ChatDispatchEntry,
): ChatDispatchAdmissionFailure {
  const message = 'The assistant response could not be committed to durable history.'
  return emitChatDispatchAdmissionError(
    entry.params,
    sessionId,
    'assistant_turn_terminal_commit_failed',
    message,
    entry.turnProjection.assistantMessageId,
    true,
  )
}

function projectSessionTranscriptOwnerUnavailable(
  sessionId: string,
  entry: ChatDispatchEntry,
): ChatDispatchAdmissionFailure {
  return emitChatDispatchAdmissionError(
    entry.params,
    sessionId,
    'chat_session_transcript_owner_unavailable',
    'The session transcript is not available to the admitted HBS writer.',
    entry.turnProjection.assistantMessageId,
    true,
  )
}

function projectUncommittedChatDispatchAdmission(
  result: ChatDispatchResult,
): ChatDispatchAdmissionFailure {
  if (result.ok) {
    throw new Error('chat_dispatch_completed_without_transcript_admission')
  }
  const resultRecord = result as unknown as Record<string, unknown>
  const resultCode = readMetadataString(resultRecord.errorCode)
  const errorCode: ChatDispatchAdmissionErrorCode =
    resultCode === 'chat_dispatch_runtime_shutting_down'
    || resultCode === 'chat_dispatch_history_recovery_unavailable'
    || resultCode === 'chat_dispatch_invalid_request'
    || resultCode === 'chat_dispatch_direct_model_required'
    || resultCode === 'chat_dispatch_internal_error'
    || resultCode === 'runtime_task_notification_claim_rejected'
    || resultCode === 'chat_session_dispatch_cancelled'
    || resultCode === 'chat_session_dispatch_in_progress'
    || resultCode === 'chat_session_dispatch_replay_diverged'
    || resultCode === 'chat_session_transcript_owner_unavailable'
    || resultCode === 'chat_session_core_route_unsupported'
    || resultCode === 'assistant_turn_terminal_commit_failed'
      ? resultCode
      : 'chat_dispatch_invalid_request'
  return {
    ok: false,
    errorCode,
    errorMessage: readMetadataString(resultRecord.errorMessage, 4_096)
      ?? 'The provider dispatch ended before its user turn was durably admitted.',
    assistantResponseText: '',
  }
}

async function failClosedAfterAssistantTerminalPersistence(
  sessionId: string,
  entry: ChatDispatchEntry,
  failure: 'commit_failed' | 'transcript_owner_unavailable',
): Promise<ChatDispatchAdmissionFailure> {
  try {
    revokeChatDispatchEntryRuntimeAuthority(entry, 'assistant_turn_commit_failed')
  } catch (error) {
    console.error('[ChatHandler] Failed to revoke runtime after terminal commit failure:', error)
  }
  if (!entry.revoked) {
    cancelQueuedChatDispatchesForSession(
      sessionId,
      failure === 'transcript_owner_unavailable'
        ? 'The provider dispatch was cancelled because transcript ownership changed.'
        : 'The provider dispatch was cancelled because assistant history could not be committed.',
      true,
      true,
    )
  }
  if (!chatRuntimeInitialized) {
    try {
      await revokeChatSessionRuntimeAuthority(sessionId, 'assistant_turn_commit_failed')
    } catch (error) {
      console.error('[ChatHandler] Failed to release runtime after terminal commit failure:', error)
    }
  }
  return failure === 'transcript_owner_unavailable'
    ? projectSessionTranscriptOwnerUnavailable(sessionId, entry)
    : projectAssistantTerminalCommitFailure(sessionId, entry)
}

function startChatDispatch(
  sessionId: string,
  coordinator: SessionChatDispatchCoordinator,
  entry: ChatDispatchEntry,
): boolean {
  const operationAdmission = tryAcquireChatSessionOperation({
    sessionId,
    owner: 'chat_dispatch',
    inputMessageId: entry.userMessageId,
    readRetryAt: () => {
      if (entry.revoked || entry.abortController.signal.aborted || entry.coreTerminalCommitted) return
      const recovery = normalizeProviderRecoveryState(entry.turnProjection.metadata?.providerRecovery)
      if (recovery?.status === 'waiting') return recovery.retryAt
    },
  })
  if (!operationAdmission.ok) {
    settleQueuedChatDispatch(
      entry,
      'chat_session_dispatch_in_progress',
      operationAdmission.activeOwner === 'manual_context_compaction'
        ? 'Manual context compaction is already active for this session.'
        : operationAdmission.activeOwner === 'history_mutation'
          ? 'A session history mutation is already active for this session.'
          : 'A Provider dispatch is already active for this session.',
    )
    return false
  }
  entry.sessionOperationLease = operationAdmission.lease
  let transcriptLifecycle: AdmittedChatTranscriptLifecycle
  try {
    entry.params.contextInputPolicy = readConversationInputBudgetPolicy(getSessionMetadata(sessionId))
    const observedOwner = observeChatSessionTranscriptOwner(sessionId, entry)
    entry.sessionTranscriptOwner = observedOwner
    transcriptLifecycle = createAdmittedChatTranscriptLifecycle(
      sessionId,
      entry,
      observedOwner,
      emitSessionHistoryCommit,
    )
  } catch (error) {
    entry.sessionOperationLease.release()
    entry.sessionOperationLease = undefined
    const replayDiverged = error instanceof CanonicalUserTurnAdmissionError
      && error.code === 'chat_user_turn_replay_diverged'
    const transcriptOwnerUnavailable = error instanceof ChatSessionTranscriptOwnerUnavailableError
    settleQueuedChatDispatch(
      entry,
      transcriptOwnerUnavailable
        ? 'chat_session_transcript_owner_unavailable'
        : replayDiverged
        ? 'chat_session_dispatch_replay_diverged'
        : 'chat_dispatch_invalid_request',
      transcriptOwnerUnavailable
        ? 'The session transcript is not available to the HBS chat writer.'
        : replayDiverged
        ? 'A repeated user-message identifier carried different canonical content.'
        : 'The canonical user turn could not be committed.',
    )
    return false
  }
  entry.state = 'active'
  coordinator.active = entry
  // Keep runtime/context preparation off the chat:send IPC stack. Admission is
  // acknowledged only after the selected transcript writer commits the user.
  setImmediate(() => {
    void (async () => {
      let terminalPersistenceFailed = false
      let turnControlSucceeded = false
      let automaticSuccessor: ChatDispatchEntry | undefined
      try {
        const settlement = await settleChatDispatchWithStop({
          run: async () => {
            try {
              if (entry.revoked || entry.abortController.signal.aborted) {
                return cancelledChatDispatchResult()
              }
              activateAdmittedChatTurnProjection(entry.turnProjection)
              const goals = currentChatGoalController()
              if (entry.params.scheduledDelivery && !entry.params.goalWork) {
                // Ownership can change between dequeue and this asynchronous admission.
                const check = currentScheduledTaskService()?.checkGoalDelivery(sessionId, entry.params.requestId, entry.params.content)
                const work = check?.current && !check.origin.wakeOnly ? goals?.bindScheduledWork(sessionId, check.origin) : undefined
                if (check && (!check.current || check.origin.scope === 'goal_check' && !work)) {
                  entry.scopedControlStop = true
                  return cancelledChatDispatchResult()
                }
                entry.params.goalWork = work
              } else entry.params.goalWork = goals?.bindWork(sessionId, entry.params.goalWork)
              const sessionTranscriptOwner = entry.sessionTranscriptOwner
              if (!sessionTranscriptOwner) {
                throw new ChatSessionTranscriptOwnerUnavailableError()
              }
              return await dispatchAdmittedChatToSession(
                entry.rendererUserTurnClaim ? { ...entry.params, rendererUserTurnClaim: entry.rendererUserTurnClaim } : entry.params,
                sessionTranscriptOwner,
                entry.abortController.signal,
                entry.permissionSelection,
                entry.permissionCatalogSnapshot,
                entry.permissionWorkspaceBinding,
                entry.permissionSessionSecurityInstance,
                entry.turnProjection,
                transcriptLifecycle,
                (work) => { entry.params.goalWork = work },
              )
            } catch (error) {
              if (
                entry.transcriptWriter === 'harness_core'
                && entry.userDurablyCommitted
                && (!entry.coreTerminalCommitted || !entry.admissionSettled)
              ) {
                entry.coreTerminalFailureCause = error
                throw error
              }
              if (entry.stopRequested && entry.abortController.signal.aborted) throw error
              if (error instanceof ChatSessionTranscriptOwnerUnavailableError) throw error
              if (entry.abortController.signal.aborted) {
                return cancelledChatDispatchResult(entry.turnProjection.responseText)
              }
              return projectUnhandledChatDispatchFailure(sessionId, entry, error)
            }
          },
          stopRequested: () => entry.stopRequested && !entry.coreTerminalCommitted,
          dispatchAborted: () => entry.abortController.signal.aborted,
          commitStoppedTurn: () => commitStoppedChatDispatchEntry(sessionId, entry),
          createCancelledResult: () => cancelledChatDispatchResult(entry.turnProjection.responseText),
          // A user stop is projected optimistically and then hydrated from the
          // committed page. Suppress chat-proxy's unrelated generic error row.
          markTerminalProjection: (terminalResult) => (
            markChatDispatchTerminalProjection(terminalResult, true)
          ),
        })
        const result = settlement.result as ChatDispatchResult
        turnControlSucceeded = result.ok === true && !('outcome' in result && isRecord(result.outcome) && result.outcome.status === 'incomplete')
        if (settlement.kind === 'ordinary') {
          commitOrdinaryAssistantTerminal(sessionId, entry, result, emitSessionHistoryCommit)
        }
        if (!entry.admissionSettled) {
          if (entry.userDurablyCommitted) {
            throw new Error('chat_dispatch_admission_ack_missing_after_commit')
          }
          resolveChatDispatchAdmission(
            entry,
            projectUncommittedChatDispatchAdmission(result),
          )
        }
        if (settlement.kind === 'ordinary' && 'automaticSamplingRetry' in result
            && result.automaticSamplingRetry && !entry.stopRequested
            && !entry.revoked && !entry.abortController.signal.aborted) {
          const retryParams: DispatchChatParams = {
            ...entry.params, requestId: randomUUID(), samplingRetry: result.automaticSamplingRetry,
          }
          delete retryParams.runtimeTaskNotificationClaim
          delete retryParams.runtimeTaskContinuation
          delete retryParams.interruptedContinuation
          delete retryParams.inboxContinuation
          if (retryParams.goalContinuation) {
            const { fromTurnId: _fromTurnId, ...goalContinuation } = retryParams.goalContinuation
            retryParams.goalContinuation = { ...goalContinuation, allowInterrupted: false }
          }
          if (retryParams.orchestratorContinuation) {
            const { fromTurnId: _fromTurnId, ...orchestratorContinuation } = retryParams.orchestratorContinuation
            retryParams.orchestratorContinuation = orchestratorContinuation
          }
          const fingerprint = fingerprintChatDispatch(retryParams)
          if (fingerprint.ok) {
            automaticSuccessor = createChatDispatchEntry(retryParams, coordinator.generation, fingerprint.fingerprint)
            // The original dispatch completes with its successor. Each attempt
            // keeps its own durable turn, request identity and permission lease.
            void automaticSuccessor.promise.then(entry.resolve)
            return
          }
        }
        if (settlement.kind === 'ordinary' && result.ok && entry.committedTerminalStatus === 'completed'
            && 'orchestratorHandoff' in result && result.orchestratorHandoff?.fromTurnId
            && !entry.stopRequested && !entry.revoked && !entry.abortController.signal.aborted
            && currentChatTurnControlService()?.hasPendingUserWork(sessionId) !== true) {
          const handoff = result.orchestratorHandoff
          const database = getDb()
          const sourceTurn = database.prepare(
            'SELECT input_message_id AS inputMessageId FROM hbs_harness_core_turns WHERE session_id = ? AND turn_id = ? LIMIT 1',
          ).get(sessionId, handoff.fromTurnId) as { inputMessageId?: unknown } | undefined
          const inputId = typeof sourceTurn?.inputMessageId === 'string' && sourceTurn.inputMessageId.trim()
            ? sourceTurn.inputMessageId.trim()
            : entry.userMessageId
          const user = inputId ? getMessagesByIds(sessionId, [inputId], { imageRead: 'text' })[0] : undefined
          const lastUser = database.prepare(
            "SELECT id FROM messages WHERE session_id = ? AND role = 'user' AND is_complete = 1 ORDER BY history_sequence DESC LIMIT 1",
          ).get(sessionId) as { id?: unknown } | undefined
          const latestUserId = typeof lastUser?.id === 'string' && lastUser.id.trim()
            ? lastUser.id.trim()
            : undefined
          const approvalSourceMessageId = latestUserId && user && latestUserId !== user.id
            ? latestUserId
            : entry.params.orchestratorContinuation?.approvalSourceMessageId
          if (user?.role === 'user') {
            const nextParams: DispatchChatParams = {
              sessionId,
              requestId: randomUUID(),
              userMessageId: user.id,
              content: user.content,
              rawUserContent: user.content,
              backendType: 'native_agent',
              ...(entry.params.apiProvider ? { apiProvider: entry.params.apiProvider } : {}),
              ...(entry.params.model ? { model: entry.params.model } : {}),
              ...(entry.params.thinkingTier ? { thinkingTier: entry.params.thinkingTier } : {}),
              ...(entry.params.astra ? { astra: entry.params.astra } : {}),
              ...(entry.params.speedTier !== undefined ? { speedTier: entry.params.speedTier } : {}),
              ...(entry.params.allowedTools !== undefined ? { allowedTools: [...entry.params.allowedTools] } : {}),
              ...(entry.params.toolSurfaceContext !== undefined ? { toolSurfaceContext: entry.params.toolSurfaceContext } : {}),
              ...(entry.params.emitResponses === false ? { emitResponses: false } : {}),
              ...(entry.params.goalWork ? { goalWork: entry.params.goalWork } : {}),
              orchestratorContinuation: {
                fromTurnId: handoff.fromTurnId,
                phase: handoff.phase,
                ...(handoff.plan !== undefined ? { plan: handoff.plan } : {}),
                ...(handoff.reviewReport !== undefined ? { reviewReport: handoff.reviewReport } : {}),
                ...(handoff.reviewReason !== undefined ? { reviewReason: handoff.reviewReason } : {}),
                ...(approvalSourceMessageId !== undefined ? { approvalSourceMessageId } : {}),
                handoffDepth: handoff.handoffDepth,
              },
            }
            const fingerprint = fingerprintChatDispatch(nextParams)
            if (fingerprint.ok) {
              automaticSuccessor = createChatDispatchEntry(nextParams, coordinator.generation, fingerprint.fingerprint)
              void automaticSuccessor.promise.then(entry.resolve)
              return
            }
          }
        }
        if (settlement.kind === 'ordinary' && entry.committedTerminalStatus !== 'cancelled'
          && !('continuationDecision' in result && result.continuationDecision?.reason === 'user_interrupt')) {
          if ('outcome' in result && result.outcome?.status === 'incomplete') publishAdmittedChatTerminal(sessionId, entry, 'incomplete')
          else if (!result.ok && entry.committedTerminalStatus) publishAdmittedChatTerminal(sessionId, entry, 'failed')
          else if (result.ok && entry.committedTerminalStatus === 'completed'
            && (entry.turnProjection.finishReason === undefined || entry.turnProjection.finishReason === 'stop')) publishAdmittedChatTerminal(sessionId, entry, 'completed')
        }
        const secretaryMetadata = getSessionMetadata(sessionId)
        if (result.ok && hasSecretaryProfile(secretaryMetadata) && !secretaryMetadata?.secretaryBackground) secretaryHistoryChanged(sessionId)
        if (settlement.kind === 'ordinary' && !entry.stopRequested && !entry.revoked && result.ok && entry.committedTerminalStatus === 'completed'
          && entry.turnProjection.assistantMessageId && hasSecretaryProfile(secretaryMetadata)) {
          void finishSecretaryTurn(sessionId, entry.params.content, result.assistantResponseText, entry.turnProjection.assistantMessageId,entry.params.requestId)
            .catch(error => console.error('[Secretary] Completed turn:', error))
        }
        if ('automaticSamplingRetry' in result || 'orchestratorHandoff' in result) {
          const {
            automaticSamplingRetry: _internalRetry,
            orchestratorHandoff: _internalHandoff,
            ...publicResult
          } = result as ChatDispatchResult & { automaticSamplingRetry?: unknown; orchestratorHandoff?: unknown }
          entry.resolve(markChatDispatchTerminalProjection(publicResult as ChatDispatchResult, chatDispatchTerminalProjectionResults.has(result)))
        } else entry.resolve(result)
      } catch (error) {
        const deliberatelyDiscarded = entry.revoked && entry.terminalPersistenceBlocked
        terminalPersistenceFailed = entry.userDurablyCommitted
        const transcriptOwnerUnavailable = error instanceof ChatSessionTranscriptOwnerUnavailableError
        const loggedError = error instanceof Error
          ? error
          : new Error(String(error), { cause: error })
        console.error(
          !entry.userDurablyCommitted
            ? '[ChatHandler] Chat dispatch failed before transcript admission:'
            : transcriptOwnerUnavailable
            ? '[ChatHandler] Session transcript owner changed before terminal persistence:'
            : '[ChatHandler] Assistant terminal settlement failed:',
          loggedError,
        )
        const failure = entry.userDurablyCommitted
          ? await failClosedAfterAssistantTerminalPersistence(
              sessionId,
              entry,
              transcriptOwnerUnavailable ? 'transcript_owner_unavailable' : 'commit_failed',
            )
          : transcriptOwnerUnavailable
            ? projectSessionTranscriptOwnerUnavailable(sessionId, entry)
            : projectUnhandledChatDispatchFailure(sessionId, entry, error)
        resolveChatDispatchAdmission(entry, failure)
        if (!deliberatelyDiscarded) publishAdmittedChatTerminal(sessionId, entry, 'failed')
        entry.resolve(failure)
      } finally {
        entry.state = 'settled'
        entry.sessionOperationLease?.release()
        entry.sessionOperationLease = undefined
        if (coordinator.active === entry) {
          coordinator.active = undefined
          if (terminalPersistenceFailed) {
            for (const queued of coordinator.queue.splice(0)) {
              settleQueuedChatDispatch(queued, 'chat_session_dispatch_cancelled',
                'The queued provider dispatch could not start because the previous turn could not settle.')
            }
            chatDispatchCoordinators.delete(sessionId)
          }
          else if (automaticSuccessor) {
            if (!startChatDispatch(sessionId, coordinator, automaticSuccessor)) promoteNextChatDispatch(sessionId, coordinator)
          }
          else promoteNextChatDispatch(sessionId, coordinator)
        }
        if (!automaticSuccessor) {
          const goals = currentChatGoalController()
          if (entry.params.goalWork) {
            try { goals?.finish(entry.params.goalWork, {
              succeeded: turnControlSucceeded && entry.committedTerminalStatus === 'completed' && !entry.stopRequested,
              status: entry.committedTerminalStatus,
              ...(entry.coreTerminalCommitted ? { assistantMessageId: entry.turnProjection.assistantMessageId } : {}),
            }) } catch (error) { console.warn('[ChatHandler] Goal settlement failed:', error) }
          }
          currentChatTurnControlService()?.settled(sessionId,
            entry.scopedControlStop === true && !terminalPersistenceFailed || turnControlSucceeded && entry.committedTerminalStatus === 'completed' && !entry.stopRequested
            || !entry.stopRequested && goals?.isRequestBlocked(entry.params.goalWork) === true)
          goals?.wake(sessionId)
        }
        queueMicrotask(() => {
          backgroundCommandResumeController?.wake(sessionId)
          sessionInboxWakeArbiter?.wake(sessionId)
        })
      }
    })()
  })
  return true
}

function cancelQueuedChatDispatchesForSession(
  sessionId: string,
  reason: string,
  revokeActive = false,
  blockActiveTerminalPersistence = revokeActive,
) {
  const normalizedSessionId = sessionId.trim()
  if (!normalizedSessionId) return
  const coordinator = chatDispatchCoordinators.get(normalizedSessionId)
  if (!coordinator) return
  coordinator.generation += 1
  if (revokeActive && coordinator.active && !coordinator.active.revoked) {
    const active = coordinator.active
    active.terminalPersistenceBlocked ||= blockActiveTerminalPersistence
    active.revoked = true
    active.abortController.abort(new Error(reason))
  } else if (revokeActive && coordinator.active && blockActiveTerminalPersistence) {
    coordinator.active.terminalPersistenceBlocked = true
  }
  const queued = coordinator.queue.splice(0)
  for (const entry of queued) {
    settleQueuedChatDispatch(entry, 'chat_session_dispatch_cancelled', reason)
  }
  if (!coordinator.active) {
    chatDispatchCoordinators.delete(normalizedSessionId)
  }
}

function cancelAllQueuedChatDispatches(
  reason: string,
  revokeActive = false,
  blockActiveTerminalPersistence = revokeActive,
) {
  for (const sessionId of [...chatDispatchCoordinators.keys()]) {
    cancelQueuedChatDispatchesForSession(
      sessionId,
      reason,
      revokeActive,
      blockActiveTerminalPersistence,
    )
  }
}

export function beginChatDispatchToSession(params: DispatchChatParams): ChatDispatchHandle {
  if (
    !params
    || typeof params !== 'object'
    || typeof params.sessionId !== 'string'
    || typeof params.content !== 'string'
    || Object.prototype.hasOwnProperty.call(params, 'userTurn')
  ) {
    return settledChatDispatchHandle({
      ok: false as const,
      errorCode: 'chat_dispatch_invalid_request' as const,
      errorMessage: 'The provider dispatch request envelope is invalid.',
      assistantResponseText: '',
    })
  }
  const untrustedToolSurfaceContext = normalizeToolSurfaceEntryContext(params.toolSurfaceContext)
  params = {
    ...params,
    toolSurfaceContext: createToolSurfaceEntryContext({
      planMode: untrustedToolSurfaceContext.planMode === true,
    }),
  }
  const sessionId = params.sessionId.trim()
  if (!sessionId) {
    return settledChatDispatchHandle(emitChatDispatchAdmissionError(
      params,
      '',
      'chat_dispatch_invalid_request',
      'The interactive chat dispatch requires a non-empty sessionId.',
    ))
  }
  if (!isMainStartupHistoryRecoveryReady()) {
    return settledChatDispatchHandle(emitChatDispatchAdmissionError(
      params,
      sessionId,
      'chat_dispatch_history_recovery_unavailable',
      'The durable conversation history did not complete startup recovery.',
    ))
  }
  const delegated = currentAgentTaskService()?.documentForChild(sessionId)
  if (delegated) {
    try {
      if (!params.agentTaskWork) throw new Error('agent_task_work_required')
      resolveAgentTaskWork(params.agentTaskWork, sessionId)
    } catch (error) {
      return settledChatDispatchHandle(emitChatDispatchAdmissionError(params, sessionId, 'chat_dispatch_invalid_request',
        error instanceof Error ? error.message : 'agent_task_dispatch_unauthorized'))
    }
  } else if (params.agentTaskWork) {
    return settledChatDispatchHandle(emitChatDispatchAdmissionError(params, sessionId, 'chat_dispatch_invalid_request', 'agent_task_session_missing'))
  }
  if (!params.model && !params.apiProvider && params.userTurnAdmission && !params.agentTaskWork) {
    params = { ...params, inheritSessionSpeed: true }
  }
  params = hydrateSessionExecutionRoute(params, getSessionMetadata(sessionId))
  if (params.backendType !== 'native_agent') {
    return settledChatDispatchHandle(emitChatDispatchAdmissionError(
      params,
      sessionId,
      'chat_dispatch_direct_model_required',
      'HBS interactive chat accepts direct model transports only.',
    ))
  }
  const fingerprintResult = fingerprintChatDispatch(params)
  if (!fingerprintResult.ok) {
    return settledChatDispatchHandle(emitChatDispatchAdmissionError(
      params,
      sessionId,
      'chat_dispatch_invalid_request',
      'The provider dispatch request envelope is unsupported or exceeds bounded admission limits.',
    ))
  }
  if (chatDispatchShuttingDown || isAppShutdownCommitted()) {
    return settledChatDispatchHandle(emitChatDispatchAdmissionError(
      params,
      sessionId,
      'chat_dispatch_runtime_shutting_down',
      'The chat runtime is shutting down and cannot admit another provider dispatch.',
    ))
  }
  const requestId = readMetadataString(params.requestId)
  const userMessageId = readMetadataString(
    params.userMessageId,
    CHAT_USER_TURN_MESSAGE_ID_MAX_BYTES,
  )
  const continuationMessageId = readMetadataString(params.continuation?.messageId)
  const fingerprint = fingerprintResult.fingerprint
  const coordinator = chatDispatchCoordinators.get(sessionId)
    ?? { generation: 0, queue: [] }
  chatDispatchCoordinators.set(sessionId, coordinator)
  const active = coordinator.active
  if (active) {
    const matchingEntries = [active, ...coordinator.queue].filter((entry) => (
      dispatchEntryMatchesIdentifier(entry, requestId, userMessageId, continuationMessageId)
    ))
    if (matchingEntries.length > 0) {
      if (matchingEntries.length === 1 && matchingEntries[0].fingerprint === fingerprint) {
        return entryChatDispatchHandle(matchingEntries[0])
      }
      return settledChatDispatchHandle(emitChatDispatchAdmissionError(
        params,
        sessionId,
        'chat_session_dispatch_replay_diverged',
        'A repeated provider dispatch identifier carried different request content.',
      ))
    }
    const identifiedTurn = Boolean(requestId || userMessageId || continuationMessageId)
    if (identifiedTurn) {
      const queued = createChatDispatchEntry(params, coordinator.generation, fingerprint)
      coordinator.queue.push(queued)
      return entryChatDispatchHandle(queued)
    }
    return settledChatDispatchHandle(emitChatDispatchAdmissionError(
      params,
      sessionId,
      'chat_session_dispatch_in_progress',
      'A provider dispatch is already active for this session.',
    ))
  }

  const entry = createChatDispatchEntry(params, coordinator.generation, fingerprint)
  if (!startChatDispatch(sessionId, coordinator, entry)) {
    promoteNextChatDispatch(sessionId, coordinator)
  }
  return entryChatDispatchHandle(entry)
}

export { enableAutoSessionTitleGeneration }
export async function dispatchChatToSession(params: DispatchChatParams) {
  return await beginChatDispatchToSession(params).completion
}

export function beginChatSend(params: DispatchChatParams): ChatDispatchHandle {
  return beginChatDispatchToSession(params)
}

export async function handleChatContinue(params: ChatContinueParams) {
  const win = getMainWindow()
  const sessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : ''
  const continuationMessageId = typeof params?.continuationMessageId === 'string'
    ? params.continuationMessageId.trim()
    : ''
  let retryParams: DispatchChatParams | undefined
  if (sessionId && continuationMessageId) {
    try {
      const reason = params.continuationReason ?? 'error_recover'
      const sampling = reason === 'error_recover' ? readHbsHarnessCoreSamplingRetry(sessionId, continuationMessageId) : null
      const continuation = !sampling && ['manual', 'length', 'user_stopped', 'error_recover'].includes(reason)
        ? readHbsHarnessCoreInterruptedContinuation(sessionId, continuationMessageId) : null
      const retry = sampling ?? continuation
      if (retry) {
        const metadata = getSessionMetadata(sessionId)
        const existingRoute = readSessionExecutionRoute(metadata)
        const preferredRoute = readPreferredSessionExecutionRoute(metadata)
        const resumeRoute = preferredRoute ?? existingRoute
        const routeChanged = Boolean(
          existingRoute
          && preferredRoute
          && existingRoute.selectionId !== preferredRoute.selectionId,
        )
        const providerChanged = Boolean(
          existingRoute
          && preferredRoute
          && existingRoute.apiProvider !== preferredRoute.apiProvider,
        )
        const preferredModelLabel = readMetadataString(metadata?.preferredModelLabel)
        const lastExecutionModelLabel = readMetadataString(metadata?.lastExecutionModelLabel)
        const modelLabel = preferredModelLabel && (!routeChanged || preferredModelLabel !== lastExecutionModelLabel)
          ? preferredModelLabel
          : undefined
        const preferredProviderLabel = readMetadataString(metadata?.preferredProviderLabel)
        const lastExecutionProviderLabel = readMetadataString(metadata?.lastExecutionProviderLabel)
        const providerLabel = preferredProviderLabel && (!providerChanged || preferredProviderLabel !== lastExecutionProviderLabel)
          ? preferredProviderLabel
          : undefined
        retryParams = {
          sessionId, requestId: randomUUID(), userMessageId: retry.userMessageId,
          content: retry.content, rawUserContent: retry.content,
          ...(preferredRoute ? {
            backendType: preferredRoute.backendType,
            model: preferredRoute.model,
            ...(preferredRoute.apiProvider ? { apiProvider: preferredRoute.apiProvider } : {}),
          } : {}),
          ...(modelLabel ? { modelLabel } : {}),
          ...(providerLabel ? { providerLabel } : {}),
          ...(params.speedSelection && resumeRoute?.apiProvider === params.speedSelection.provider
              && resumeRoute.model === params.speedSelection.model ? { speedTier: params.speedSelection.tier } : {}),
          thinkingTier: readReasoningTier(metadata?.preferredThinkingTier),
          ...(sampling ? { samplingRetry: { requestId: sampling.requestId, assistantMessageId: continuationMessageId } }
            : { interruptedContinuation: { fromTurnId: continuation!.turnId, assistantMessageId: continuationMessageId } }),
        }
      }
    } catch (error) {
      console.warn('[ChatHandler] Could not resolve a durable sampling retry:', error)
    }
  }
  if (retryParams) {
    const retry = beginChatDispatchToSession(retryParams)
    return params.waitFor === 'admission' ? await retry.admission : await retry.completion
  }
  const message = 'This response is no longer the current interrupted turn.'
  if (win && sessionId && continuationMessageId) {
    emitRendererChatResponse(win, {
      type: 'error',
      code: 'chat_continuation_unavailable',
      sessionId,
      continuationMessageId,
      message,
    })
  }
  return {
    ok: false as const,
    errorCode: 'chat_continuation_unavailable' as const,
    errorMessage: message,
    assistantResponseText: '',
  }
}

/** Scope cancellation to a single independent input. A queued promotion or
 * an automatic continuation may have won the race since the caller read it. */
export async function stopChatInput(sessionId: string, inputId: string): Promise<boolean> {
  const entry = chatDispatchCoordinators.get(sessionId)?.active
  if (!entry || !inputId || entry.userMessageId !== inputId || entry.params.goalWork || entry.params.agentTaskWork
    || entry.state !== 'active' || entry.revoked || entry.stopRequested || entry.coreTerminalCommitted) return false
  const assistant = entry.turnProjection.assistantMessageId
  const turns = assistant ? [createHbsHarnessCoreTurnId(assistant)] : []
  interruptDispatch(entry, 'The user cancelled this request.')
  await Promise.all([entry.promise, currentAgentTaskService()?.revokeTurns(sessionId, turns), cancelProviderNeutralCommandTurns(sessionId, turns)])
  return true
}

function interruptDispatch(entry: ChatDispatchEntry, message: string) {
  if (entry.stopRequested) return
  entry.scopedControlStop = true
  entry.stopRequested = true
  entry.abortController.abort(new Error(message))
}

export async function handleChatStop(sessionId?: string, origin?: { originLiveCallId: string }): Promise<RendererChatStopResult> {
  // A detached watch can outlive the dispatch that started it.
  if (sessionId?.trim()) livePerception.revoke(sessionId.trim(), origin?.originLiveCallId)
  else if (sessionId === undefined) {
    const { activeCall: call, activeWatch: watch } = livePerception
    if (call) livePerception.revoke(call.owner.sessionId)
    if (watch) livePerception.revoke(watch.owner.sessionId)
  }
  if (sessionId) currentChatTurnControlService()?.pause(sessionId, 'user_stopped')
  else currentChatTurnControlService()?.pauseAll('user_stopped')
  if (sessionId) currentChatGoalController()?.pause(sessionId, 'user_stopped')
  else for (const id of chatDispatchCoordinators.keys()) currentChatGoalController()?.pause(id, 'user_stopped')
  const stopAllSessions = sessionId === undefined
  const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!stopAllSessions && !normalizedSessionId) {
    return {
      ok: true as const,
      historyMutations: [],
    }
  }
  try {
    const database = getDb()
    if (stopAllSessions) recordAllSessionsStopFence(database)
    else recordSessionStopFence(database, normalizedSessionId)
  } catch { /* App database may not be open in isolated handler tests. */ }
  const activeEntries = !stopAllSessions
    ? [chatDispatchCoordinators.get(normalizedSessionId)?.active]
        .filter((entry): entry is ChatDispatchEntry => Boolean(
          entry && entry.state === 'active' && !entry.revoked,
        ))
    : [...chatDispatchCoordinators.values()]
        .map((coordinator) => coordinator.active)
        .filter((entry): entry is ChatDispatchEntry => Boolean(
          entry && entry.state === 'active' && !entry.revoked,
        ))

  for (const entry of activeEntries) {
    entry.stopOriginLiveCallId = origin?.originLiveCallId
    entry.scopedControlStop = false
    entry.stopRequested = true
  }
  // Legacy writers must be fenced before Provider teardown because Main owns
  // their interrupted-terminal transaction. Durable Core writers own their
  // terminal instead: keep their generation valid until runTurn has persisted
  // the cancelled/completed terminal, then fence the retired runtime below.
  const revokeAfterCoreSettlement = activeEntries.filter((entry) => (
    entry.transcriptWriter === 'harness_core'
    && entry.userDurablyCommitted
    && !entry.coreTerminalCommitted
  ))
  const stopReason = stopAllSessions
    ? 'All chat generation was stopped by the user.'
    : 'Chat generation was stopped by the user.'
  for (const entry of activeEntries) entry.abortController.abort(new Error(stopReason))
  for (const entry of activeEntries) {
    if (revokeAfterCoreSettlement.includes(entry)) continue
    revokeChatDispatchEntryRuntimeAuthority(entry, 'chat_generation_stopped')
  }

  if (!stopAllSessions) {
    chatPermissionRuntimeController.cancelSession(normalizedSessionId)
    cancelQueuedChatDispatchesForSession(
      normalizedSessionId,
      stopReason,
      true,
      false,
    )
    dismissPendingClarificationsForSession(normalizedSessionId, 'chat stopped')
    stopSelectionAiProviderSession(normalizedSessionId)
  } else {
    chatPermissionRuntimeController.cancelAll()
    cancelAllQueuedChatDispatches(
      stopReason,
      true,
      false,
    )
    dismissAllPendingClarifications('all chat generation stopped')
    stopAllSelectionAiProviderSessions()
  }
  if (stopAllSessions) {
    for (const activeSessionId of new Set(activeEntries.map((entry) => entry.params.sessionId.trim()))) {
      if (activeSessionId) providerManager.stop(activeSessionId)
    }
  } else {
    providerManager.stop(normalizedSessionId)
  }

  try {
    await Promise.all(activeEntries.map(async (entry) => await entry.promise))
  } finally {
    for (const entry of revokeAfterCoreSettlement) {
      // The normal Core terminal observer revokes before the dispatch can be
      // promoted. This is a fail-closed fallback for an abnormal settlement.
      revokeChatDispatchEntryRuntimeAuthority(entry, 'chat_generation_stopped')
    }
  }
  const historyMutations = activeEntries
    .map((entry) => entry.stopMutation)
    .filter((mutation): mutation is DbSessionHistoryMutationWithSessionResult => Boolean(mutation))
  const rendererHistoryMutations = historyMutations.map(
    projectRendererSessionHistoryMutationWithSession,
  )
  const win = getMainWindow()
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    for (const mutation of historyMutations) {
      if (currentAgentTaskService()?.documentForChild(mutation.session.id)) currentAgentTaskService()?.transcriptChanged(mutation.session.id)
      emitProtocolMessage(win, { ...projectRendererSessionHistoryCommit('chat_stop', mutation) })
    }
  }
  return {
    ok: true as const,
    historyMutations: rendererHistoryMutations,
  }
}

export async function handleChatClearSession(sessionId: string) {
  revokeHbsMcpToolApprovalSession(sessionId)
  revokeMainSessionRuntimeAuthority(sessionId, 'chat_session_cleared')
  if (!chatRuntimeInitialized) {
    // Direct unit/internal callers may invoke this exported lifecycle seam
    // without installing the composition-root observer first.
    revokeSessionRuntimeCaches(sessionId, 'chat_session_cleared')
    await revokeChatSessionRuntimeAuthority(sessionId, 'chat_session_cleared')
  }
}

export function handleRuntimeContextLedger(request: RendererRuntimeContextLedgerRequest) {
  return readMainRuntimeContextLedger(request, {
    getSessionMetadata,
    resolveHostBoundWorkspaceBinding,
    resolveRuntimeContextLedger,
    resolveRuntimeCheckpointLedger,
  })
}

export function handleHbsToolApprovalResponse(
  payload: unknown,
): RespondHbsToolApprovalResult {
  return chatPermissionRuntimeController.respond(payload)
}

export function shutdownChatHandlers(): Promise<void> {
  currentScheduledTaskService()?.shutdown()
  if (chatHandlerShutdownPromise) return chatHandlerShutdownPromise
  chatDispatchShuttingDown = true
  runChatShutdownCleanup('secretary services shutdown', stopSecretaryServices)
  sessionInboxWakeArbiter?.dispose()
  installGlobalSessionInboxWakeArbiter(null)
  sessionInboxWakeArbiter = undefined
  unsubscribeComposerDraftResume?.()
  unsubscribeComposerDraftResume = undefined
  runChatShutdownCleanup('stage workflow shutdown', shutdownStageWorkflowService)
  const agentShutdown = shutdownAgentTaskService().catch(error => console.warn('[AgentTask] Shutdown incomplete:', error))
  currentChatGoalController()?.shutdown()
  unsubscribeTurnControlOperations?.()
  unsubscribeTurnControlOperations = undefined
  currentChatTurnControlService()?.shutdown()
  backgroundCommandResumeController?.dispose()
  backgroundCommandResumeController = undefined
  chatPermissionRuntimeController.runShutdownCleanup(runChatShutdownCleanup)
  runChatShutdownCleanup('MCP approval session revocation', revokeAllHbsMcpToolApprovalSessions)
  shutdownSessionPermissionRuntimeState(runChatShutdownCleanup)
  const activeDispatches: Array<{ sessionId: string; entry: ChatDispatchEntry }> = []
  for (const [sessionId, coordinator] of chatDispatchCoordinators) {
    const active = coordinator.active
    if (!active || active.state !== 'active') continue
    active.stopRequested = true
    activeDispatches.push({ sessionId, entry: active })
    try {
      commitStoppedChatDispatchEntry(sessionId, active, false)
    } catch (error) {
      console.error('[ChatHandler] Failed to preserve interrupted assistant during shutdown:', error)
    }
  }
  chatHandlerShutdownPromise = drainChatTerminalsBeforeProviderTeardown({
    completions: activeDispatches.map(({ entry }) => entry.promise),
    cancel: () => {
      runChatShutdownCleanup('dispatch cancellation', () => cancelAllQueuedChatDispatches('The provider dispatch was cancelled because the chat runtime is shutting down.', true, false))
      runChatShutdownCleanup('session title generation cancellation', shutdownAutoSessionTitleGenerations)
      runChatShutdownCleanup('clarification cancellation', shutdownPendingClarificationRequests)
      runChatShutdownCleanup('Selection AI cancellation', stopAllSelectionAiProviderSessions)
      for (const { sessionId } of activeDispatches) runChatShutdownCleanup(`Provider stop (${sessionId})`, () => providerManager.stop(sessionId))
    },
    teardown: () => {
      runChatShutdownCleanup('Provider teardown', () => providerManager.destroyAll())
      runChatShutdownCleanup('approval evidence revocation', revokeAllHbsApprovalReviewEvidenceLedgers)
      runChatShutdownCleanup('runtime authority revoker', () => unregisterSessionRuntimeAuthorityRevoker?.())
      unregisterSessionRuntimeAuthorityRevoker = undefined
    },
    onTimeout: (pendingCount) => console.warn(`[ChatHandler] Timed out waiting for ${pendingCount} active chat terminal writer(s); startup recovery will settle committed running Core turns.`),
  }).then(async () => {
    await agentShutdown
    await drainSessionRuntimeAssetInventory()
  })
  return chatHandlerShutdownPromise
}

/**
 * Quiesces every chat-side AI producer (schedules, goals, stage workflows,
 * child agents, background-command continuations, and active/queued dispatches)
 * and waits for all in-flight dispatch promises to settle before returning.
 */
export async function quiesceChatHandlers(): Promise<void> {
  await shutdownChatHandlers()
  while (true) {
    const pending = [...chatDispatchCoordinators.values()]
      .map((coordinator) => coordinator.active?.promise)
      .filter((promise): promise is Promise<ChatDispatchResult> => Boolean(promise))
    if (pending.length === 0) break
    await Promise.allSettled(pending)
  }
}
