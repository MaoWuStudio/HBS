// SPDX-License-Identifier: MPL-2.0
import { prepareChatDispatchSessionRoute } from './chat-dispatch-session-route'
import { createChatDispatchStreamEvents } from './chat-dispatch-stream-events'
import {
  isLiveLeanDisclosurePinned,
  LIVE_LEAN_DISCLOSURE_METADATA_KEY,
  liveCallDisclosure,
} from '../../harness/tool-bindings/live-call-tool'
import { livePerception } from '../../voice/live-perception-coordinator'
import { projectVoiceFrameImages, takeVoiceDelegatedAt, voiceDelegationForInput } from '../../voice/voice-delegated-turn'
import { diagnosticKey } from '../../harness/runtime-events/diagnostic-events'
import { publishLiveWorkChange } from '../../voice/live-background-work'
import { sessionModelScope } from '../../providers/catalog/agent-model-routes'
import { resolveHostEffectiveRegexPacks } from '../../config/regex-rules-settings'
import { SessionRegexRuntime, isRemoteModelEndpoint, regexSceneIds } from '../../harness/regex/session-regex-runtime'
import { projectHbsHarnessCoreRequestToolDefinitions } from '../../harness/prompts/harness-request-tool-definitions'
import { trackChatRateRoute } from '../../providers/usage/provider-rate-observations'
import { ADDITIONAL_SESSION_TOOL_NAMES, isSessionToolSelected } from '@shared/tools/toolConfiguration'
import { resolveBuiltinToolLogicalName, resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { resolveManagementTools } from '../../harness/tool-bindings/settings-tools'
import { wasRetiredNetworkProxyEnabled } from '@shared/runtime/retiredRuntimeFeatures'
/** Provider dispatch execution after per-session admission has been granted. */

import type { AssetInventoryEntry, SkillAsset } from '@shared/assets/assetContracts'
import { parseChatSkillCommand } from '@shared/assets/chatSkillCommand'
import { AGENT_TASK_TOOL_NAMES } from '@shared/agents/agentTaskTools'
import { ASYNC_ORCHESTRATION_V2_TOOL_NAMES } from '../../harness/tool-bindings/async-task-tools'
import { CREATE_CHAT_GOAL_TOOL_NAME } from '@shared/chat/chatGoalTools'
import { STAGE_WORKFLOW_TOOL_NAMES } from '@shared/workflows/stageWorkflows'
import { isExternalAgentBackend, resolveExecutionRoute } from '@shared/providers/executionRoute'
import { resolveOfficialOpenAIEndpoint, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { astraTurnMetadata, readAstraTurnRecovery } from '../../persistence/database/astra-turn-recovery'
import { filterCompiledTools, resolveChatTurnCapabilities } from './chat-turn-capabilities'
import {
  applyChatDispatchSearchPlan,
  buildChatDispatchToolActionSurface,
  CHAT_GOAL_CONTROL_TOOL_NAMES,
  createTurnSessionControlNames,
  filterTurnMediaCapabilities,
  isTurnWorkspaceTool,
  persistLiveLeanDisclosurePin,
} from './chat-dispatch-live-lean'
import { createRuntimeLifecycleBeforeToolCallDecision, projectRuntimeLifecycleBeforeToolCallTrace, } from '@shared/runtime/lifecycle/runtimeLifecycleSpine'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { normalizeToolSurfaceEntryContext, resolveToolSurfaceScenarioActivation } from '@shared/tools/toolSurfaceScenarioActivation'
import type { BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createWorkbenchYieldPoint } from '../../session-operations/yield-to-workbench'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { NATIVE_RUNTIME_TOOL_NAMES_FOR_PROMPT, projectDirectApiProviderToolNamesForPrompt } from '../../ai/direct-api-host-tool-guidance'
import { isDirectApiHostContextBoundRuntimeCapabilityName } from '../../ai/direct-api-host-tools/runtime-capability-exposure'
import { ProviderManager } from '../../ai/provider-manager'
import { bindChatParamsToExecutionRoute } from '../../ai/routed-chat-params'
import type { ProviderSessionState } from '../../ai/types'
import { loadConfig } from '../../config/config-store'
import { resolveEndpointScopedContextWindowOverrides } from '../../config/endpoint-scoped-context-window-overrides'
import { refreshSessionRuntimeAssetInventory, resolveSessionRuntimeAssemblyForDispatch } from '../../harness/agents/agent-runtime-assembly'
import { isAuthorizedDelegatedAgentMessageMetadata, resolveAgentTaskWork } from '../../harness/agents/agent-task-authority'
import { createAgentReportContext } from '../../harness/agents/agent-task-reports'
import { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import { resolveSessionCacheAffinityId } from '../../harness/agents/agent-task-session'
import { compileExplicitChatSkill } from '../../harness/agents/chat-explicit-skill'
import { deferSkillCatalog, projectSessionSkills } from '../../assets/skill-discovery'
import { currentStageWorkflowService } from '../../harness/agents/stage-workflow-service'
import { buildChatDispatchProviderMessageOverlayUserModelContent, isChatDispatchSystemPromptMirrorCompleteForSystemPrompt, projectForkSystemPromptParts, type ChatDispatchProviderMessageOverlayParts } from '../../harness/prompts/chat-dispatch-system-prompt-inventory'
import { modelTuningForTools, resolveModelTuning } from '@shared/prompts/modelTuning'
import { resolveTextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import { retainPromptReadback } from '../../harness/prompts/prompt-readback'
import { projectExternalPromptSegments } from '../../harness/prompts/effective-prompt-segments'
import { resolveEffectiveAgentRuntimePrompt, shouldDeclareSkillsListDirectly } from '../../harness/prompts/agent-runtime-prompt'
import { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { hydrateSessionExecutionRoute } from '../../harness/model-adapters/chat-route-and-provider-state'
import { currentChatTurnControlService } from '../../harness/sessions/chat-turn-control-service'
import { resolveEffectiveToolSurfaceLifecycleDecision } from '../../harness/sessions/chat-turn-intent-routing'
import { createHarnessCoreProviderTurnSettlementProjectionController } from '../../harness/model-adapters/harness-core-provider-turn-settlement-projection'
import { selectDirectMcp, hasRequestedMcp } from '../../harness/mcp/composer-mcp-request'
import { admittedMcpDisplayByWireName, sessionAllowsMcpTool, resolveDiscoveredHbsMcpToolSelection } from '../../harness/tool-bindings/mcp-tools'
import { projectHbsHarnessReasoningOptions } from '../../harness/model-adapters/harness-reasoning'
import { openAIChatFunctionToolIssue } from '@shared/providers/capabilities/openai'
import { isOfficialGoogleGenerateContentBaseUrl } from '@shared/providers/providerDefaults'
import { bindMediaReader } from '../../workspace/media/media-review'
import { disabledMediaReadRoutes, resolveMediaReadRoute } from '@shared/tools/mediaRead'
import { isAstra63 } from '@shared/providers/openaiAstra'
import { isOfficialOpenAIAPIRoute } from '../../providers/openai-responses/model-policy'
import { resolveCompatibleModelPolicy } from '@shared/providers/capabilities/resolve'
import { bindMainChatSpeedTier, resolveOrchestratorChatSpeedTier } from '../providers/main-chat-speed-tier'
import { hasHbsSessionFileAttachments } from '../../harness/tool-bindings/session-attachment-tools'
import { buildOrchestratorRules, createOrchestratorContextLifecycle } from '../../harness/tool-bindings/orchestrator-context'
import { ORCHESTRATOR_READ_ONLY_BLOCKED_SESSION_TOOLS, ORCHESTRATOR_READ_ONLY_FILE_TOOLS } from '../../harness/tool-bindings/orchestrator-tools'
import { snapshotHbsToolPrefixDisclosure } from '../../harness/prompts/harness-tool-prefix'
import { runtimeToolNames } from '@shared/gen-ui/runtimePreview'
import { PUBLISH_UI_TOOL_NAME } from '@shared/chat/chatUiArtifactDelivery'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { sceneAllowsBuiltin } from '@shared/workspace/workspaceCollections'
import { extensionAgentTurnState, extensionAgentTurnContext } from '../../extensions/extension-agent-runtime'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { createHbsScheduleTools } from '../../harness/tool-bindings/schedule-tools'
import { createDeferredHostedTools, isProgrammaticToolCandidate, secretaryDeferredTools, toolPolicyAllows } from '../../harness/tool-bindings/programmatic-catalog'
import { discoverTurnTools, type TurnDiscovery } from '../../harness/tool-bindings/tool-discovery'
import { getActiveMarketplaceCatalogEntries } from '../../extensions/marketplace-catalog-service'
import { listDiscoverableCapabilities } from '../../extensions/public-capabilities'
import { discoverySurface, readDiscoveryPreferences } from '@shared/extensions/pluginDiscovery'
import { readSessionExtensionAssistantApp } from '@shared/extensions/extensionAssistantApp'
import { secretaryCatalogEnabled, secretaryModelToolName } from '../../secretary/secretary-tool-disclosure'
import { SKILL_TOOL_NAMES } from '@shared/assets/skillToolContract'
import { createHarnessCoreAwareProviderStreamFactory } from '../../harness/model-adapters/harness-model-dispatch'
import { isAutoSessionTitleGenerationEnabled, scheduleAutoSessionTitleGeneration } from '../../harness/sessions/session-title-generator'
import { resolveTerminalModelShellLanguage } from '../../terminal/terminal-model-context'
import { getDb, getMessagesByIds, getSessionMetadata } from '../../persistence/database/app-database'
import { chatUsageContext } from '../../harness/sessions/chat-usage-context'
import { agentUsageGeneration } from '../../persistence/agent-usage-ledger'
import { readHbsHarnessCorePresentation } from '../../persistence/database/hbs-harness-core-presentation'
import { isHbsHarnessCoreSessionProfile } from '../../persistence/database/hbs-harness-core-session-profile'
import { readCoreNotificationTurnsInDatabase, readPriorCoreHydrationTexts } from '../../persistence/database/hbs-harness-storage'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { turnModelPreference } from '../../persistence/session-generation'
import { resolveMainDispatchContextWindowCapability } from '../../providers/capabilities/main-context-capability-resolution'
import { resolveStructuredToolsRequestIntent } from '../../providers/protocol/structured-tools-request-intent'
import { releaseMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { appendHbsApprovalReviewMainAssistantEvidence, captureHbsApprovalReviewTurnBinding, resolveHbsApprovalReviewTurnBinding, revokeHbsApprovalReviewMainEvidence, sealHbsApprovalReviewMainEvidence, type HbsApprovalReviewTurnBinding } from '../../tools/permissions/approval-review-turn-binding'
import { prepareApprovalReviewForTurn } from '../../tools/permissions/approval-review-preparation'
import type { HbsCommandApprovalRequester } from '../../tools/permissions/command-approval-request'
import {
  readMainHbsSessionEnvironmentAttachments,
  waitForMainHbsSessionEnvironmentSelection,
} from '../../tools/permissions/environment-attachment-store'
import type { HbsMainWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { resolveSessionPermissionProfileSelection } from '../../tools/permissions/session-permission-profile-state'
import { type HbsSessionSecurityInstanceSnapshot } from '../../tools/permissions/session-security-instance'
import type { HbsTrustedPermissionProfileCatalogSnapshot } from '../../tools/permissions/trusted-permission-profile-catalog'
import type { HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { resolveShellCommandHostTransportProfile } from '../../tools/runtime-command/runtime-command-shell-prompt-profile'
import type { ChatDispatchAdmissionErrorCode, ChatDispatchAdmissionFailure, ChatResponseProjectionCoalescer, DispatchChatParams } from './chat-dispatch-support'
import * as chatDispatchSupport from './chat-dispatch-support'
import { projectRequestRecovery } from '@shared/providers/providerRecovery'
import {
  discoverChatEnvironmentMcpCapabilities,
  projectChatMcpCatalog,
  startChatEnvironmentMcpDiscovery,
} from '../context/chat-environment-capability-projection'
import {
  createMainChatTurnPermissionState,
  recordDefaultChatEnvironment,
  isMainChatEnvironmentSelectionStaticForDeferredCore,
  projectMainChatDeferredTurnPermissionDescriptor,
  resolveMainChatEnvironmentSelection,
} from '../permissions/chat-turn-permission-state'
import { resolveDurableReviewerAuthority } from '../permissions/durable-reviewer-authority'
import { issueChatHostWorkspaceExecutionContext } from './chat-workspace-execution-context'
import { resolveApiProviderConfig, resolveApprovalReviewerProvider } from '../../routing/api-provider-config'
import { resolveDirectModelProtocol } from '@shared/providers/directModelProtocol'
import { withSessionPromptCache } from '../../routing/session-prompt-cache'
import { resolvePermissionApprovalSettings } from '../../config/permission-approval-settings'
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS, type PermissionApprovalSettings } from '@shared/permissions/permissionApprovalSettings'
import { normalizeLocale, translate } from '@shared/i18n/core'
import {
  resolveMainWorkspaceConfigurationId,
} from '../../tools/permissions/session-workspace-root-selection'
import {
  bindAdmittedChatTurnCanonicalRoute,
  mergeAdmittedChatTurnMetadata,
  readAdmittedChatTurnMetadata,
  resetAdmittedChatTurnSegment,
  type AdmittedChatTurnProjection,
} from './chat-active-turn-projection'
import {
  resolveChatCoreToolAuthorityFailureReasonCode,
  resolveChatCoreToolSurfaceAuthorityDecision,
} from './chat-core-tool-surface-authority'
import { resolveChatDispatchInitialInputTokenEstimate } from './chat-dispatch-context-budget'
import { prepareChatDispatchHarnessCoreAdmission, selectPreparedChatDispatchHarnessCoreAdmission } from './chat-dispatch-harness-core-admission'
import { prepareHarnessCoreChatDispatchContext } from './chat-dispatch-harness-core-context-preparation'
import { conversationMemory } from '../../harness/memory/conversation-memory'
import { prepareSecretaryActivity } from '../../secretary/secretary-activity'
import { createAdmittedChatHarnessCoreDurableTurn } from './chat-dispatch-harness-core-durable-turn'
import { resolveChatDispatchHarnessCoreMigrationScope } from './chat-dispatch-harness-core-owner'
import { createChatHarnessCoreToolAdmission, isDeferredChatHarnessCoreToolSurfaceEligible, projectChatHarnessCoreWorkspaceToolSurface, type ChatHarnessCoreDeferredToolAuthorityResolver } from './chat-dispatch-harness-core-tool-binding'
import { hydrateChatDispatchRuntimeContext } from './chat-dispatch-prompt-runtime'
import { assembleChatDispatchWorkspacePromptContext } from './chat-dispatch-workspace-prompt-assembly'
import { composeAdmittedChatSessionTools } from './chat-dispatch-session-tool-binding'
import {
  emitProviderNotConfiguredDispatchFailure,
  ensureAdmittedSessionModalityRoutingMetadata,
  finalizeAdmittedChatDispatchTurnResources,
  handleAdmittedChatDispatchException,
  settleAdmittedChatDispatchStreamOutcome,
} from './chat-dispatch-terminal-settlement'
import { acquireChatDispatchRuntimeTaskNotificationContext, prepareChatDispatchRuntimeTaskNotification } from './chat-dispatch-runtime-task-notification'
import { createHbsHarnessCoreTurnId } from '../../harness/sessions/harness-turn-id'
import type { AdmittedChatTranscriptLifecycle } from './chat-dispatch-transcript-lifecycle'
import {
  ChatSessionCoreRouteUnsupportedError,
  createAdmittedChatTranscriptWriterSelection,
} from './chat-dispatch-transcript-writer'
import { createHarnessCoreContextCompactionObserver } from '../context/chat-harness-core-compaction-observer'
import { createChatProviderAttemptAttributionController, projectHarnessCoreAnswerAttribution } from '../providers/chat-provider-attempt-attribution-controller'
import { createChatProviderProjectionControllers } from '../providers/chat-provider-response-projection-controller'
import { createNativeProviderStreamStartEmitter } from '../providers/chat-provider-stream-start'
import { assertAdmittedChatSessionTranscriptOwner, type HarnessSessionTranscriptOwner } from '../history/chat-session-transcript-owner-admission'
import { loadMainProviderDispatchWorkingContext } from '../history/main-provider-working-context'
import { emitRendererChatResponse } from './renderer-chat-response-ipc'
import { createClarificationDispatcher } from '../permissions/clarification'

export function resolveReachableCoreTurnIds(
  observedOwner: string | null | undefined,
  loadSnapshot: () => { readonly turns: readonly { readonly id: string }[] } | null,
): Set<string> | null {
  if (observedOwner !== 'core_v1') return null
  try {
    const snapshot = loadSnapshot()
    return snapshot ? new Set(snapshot.turns.map((turn) => turn.id)) : new Set<string>()
  } catch (error) {
    console.warn(
      '[ChatDispatch] Failed to read Core session snapshot while checking background notification reachability; rejecting sourceTurnId notification:',
      error,
    )
    return new Set<string>()
  }
}

export interface AdmittedChatDispatcherDependencies {
  getMainWindow: () => BrowserWindow | null
  emitChatDispatchAdmissionError: (params: DispatchChatParams, sessionId: string, errorCode: ChatDispatchAdmissionErrorCode, message: string, assistantMessageId?: string) => ChatDispatchAdmissionFailure
  providerManager: ProviderManager
  /** Main-owned authority injected into the admitted Core Host-tool closure. */
  requestCommandApproval: HbsCommandApprovalRequester
  loadPersistedProviderState: (sessionId: string) => ProviderSessionState | null
  persistProviderState: (sessionId: string, state: ProviderSessionState | null) => void
}

export function createAdmittedChatDispatcher(dependencies: AdmittedChatDispatcherDependencies) {
  const {
    awaitAbortableChatDispatchStep,
    bindMainOwnedReasoningRuntime,
    cancelledChatDispatchResult,
    createAssistantMessageIdForDispatch,
    emitMessageMetadataChunk,
    filterAllowedToolsByRuntimeContextPolicy,
    filterCapabilityEntriesByRuntimeContextPolicy,
    isChatRuntimeContextSourceActive,
    markChatDispatchTerminalProjection,
    rejectedRuntimeTaskNotificationClaimResult,
    rememberSessionExecutionRoute,
    resolveCapabilityEntries,
    resolveMcpServerAssets,
  } = chatDispatchSupport
  const { getMainWindow, emitChatDispatchAdmissionError, providerManager, requestCommandApproval, loadPersistedProviderState, persistProviderState } = dependencies
async function dispatchAdmittedChatToSession(
  params: DispatchChatParams,
  admittedSessionTranscriptOwner: HarnessSessionTranscriptOwner,
  dispatchSignal?: AbortSignal,
  admittedPermissionSelection?: ReturnType<typeof resolveSessionPermissionProfileSelection>,
  admittedPermissionCatalogSnapshot?: Readonly<HbsTrustedPermissionProfileCatalogSnapshot>,
  admittedPermissionWorkspaceBinding?: Readonly<HbsMainWorkspaceBinding>,
  admittedPermissionSessionSecurityInstance?: Readonly<HbsSessionSecurityInstanceSnapshot>,
  admittedTurnProjection?: AdmittedChatTurnProjection,
  transcriptLifecycle?: AdmittedChatTranscriptLifecycle,
  onGoalWorkBound?: (work: NonNullable<DispatchChatParams['goalWork']>) => void,
) {
  const dispatchStartedAt = performance.now()
  const voiceDelegatedAt = takeVoiceDelegatedAt(params.sessionId, params.userMessageId)
  const queueWaitMs = voiceDelegatedAt !== undefined ? Math.max(0, Math.round(dispatchStartedAt - voiceDelegatedAt)) : undefined
  const isVoiceDelegatedTurn = voiceDelegatedAt !== undefined
    || Boolean(voiceDelegationForInput(params.sessionId, params.userMessageId)?.callId)
  let assemblyMs: number | undefined
  let mcpDiscoveryMs: number | undefined
  let promptPrepMs: number | undefined
  let preRunTurnAt: number | undefined
  const goalController = currentChatGoalController()
  let goalWork = params.goalWork
  let directGoalSource = !params.scheduledDelivery && !params.agentTaskWork && !params.interruptedContinuation && !params.goalContinuation && !params.runtimeTaskContinuation && !params.inboxContinuation && !params.orchestratorContinuation ? params.userMessageId : undefined
  const agentTasks = currentAgentTaskService()
  if (params.agentTaskWork) resolveAgentTaskWork(params.agentTaskWork, params.sessionId)
  const inheritedToolNames = params.agentTaskWork ? params.allowedTools : undefined
  const inheritedMcpServerIds = params.agentTaskWork ? resolveAgentTaskWork(params.agentTaskWork, params.sessionId).mcpServerIds : undefined
  const scheduledGoalSource = params.scheduledDelivery && goalWork ? goalController?.approvalSource(goalWork)?.id : undefined
  let agentTaskSourceUserId = scheduledGoalSource ?? params.goalContinuation?.approvalSourceMessageId
    ?? params.orchestratorContinuation?.approvalSourceMessageId
    ?? params.userMessageId
  const agentInteractions = new Map<'approval' | 'question', number>()
  const agentInteraction = (reason: 'approval' | 'question', delta: number) => {
    const work = params.agentTaskWork
    if (!work || agentTasks?.activeWorkForChild(params.sessionId) !== work) return
    agentInteractions.set(reason, Math.max(0, (agentInteractions.get(reason) ?? 0) + delta))
    agentTasks.waiting(work, agentInteractions.get('approval') ? 'approval' : agentInteractions.get('question') ? 'question' : undefined)
  }
  const goalCommandApproval: HbsCommandApprovalRequester = async (request) => {
    const interactionWork = goalWork
    const waiting = interactionWork ? goalController?.beginInteraction(interactionWork, 'approval') : false
    agentInteraction('approval', 1)
    try {
      const result = await requestCommandApproval(request)
      if (waiting && interactionWork) goalController?.finishInteraction(interactionWork, 'approval', result.status === 'approved')
      return result
    } catch (error) {
      if (waiting && interactionWork) goalController?.finishInteraction(interactionWork, 'approval', false)
      throw error
    } finally {
      agentInteraction('approval', -1)
    }
  }
  if (dispatchSignal?.aborted) {
    return cancelledChatDispatchResult()
  }
  // Resolve session identity, runtime assembly, and the initial tool surface.
  const win = getMainWindow()
  assertAdmittedChatSessionTranscriptOwner(params.sessionId, admittedSessionTranscriptOwner)
  if (!transcriptLifecycle
      || transcriptLifecycle.observedOwner !== admittedSessionTranscriptOwner) {
    throw new ChatSessionCoreRouteUnsupportedError()
  }
  const pendingUserTurn = transcriptLifecycle.pendingUserTurn
  if (pendingUserTurn && (
    pendingUserTurn.messageId !== params.userMessageId?.trim()
    || pendingUserTurn.displayContent !== params.rawUserContent
    || pendingUserTurn.modelContent !== params.content
  )) {
    return emitChatDispatchAdmissionError(
      params,
      params.sessionId,
      'chat_dispatch_invalid_request',
      'The admitted pending user turn no longer matches this dispatch.',
      admittedTurnProjection?.assistantMessageId,
    )
  }
  const rejectUnsupportedCoreRoute = (reason = 'This Core-owned conversation does not support the requested HBS capability yet.') => emitChatDispatchAdmissionError(
    params,
    params.sessionId,
    'chat_session_core_route_unsupported',
    reason,
    admittedTurnProjection?.assistantMessageId,
  )
  const runtimeAuthorityGeneration = getMainSessionRuntimeAuthorityGeneration(params.sessionId)
  let sessionMetadata = getSessionMetadata(params.sessionId)
  const secretary = hasSecretaryProfile(sessionMetadata)
  const extensionAgent = hasExtensionAgentProfile(sessionMetadata)
  const pluginTurn = extensionAgent ? extensionAgentTurnState(params.sessionId, params.requestId) : undefined
  const isolated = secretary || extensionAgent
  params = hydrateSessionExecutionRoute(params, sessionMetadata)
  if (extensionAgent && params.backendType !== 'native_agent') return rejectUnsupportedCoreRoute('Plugin agent sessions require a native model route.')
  if (secretary && isExternalAgentBackend(params.backendType)) return rejectUnsupportedCoreRoute('秘书会话需要由宿主执行工具隔离，请选择原生 API 模型。')
  const appConfig = loadConfig()
  const sessionRoute = prepareChatDispatchSessionRoute({
    params, appConfig, sessionMetadata, isolated, secretary, admittedPermissionWorkspaceBinding,
  })
  params = sessionRoute.params
  if (sessionRoute.status === 'workspace_required') {
    return emitChatDispatchAdmissionError(
      params,
      params.sessionId,
      'chat_dispatch_invalid_request',
      'External agent execution requires a Main-registered workspace.',
      admittedTurnProjection?.assistantMessageId,
    )
  }
  const {
    orchestratorTurnConfig, orchestratorReadOnlyPlanning, orchestratorContinuationSourceTurnId,
    hostWorkspaceBinding, hostWorkspaceBindingIsIssuedForSession, hostBoundWorkspacePath,
    externalAgentWorkspaceBinding, externalAgentWorkspacePath,
    projectWorkspacePath, workspaceAssetAuthorityIssuer, promptRoute,
  } = sessionRoute
  const assemblyStartedAt = performance.now()
  const activeCallForSession = livePerception.activeCall?.owner.sessionId === params.sessionId
  const assemblyMetadata = !activeCallForSession && isLiveLeanDisclosurePinned(sessionMetadata)
    ? { ...(sessionMetadata ?? {}), [LIVE_LEAN_DISCLOSURE_METADATA_KEY]: false }
    : sessionMetadata
  let runtimeAssembly = await awaitAbortableChatDispatchStep(resolveSessionRuntimeAssemblyForDispatch(params.sessionId, {
    inheritedToolNames,
    inheritedMcpServerIds,
    workspacePath: projectWorkspacePath,
    ...(workspaceAssetAuthorityIssuer ? { workspaceAuthorityIssuer: workspaceAssetAuthorityIssuer } : {}),
    metadata: assemblyMetadata, route: promptRoute,
    signal: dispatchSignal,
  }), dispatchSignal)
  assemblyMs = Math.max(0, Math.round(performance.now() - assemblyStartedAt))
  if (runtimeAssembly === undefined) return cancelledChatDispatchResult()
  let explicitSkillPrompt: string | undefined
  let selectedSkill: { id: string; scope: AssetInventoryEntry['scope'] } | undefined
  try {
    const content = params.rawUserContent ?? params.content
    if (parseChatSkillCommand(content)) {
      const inventory = await awaitAbortableChatDispatchStep(refreshSessionRuntimeAssetInventory(projectWorkspacePath, params.sessionId, workspaceAssetAuthorityIssuer), dispatchSignal)
      if (inventory === undefined) return cancelledChatDispatchResult()
      const incompleteScopes = inventory.errors.filter((error) => error.kind === 'skill' && error.affectsResolution !== false).map((error) => error.scope)
      if (projectWorkspacePath && !inventory.roots.workspaceRoot) incompleteScopes.push('workspace')
      const selectable = projectSessionSkills(inventory, runtimeAssembly?.capabilityPolicy, 'selection')
      explicitSkillPrompt = compileExplicitChatSkill(content, selectable.assets.filter((entry): entry is AssetInventoryEntry<SkillAsset> => entry.kind === 'skill' && entry.asset.kind === 'skill'), incompleteScopes,
        selection => {
          if (runtimeAssembly?.mountedSkillIds && (selection.scope !== 'system' || !runtimeAssembly.mountedSkillIds.includes(selection.id))) {
            throw new Error('所选技能不适用于当前工作面。')
          }
          selectedSkill = selection
        })
    }
  } catch (error) {
    return emitChatDispatchAdmissionError(params, params.sessionId, 'chat_dispatch_invalid_request', error instanceof Error ? error.message : String(error), admittedTurnProjection?.assistantMessageId)
  }
  const turnIntent = 'generic_chat'
  const initialToolSurfaceLifecycleDecision = resolveEffectiveToolSurfaceLifecycleDecision({
    backendType: params.backendType,
    allowedTools: params.allowedTools,
    capabilityEntries: resolveCapabilityEntries(params, runtimeAssembly, sessionMetadata),
  })
  // Preserve the raw caller selection until the final Host-bound compile. An
  // intermediate compiler result is diagnostic only and must never become a
  // new hard allowlist, otherwise a rejected name can turn into an explicit
  // empty list and erase unrelated Host capabilities on the second pass.
  let effectiveAllowedTools = Array.isArray(params.allowedTools) ? [...params.allowedTools] : []
  let effectiveAllowedToolsSource = initialToolSurfaceLifecycleDecision?.requestedAllowedToolsSource
    ?? (Array.isArray(params.allowedTools) ? 'explicit-caller' : undefined)
  if ((isolated || !Array.isArray(params.allowedTools)) && Array.isArray(runtimeAssembly?.permittedTools)) {
    if (isolated && Array.isArray(params.allowedTools)) {
      const permitted = new Set(runtimeAssembly.permittedTools)
      effectiveAllowedTools = params.allowedTools.filter(name => permitted.has(resolveBuiltinToolLogicalName(name)))
      effectiveAllowedToolsSource = 'explicit-caller'
    } else {
      effectiveAllowedTools = [...runtimeAssembly.permittedTools]
      effectiveAllowedToolsSource = 'profile-default'
    }
  }
  let toolsSourceEnabled = isChatRuntimeContextSourceActive(
    runtimeAssembly?.runtimeContextPolicy,
    'tools',
  )
  const policyAllows = (name: string) => toolPolicyAllows(runtimeAssembly?.capabilityPolicy, name,
    !extensionAgent && sceneAllowsBuiltin(runtimeAssembly?.builtinTools, 'access_tool_catalog'))
  effectiveAllowedTools = filterAllowedToolsByRuntimeContextPolicy(
    effectiveAllowedTools,
    runtimeAssembly?.runtimeContextPolicy,
  ).filter(policyAllows)
  // Configure the selected provider transport while leaving prompt payloads untouched.
  let executionRoute = resolveExecutionRoute(params)
  if (!executionRoute) {
    return emitChatDispatchAdmissionError(
      params,
      params.sessionId,
      'chat_dispatch_invalid_request',
      'A complete direct-model or external-agent execution route must be selected before dispatch.',
      admittedTurnProjection?.assistantMessageId,
    )
  }
  const cliBackend = executionRoute.kind === 'external_agent'
    ? executionRoute.runtimeId
    : null
  let apiProviderConfig: ReturnType<typeof resolveApiProviderConfig> | null = null
  sessionMetadata = ensureAdmittedSessionModalityRoutingMetadata(params.sessionId, sessionMetadata, appConfig)
  const modelTuning = runtimeAssembly?.modelTuning ?? resolveModelTuning(appConfig.modelTuning, promptRoute)
  if (executionRoute.kind === 'direct_model') {
    apiProviderConfig = resolveApiProviderConfig(
      params.apiProvider,
      params.model,
      withSessionPromptCache(appConfig, params.apiProvider, params.model, sessionMetadata),
      resolveSessionCacheAffinityId(params.sessionId),
      pluginTurn?.request.sampling ? { ...(runtimeAssembly?.samplingParameters ?? modelTuning.samplingParameters), ...pluginTurn.request.sampling } : runtimeAssembly?.samplingParameters ?? modelTuning.samplingParameters,
    )
    if (!apiProviderConfig) {
      return emitProviderNotConfiguredDispatchFailure(win, params, admittedTurnProjection)
    }
    if (extensionAgent) {
      const { guardExtensionModel } = await import('../../extensions/extension-agent-inference')
      apiProviderConfig = guardExtensionModel(apiProviderConfig, appConfig.auxiliaryRouting, sessionMetadata?.extensionInstallationId, dispatchSignal)
    }
  }
  if (executionRoute.kind === 'direct_model' && !executionRoute.modelId && apiProviderConfig?.model) {
    executionRoute = Object.freeze({ ...executionRoute, modelId: apiProviderConfig.model })
  }
  params = bindMainOwnedReasoningRuntime(params, executionRoute, apiProviderConfig?.model, apiProviderConfig?.baseUrl)
  const speedTier = apiProviderConfig
    ? (orchestratorTurnConfig && orchestratorTurnConfig.modelSlotSource !== 'session_fallback'
        ? resolveOrchestratorChatSpeedTier(orchestratorTurnConfig.speedTier, params, apiProviderConfig)
        : bindMainChatSpeedTier(params, apiProviderConfig, sessionMetadata,
            params.agentTaskWork ? getSessionMetadata(resolveAgentTaskWork(params.agentTaskWork, params.sessionId).parentSessionId) : undefined))
    : undefined
  const canonicalTurnRoute = bindAdmittedChatTurnCanonicalRoute(
    admittedTurnProjection, executionRoute, apiProviderConfig?.model,
    executionRoute.kind === 'direct_model'
      ? appConfig.providers[executionRoute.providerId]?.displayName
      : undefined,
  )
  const harnessCoreMigrationScope = resolveChatDispatchHarnessCoreMigrationScope({
    executionRoute,
  })
  if (
    transcriptLifecycle.observedOwner === 'legacy'
    && harnessCoreMigrationScope === 'core_required'
  ) return rejectUnsupportedCoreRoute()
  providerManager.configureForExecutionRoute(executionRoute, {
    providerConfig: apiProviderConfig,
    sessionId: params.sessionId,
    persistedState: loadPersistedProviderState(params.sessionId),
  })
  if (pluginTurn?.request.responseJsonSchema) {
    const { extensionOutputContract } = await import('../../extensions/extension-agent-inference')
    const output = extensionOutputContract(pluginTurn.request.responseJsonSchema, providerManager.supportsSessionFinalOutputSchema(params.sessionId))
    if (output.finalOutput) params = { ...params, finalOutput: output.finalOutput }
    if (output.context && !pluginTurn.context.some(block => block.id === output.context.id)) pluginTurn.context.push(output.context)
  }
  const providerHistoryOwnership = providerManager.getSessionContextHistoryOwnership(params.sessionId)
  const providerName = providerManager.getSessionProviderName(params.sessionId)
  const astraEndpoint = apiProviderConfig && isOfficialOpenAIAPIRoute(apiProviderConfig)
    ? resolveOfficialOpenAIEndpoint(apiProviderConfig.baseUrl) : undefined
  const astraModel = params.model ?? apiProviderConfig?.model
  if (!params.astra && (params.samplingRetry || params.interruptedContinuation)) {
    try {
      const db = getDb()
      const astra = db.transaction(() => readAstraTurnRecovery(db, {
        sessionId: params.sessionId, messageId: params.userMessageId, modelId: astraModel, endpoint: astraEndpoint,
        requestId: params.samplingRetry?.requestId, fromTurnId: params.interruptedContinuation?.fromTurnId,
      }))()
      if (astra) params = { ...params, astra }
    } catch {
      return emitChatDispatchAdmissionError(params, params.sessionId, 'chat_dispatch_invalid_request',
        '无法确认原轮次的 Astra 选项。请核对模型和媒体范围后重新发送。', admittedTurnProjection?.assistantMessageId)
    }
  }
  if (params.astra && (!astraEndpoint || providerName !== 'openai-responses'
    || apiProviderConfig?.protocolAdapterId || !isAstra63(astraModel) || orchestratorTurnConfig)) {
    return emitChatDispatchAdmissionError(params, params.sessionId, 'chat_dispatch_invalid_request',
      '持久推理与音视频复核仅支持官方 OpenAI Responses 的 GPT-6.3 Astra 单模型会话。', admittedTurnProjection?.assistantMessageId)
  }
  const transcriptWriterSelection = createAdmittedChatTranscriptWriterSelection({
    transcriptLifecycle,
    allowUnassignedCoreClaim: isHbsHarnessCoreSessionProfile(sessionMetadata),
    migrationScope: harnessCoreMigrationScope,
  })
  if (
    harnessCoreMigrationScope === 'legacy_compatibility'
    && transcriptWriterSelection.selectForProductMutation() === 'core_route_unsupported'
  ) return rejectUnsupportedCoreRoute()
  trackChatRateRoute(params.sessionId, apiProviderConfig ?? undefined, executionRoute.kind === 'direct_model' ? executionRoute.modelId ?? undefined : undefined)
  const hasRawHarnessModel = providerManager.hasSessionHarnessCoreModel(params.sessionId)
  const plannedReasoning = projectHbsHarnessReasoningOptions(params.reasoningConfig)
  const chatFunctionToolIssue = providerName?.startsWith('openai-compatible-') && apiProviderConfig
    && !apiProviderConfig.protocolAdapterId && isOfficialOpenAIAPIRoute(apiProviderConfig)
    ? openAIChatFunctionToolIssue(params.model ?? apiProviderConfig.model ?? '', plannedReasoning?.effort)
    : undefined
  const hasRawHarnessCoreToolModel = providerManager
    .hasSessionHarnessCoreToolModel(params.sessionId) && !chatFunctionToolIssue
  if (extensionAgent && (executionRoute.kind !== 'direct_model' || !hasRawHarnessCoreToolModel && (runtimeAssembly?.permittedTools.length || runtimeAssembly?.mcpServerAssets.length))) return rejectUnsupportedCoreRoute('The selected model does not support the isolated tool runtime.')
  const canonicalProviderBaseUrl = executionRoute.kind === 'direct_model'
    ? resolveProviderRouteBaseUrl(
        executionRoute.providerId,
        apiProviderConfig?.baseUrl ?? appConfig.providers[executionRoute.providerId]?.baseUrl,
      )
    : undefined
  const mainContextWindowCapability = resolveMainDispatchContextWindowCapability({
    protocolAdapterId: apiProviderConfig?.protocolAdapterId,
    protocolConfig: executionRoute.kind === 'direct_model' ? appConfig.providers[executionRoute.providerId] : undefined,
    executionRoute,
    modelId: executionRoute.modelId ?? params.model,
    canonicalBaseUrl: canonicalProviderBaseUrl,
    actualProductRoute: executionRoute.kind === 'direct_model'
      && providerHistoryOwnership === 'provider_thread'
          ? providerName
      : undefined,
    endpointScopedOverrides: executionRoute.kind === 'direct_model'
      ? resolveEndpointScopedContextWindowOverrides(
          appConfig.providers[executionRoute.providerId],
          canonicalProviderBaseUrl,
        )
      : undefined,
  })
  const canPersistCurrentUserModelContent = Boolean(
    win
    && params.emitResponses !== false
    && !params.samplingRetry
    && !params.interruptedContinuation
    && !params.runtimeTaskContinuation
    && !params.inboxContinuation
    && !params.orchestratorContinuation
    && !params.goalContinuation?.fromTurnId
    && params.userMessageId?.trim(),
  )
  const pendingCurrentUserForHistory = !transcriptLifecycle.selectedWriter && pendingUserTurn
    ? {
        messageId: pendingUserTurn.messageId,
        images: pendingUserTurn.images,
      }
    : undefined
  const loadedMainProviderContext = loadMainProviderDispatchWorkingContext({
    params,
    allowAutomaticReplacement: false,
    consumePersistedReplacement: false,
    coreDispatchWindow: transcriptLifecycle.observedOwner === 'core_v1' && executionRoute.kind === 'direct_model'
      && hasRawHarnessModel && !params.continuation,
    ...(pendingCurrentUserForHistory ? {
      pendingCurrentUser: pendingCurrentUserForHistory,
    } : {}),
  })
  const mainProviderHistory = loadedMainProviderContext.providerHistory
  params = {
    ...params,
    history: mainProviderHistory.history,
    providerHistorySource: mainProviderHistory.source,
  }
  const messages = loadedMainProviderContext.messages
  const accountingMessages = loadedMainProviderContext.accountingMessages
  const activeCoreTurnIds = (): Set<string> | null => resolveReachableCoreTurnIds(
    transcriptLifecycle.observedOwner,
    () => {
      const database = getDb()
      return database.transaction(() => readCoreNotificationTurnsInDatabase(database, params.sessionId))()
    },
  )
  let reachableCoreTurns: Set<string> | null | undefined
  const goalSources = params.goalContinuation?.fromTurnId && !params.goalContinuation.allowInterrupted
    && goalWork && !params.samplingRetry && runtimeAssembly?.envelopeMode !== 'bare'
    ? goalController?.continuationSources(goalWork) : undefined
  const preparedRuntimeTaskNotification = prepareChatDispatchRuntimeTaskNotification({
    sessionId: params.sessionId,
    ...(hostBoundWorkspacePath ? { workspacePath: hostBoundWorkspacePath } : {}),
    ...(params.runtimeTaskNotificationClaim
      ? { runtimeTaskNotificationClaim: params.runtimeTaskNotificationClaim }
      : {}),
    hasCanonicalUserTurn: canPersistCurrentUserModelContent,
    ...(goalSources && { goalSources, runtimeAuthorityGeneration }),
    continuation: Boolean(params.continuation),
    coreRequired: harnessCoreMigrationScope === 'core_required',
    ...(params.runtimeTaskContinuation ? { runtimeTaskContinuation: params.runtimeTaskContinuation, runtimeAuthorityGeneration } : {}),
    isNotificationSourceReachable: (notification) => {
      if (typeof notification.data?.sourceTurnId !== 'string') return true
      if (reachableCoreTurns === undefined) reachableCoreTurns = activeCoreTurnIds()
      return reachableCoreTurns === null || reachableCoreTurns.has(notification.data.sourceTurnId)
    },
    ...(dispatchSignal === undefined ? {} : { signal: dispatchSignal }),
    selectLegacyWriterForProductMutation: () => (
      transcriptWriterSelection.selectForProductMutation()
    ),
  })
  if (preparedRuntimeTaskNotification.status !== 'ready') {
    return preparedRuntimeTaskNotification.status === 'claim_rejected'
      ? rejectedRuntimeTaskNotificationClaimResult()
      : rejectUnsupportedCoreRoute()
  }
  const runtimeTaskNotificationPrompt = preparedRuntimeTaskNotification.legacyPrompt
  const providerMessageOverlayParts: ChatDispatchProviderMessageOverlayParts = {
    'runtime-task-notification': runtimeAssembly?.envelopeMode === 'bare' ? undefined : runtimeTaskNotificationPrompt,
  }
  const currentUserProviderContent = params.continuation
    ? (params.content || '[Continue the previous assistant response]')
    : params.content
  let currentUserModelContent = buildChatDispatchProviderMessageOverlayUserModelContent(
    providerMessageOverlayParts,
    currentUserProviderContent,
  )
  const hasNoPriorHistory = mainProviderHistory.fullHistoryLoaded
    && messages.length === 0
    && accountingMessages.length === 0
    && !mainProviderHistory.replacement
  const shouldConsiderAutoSessionTitle =
    isAutoSessionTitleGenerationEnabled()
    && hasNoPriorHistory
    && !params.continuation
    && !params.samplingRetry
    && !params.interruptedContinuation
    && !params.runtimeTaskContinuation
    && !params.inboxContinuation
    && !params.orchestratorContinuation
    && !params.goalContinuation
    && !params.agentTaskWork
    && params.emitResponses !== false
  const currentUserImages = projectVoiceFrameImages(
    loadedMainProviderContext.currentUserImages,
    voiceDelegationForInput(params.sessionId, params.userMessageId),
    providerName,
    canonicalTurnRoute.modelId,
  )
  messages.push({
    role: 'user',
    content: currentUserModelContent,
    ...(currentUserImages.length
      ? { images: currentUserImages.map((image) => ({ ...image })) }
      : {}),
  })
  accountingMessages.push({
    id: params.userMessageId?.trim() || `pending-user:${params.requestId ?? randomUUID()}`,
    role: 'user',
    content: currentUserModelContent,
    timestamp: Date.now(),
    isComplete: true,
    ...(currentUserImages.length
      ? { images: currentUserImages.map((image) => ({ ...image })) }
      : {}),
  })
  const responseMeta = Object.freeze({
    backendType: canonicalTurnRoute.backendType,
    model: canonicalTurnRoute.modelId ?? undefined,
    modelLabel: canonicalTurnRoute.modelLabel ?? undefined,
    providerLabel: canonicalTurnRoute.providerLabel,
  })
  const assistantMessageId = admittedTurnProjection?.assistantMessageId ?? (
    win
      && params.emitResponses !== false
      && !params.continuation?.messageId
      ? createAssistantMessageIdForDispatch()
      : undefined
  )
  const responseRoutingMeta = {
    ...responseMeta,
    userMessageId: params.userMessageId,
    ...(assistantMessageId ? { messageId: assistantMessageId } : {}),
    ...(params.continuation?.messageId ? { continuationMessageId: params.continuation.messageId } : {}),
  }
  const emitProviderStreamStart = createNativeProviderStreamStartEmitter({ win, params, responseRoutingMeta })
  // Refresh native runtime registry/tools only when explicit /skill refreshed inventory.
  if (params.backendType === 'native_agent' && explicitSkillPrompt !== undefined) {
    runtimeAssembly = await awaitAbortableChatDispatchStep(resolveSessionRuntimeAssemblyForDispatch(params.sessionId, {
      inheritedToolNames,
      inheritedMcpServerIds,
      workspacePath: projectWorkspacePath,
      ...(workspaceAssetAuthorityIssuer ? { workspaceAuthorityIssuer: workspaceAssetAuthorityIssuer } : {}),
      metadata: sessionMetadata, route: promptRoute,
      signal: dispatchSignal,
    }), dispatchSignal)
    if (runtimeAssembly === undefined) return cancelledChatDispatchResult()
    if (selectedSkill && (runtimeAssembly?.capabilityPolicy?.skills[selectedSkill.id] === 'off'
      || runtimeAssembly?.mountedSkillIds && !runtimeAssembly.mountedSkillIds.includes(selectedSkill.id))) {
      return emitChatDispatchAdmissionError(params, params.sessionId, 'chat_dispatch_invalid_request', '当前工作面已停用所选技能。', admittedTurnProjection?.assistantMessageId)
    }
    toolsSourceEnabled = isChatRuntimeContextSourceActive(
      runtimeAssembly?.runtimeContextPolicy,
      'tools',
    )
    if (!Array.isArray(params.allowedTools) && Array.isArray(runtimeAssembly?.permittedTools)) {
      effectiveAllowedTools = [...runtimeAssembly.permittedTools]
      effectiveAllowedToolsSource = 'profile-default'
    }
    effectiveAllowedTools = filterAllowedToolsByRuntimeContextPolicy(
      effectiveAllowedTools,
      runtimeAssembly?.runtimeContextPolicy,
    ).filter(policyAllows)
  }
  // Build PromptEnvelope inputs and the final provider-visible tool surface.
  const configuredMediaRoute = resolveMediaReadRoute({
    providerName, provider: apiProviderConfig?.provider, baseUrl: apiProviderConfig?.baseUrl,
    protocolAdapterId: apiProviderConfig?.protocolAdapterId, model: params.model ?? apiProviderConfig?.model,
  })
  const disabledMediaRoutes = disabledMediaReadRoutes(runtimeAssembly?.toolPreferences)
  if (params.astra?.media && disabledMediaRoutes.includes('openai')) {
    return emitChatDispatchAdmissionError(params, params.sessionId, 'chat_dispatch_invalid_request',
      '此助手已停用 OpenAI 音视频读取。请在「工具 → 读取音视频 → 渠道与模型」中启用后再复核。', admittedTurnProjection?.assistantMessageId)
  }
  const providerMediaReadRoute = executionRoute.kind === 'direct_model' && !orchestratorTurnConfig && !params.astra?.media
    ? bindMediaReader(appConfig, configuredMediaRoute, disabledMediaRoutes) : undefined
  const structuredToolsRequestIntent = resolveStructuredToolsRequestIntent({
    content: params.rawUserContent ?? params.content,
  })
  let effectiveRuntimePrompt = resolveEffectiveAgentRuntimePrompt(runtimeAssembly)
  let capabilityEntries = toolsSourceEnabled
    ? filterCapabilityEntriesByRuntimeContextPolicy(
      resolveCapabilityEntries(params, runtimeAssembly, getSessionMetadata(params.sessionId), {
        projectCoreToolPresetSelections: executionRoute.kind === 'direct_model',
      }),
      runtimeAssembly?.runtimeContextPolicy,
    ) ?? []
    : []
  // Session controls travel with delegation choices, but are bound by their own owners.
  const toolPrefixDisclosure = snapshotHbsToolPrefixDisclosure(sessionMetadata, appConfig, orchestratorTurnConfig?.phase,
    shouldDeclareSkillsListDirectly(runtimeAssembly), runtimeAssembly?.mcpServerAssets, runtimeAssembly)
  const { asyncToolSurfaceVersion, toolSurfacePolicy } = toolPrefixDisclosure
  const sessionControlNames = createTurnSessionControlNames(asyncToolSurfaceVersion)
  const outsideSessionControls = (name: string) => !sessionControlNames.has(resolveBuiltinToolLogicalName(name))
  effectiveAllowedTools = effectiveAllowedTools.filter(outsideSessionControls)
  capabilityEntries = capabilityEntries.filter(entry => outsideSessionControls(entry.name)
    && (entry.kind === 'mcp.tool' ? !runtimeAssembly?.capabilityPolicy?.mcpDisabled.includes(entry.sourceRef.id) : policyAllows(entry.name)))
  // The automatic surface always includes the session todo tool. Give that
  // default its canonical Host executor even when a profile only selects files.
  if (toolsSourceEnabled && effectiveAllowedToolsSource !== 'explicit-caller' && policyAllows('todo_write')
    && !capabilityEntries.some(entry => entry.name === 'todo_write')) {
    capabilityEntries.push(createBuiltinCapability('todo_write'))
  }
  const routeProvider = executionRoute.kind === 'direct_model' ? executionRoute.providerId : params.apiProvider ?? apiProviderConfig?.provider
  const routeModel = executionRoute.kind === 'direct_model'
    ? executionRoute.modelId ?? params.model ?? apiProviderConfig?.model
    : params.model ?? apiProviderConfig?.model
  const callerToolNames = effectiveAllowedToolsSource === 'explicit-caller' || params.agentTaskWork
    ? new Set((params.allowedTools ?? []).map(name => resolveBuiltinToolLogicalName(secretary ? secretaryModelToolName(name) : name))) : undefined
  const sessionAllows = (name: string) => (!isolated || runtimeAssembly?.permittedTools.includes(name) === true) && isSessionToolSelected(name, runtimeAssembly?.toolPreferences, { provider: routeProvider, model: routeModel })
    && (!callerToolNames || callerToolNames.has(resolveBuiltinToolLogicalName(name)))
  const canManageLibrary = toolsSourceEnabled && hasRawHarnessCoreToolModel && executionRoute.kind === 'direct_model'
    && !orchestratorReadOnlyPlanning && !params.agentTaskWork && sessionAllows('manage_model_library')
    && policyAllows('manage_model_library') && sceneAllowsBuiltin(runtimeAssembly?.builtinTools, 'manage_model_library')
  const {
    backgroundTaskAvailable, webSearchAvailable, imageGenerationAvailable,
    providerVisionCapability, providerImageMediaTypes, providerImageTokenUpperBound, planningInputTokenEstimator,
    capabilityEntries: supportedCapabilities,
  } = resolveChatTurnCapabilities({
    canManageLibrary,
    sessionId: params.sessionId, sessionMetadata,
    model: params.model,
    direct: executionRoute.kind === 'direct_model',
    providerName, apiProviderConfig, appConfig,
    workspacePath: hostBoundWorkspacePath,
    capabilityEntries, toolSurfacePolicy, toolPreferences: runtimeAssembly?.toolPreferences,
  })
  const {
    mediaReadSelected,
    extractKeyframesSelected,
    capabilityEntries: filteredMediaCapabilities,
  } = filterTurnMediaCapabilities({
    supportedCapabilities,
    providerMediaReadRoute,
    providerImageMediaTypes,
    toolsSourceEnabled,
    toolPreferences: runtimeAssembly?.toolPreferences,
    effectiveAllowedToolsSource,
    effectiveAllowedTools,
    hostBoundWorkspacePath,
  })
  capabilityEntries = filteredMediaCapabilities
  const toolSurfaceScenarioActivation = resolveToolSurfaceScenarioActivation({
    entryContext: normalizeToolSurfaceEntryContext(params.toolSurfaceContext),
  })
  const compileTurnTools = (source: string) => {
    const decision = createRuntimeLifecycleBeforeToolCallDecision({
      requestedAllowedTools: effectiveAllowedTools,
      requestedAllowedToolsSource: effectiveAllowedToolsSource,
      capabilityEntries,
      toolsSourceEnabled,
      scenario: toolSurfaceScenarioActivation.effectiveScenario,
      backgroundTaskAvailable,
      source,
    })
    const surface = decision.compiledSurface
    const allowedTools = filterAllowedToolsByRuntimeContextPolicy(surface.allowedTools, runtimeAssembly?.runtimeContextPolicy).filter(policyAllows)
    if (allowedTools.length === surface.allowedTools.length) return { decision, surface }
    const allowed = new Set(allowedTools)
    return { decision, surface: filterCompiledTools(surface, name => allowed.has(name), { allowedTools }) }
  }
  let { decision: finalToolSurfaceLifecycleDecision, surface: compiledRuntimeToolSurface } = compileTurnTools('chat-runtime-final-surface')
  effectiveAllowedTools = compiledRuntimeToolSurface.allowedTools
  capabilityEntries = compiledRuntimeToolSurface.capabilityEntries
  const hostedSearchAdmission = {
    sessionId: params.sessionId,
    permissionSelection: admittedPermissionSelection,
    sessionSecurityInstance: admittedPermissionSessionSecurityInstance,
  }
  const searchPlan = applyChatDispatchSearchPlan({
    params, executionRoute, providerName, apiProviderConfig, canonicalProviderBaseUrl, plannedReasoning,
    hostedSearchAdmission, webSearchExecution: sessionMetadata?.webSearchExecution,
    searchPermitted: sceneAllowsBuiltin(runtimeAssembly?.builtinTools, 'web_search') && effectiveAllowedTools.includes('web_search'),
    hostSearchExecutable: webSearchAvailable && compiledRuntimeToolSurface.executableToolNames.includes('web_search'),
    compiledRuntimeToolSurface,
    effectiveAllowedTools,
    capabilityEntries,
  })
  const { toolExecutionPlan, toolExecutionPlanInput, searchProviderIdentity, hostedTools } = searchPlan
  compiledRuntimeToolSurface = searchPlan.compiledRuntimeToolSurface
  effectiveAllowedTools = searchPlan.effectiveAllowedTools
  capabilityEntries = searchPlan.capabilityEntries
  const permissionTurnId = assistantMessageId ? createHbsHarnessCoreTurnId(assistantMessageId) : randomUUID()
  let approvalSettings: Readonly<PermissionApprovalSettings> = DEFAULT_PERMISSION_APPROVAL_SETTINGS
  let reviewerRuntime: ReturnType<typeof resolveApprovalReviewerProvider> | undefined
  try {
    if (executionRoute.kind === 'direct_model') {
      approvalSettings = resolvePermissionApprovalSettings(appConfig, resolveMainWorkspaceConfigurationId(hostWorkspaceBinding), secretary)
      if (apiProviderConfig) reviewerRuntime = resolveApprovalReviewerProvider({ config: appConfig, executionRoute, providerConfig: apiProviderConfig,
        selection: admittedPermissionSelection?.status === 'ready' && admittedPermissionSelection.selection.approvalReviewer === 'reviewer' ? approvalSettings.reviewerModel : null })
    }
  } catch (error) {
    // Only these two failures have a settings remedy. Anything else, such as the reviewer's OAuth
    // credential store failing, propagates so the dispatch owner logs it and reports an internal error.
    const errorCode = error instanceof Error ? error.message : undefined
    if (errorCode !== 'approval_reviewer_model_unavailable' && errorCode !== 'permission_approval_settings_invalid') throw error
    const message = translate(normalizeLocale(appConfig.localePreference) ?? 'en-US', errorCode === 'approval_reviewer_model_unavailable' ? 'permissions.operation.modelUnavailable' : 'permissions.operation.settingsInvalid')
    if (win && params.emitResponses !== false) emitRendererChatResponse(win, { type: 'error', code: errorCode, sessionId: params.sessionId, message,
      ...(admittedTurnProjection?.assistantMessageId ? { messageId: admittedTurnProjection.assistantMessageId } : {}) })
    return { ok: false as const, errorCode, errorMessage: message, assistantResponseText: '' }
  }
  const continuationApprovalSourceId = scheduledGoalSource ?? params.goalContinuation?.approvalSourceMessageId
    ?? params.orchestratorContinuation?.approvalSourceMessageId
  const continuationApprovalUser = continuationApprovalSourceId
    ? getMessagesByIds(params.sessionId, [continuationApprovalSourceId])[0] : undefined
  const approvalReviewTurnBinding = (
    admittedPermissionSelection?.status === 'ready'
    && admittedPermissionSelection.selection.approvalReviewer === 'reviewer'
    && executionRoute.kind === 'direct_model'
    && apiProviderConfig
  )
    ? params.userMessageId
        ? captureHbsApprovalReviewTurnBinding({
            sessionId: params.sessionId,
            turnId: permissionTurnId,
            source: {
              kind: 'persisted_user_message',
              messageId: continuationApprovalUser?.role === 'user' ? continuationApprovalUser.id : params.userMessageId,
              expectedContent: continuationApprovalUser?.role === 'user' ? continuationApprovalUser.content : params.rawUserContent ?? params.content,
            },
            executionRoute: reviewerRuntime?.executionRoute ?? executionRoute,
            providerConfig: reviewerRuntime?.providerConfig ?? apiProviderConfig,
            delegatedWork: params.agentTaskWork,
          })
        : null
    : undefined
  let approvalReviewEvidenceBinding = approvalReviewTurnBinding
    ? resolveHbsApprovalReviewTurnBinding(approvalReviewTurnBinding, {
        sessionId: params.sessionId,
        turnId: permissionTurnId,
      })
    : null
  let hostExecutionContext: ToolExecutionContext | undefined
  // Cover admission failures and early returns as well as the provider stream.
  using turnAuthority = {
    sealed: false,
    release() {
      try {
        releaseMainWorkspaceToolExecutionContext(hostExecutionContext)
      } finally {
        hostExecutionContext = undefined
        if (approvalReviewEvidenceBinding && !this.sealed) revokeHbsApprovalReviewMainEvidence(approvalReviewEvidenceBinding)
        approvalReviewEvidenceBinding = null
      }
    },
    [Symbol.dispose]() { this.release() },
  }
  const environmentAttachments = readMainHbsSessionEnvironmentAttachments(params.sessionId)
  let persistedEnvironmentSelection = environmentAttachments.status === 'ready'
    ? environmentAttachments.selections[0]
    : undefined
  const currentEnvironmentWorkspaceRoots = hostWorkspaceBinding?.roots.map((root) => root.canonicalPath)
  const environmentMatchesWorkspace = (
    selection: typeof persistedEnvironmentSelection,
  ) => Boolean(
    selection
    && currentEnvironmentWorkspaceRoots
    && selection.workspaceRoots.length === currentEnvironmentWorkspaceRoots.length
    && selection.workspaceRoots.every((root, index) => (
      path.win32.normalize(String(root)).toLowerCase()
        === path.win32.normalize(currentEnvironmentWorkspaceRoots[index]!).toLowerCase()
    )),
  )
  if (
    persistedEnvironmentSelection?.config.state === 'pending'
    && environmentMatchesWorkspace(persistedEnvironmentSelection)
  ) {
    const settledEnvironmentSelection = await waitForMainHbsSessionEnvironmentSelection({
      sessionId: params.sessionId,
      environmentId: persistedEnvironmentSelection.environmentId,
      ...(dispatchSignal ? { signal: dispatchSignal } : {}),
    })
    if (dispatchSignal?.aborted) return cancelledChatDispatchResult()
    // Removal or replacement must not erase the owner boundary and silently
    // recreate a FromThread attachment. Retaining the original Pending value
    // makes this turn remain unavailable until Main receives a concrete owner
    // result; a replacement (including Failed/different roots) is used as-is.
    if (settledEnvironmentSelection) {
      persistedEnvironmentSelection = settledEnvironmentSelection
    }
  }
  const environmentDecision = resolveMainChatEnvironmentSelection({
    attachments: environmentAttachments,
    ...(persistedEnvironmentSelection ? { persistedSelection: persistedEnvironmentSelection } : {}),
    ...(hostBoundWorkspacePath ? { hostBoundWorkspacePath } : {}),
    ...(currentEnvironmentWorkspaceRoots
      ? { currentWorkspaceRoots: currentEnvironmentWorkspaceRoots }
      : {}),
  })
  const defaultEnvironmentSelection = environmentDecision.defaultSelection
  const environmentSelection = orchestratorReadOnlyPlanning
    ? defaultEnvironmentSelection
    : environmentDecision.selection
  const networkProxyFeature = appConfig.features?.network_proxy
  const configuredShellEnvironment = appConfig.sandbox?.shellEnvironmentPolicy
  const permissionInput = {
    approvalSettings,
    backendType: params.backendType,
    apiProviderConfigured: Boolean(apiProviderConfig),
    ...(hostWorkspaceBinding ? { hostWorkspaceBinding } : {}),
    ...(hostBoundWorkspacePath ? { hostBoundWorkspacePath } : {}),
    ...(admittedPermissionSelection ? { admittedPermissionSelection } : {}),
    ...(admittedPermissionCatalogSnapshot ? { admittedPermissionCatalogSnapshot } : {}),
    ...(admittedPermissionSessionSecurityInstance
      ? { admittedPermissionSessionSecurityInstance }
      : {}),
    ...(environmentSelection ? { environmentSelection } : {}),
    networkProxyFeatureEnabled: wasRetiredNetworkProxyEnabled(networkProxyFeature),
    ...(appConfig.sandbox?.windowsSandbox === undefined
      ? {}
      : { sandboxImplementation: appConfig.sandbox.windowsSandbox }),
    ...(appConfig.sandbox?.sandboxPrivateDesktop === undefined
      ? {}
      : { sandboxPrivateDesktop: appConfig.sandbox.sandboxPrivateDesktop }),
    ...(appConfig.sandbox?.allowLoginShell === undefined
      ? {}
      : { allowLoginShell: appConfig.sandbox.allowLoginShell }),
    ...(configuredShellEnvironment === undefined
      ? {}
      : { shellEnvironmentPolicy: configuredShellEnvironment }),
    sessionId: params.sessionId,
    turnId: permissionTurnId,
  }
  const createTurnPermissionResolution = (binding?: Readonly<HbsApprovalReviewTurnBinding>) =>
    createMainChatTurnPermissionState({
      ...permissionInput,
      modelId: executionRoute.modelId,
      ...(binding ? { approvalReviewTurnBinding: binding } : {}),
    })
  const turnPermissionResolution = createTurnPermissionResolution(
    approvalReviewTurnBinding ?? undefined,
  )
  let hostTurnPermissionState = turnPermissionResolution?.status === 'ready'
    ? turnPermissionResolution.state
    : undefined
  prepareApprovalReviewForTurn(approvalReviewEvidenceBinding, hostTurnPermissionState)
  if (hostTurnPermissionState && defaultEnvironmentSelection && !orchestratorReadOnlyPlanning) {
    recordDefaultChatEnvironment(params.sessionId, defaultEnvironmentSelection, hostTurnPermissionState)
  }
  const restrictBuiltins = !!runtimeAssembly?.builtinTools && runtimeAssembly.builtinTools.mode !== 'inherit'
  const runCodeEnabled = policyAllows('run_code') && sceneAllowsBuiltin(runtimeAssembly?.builtinTools, 'run_code') && !isolated && toolsSourceEnabled && isSessionToolSelected('run_code', runtimeAssembly?.toolPreferences)
    && (!params.agentTaskWork || inheritedToolNames?.includes('run_code') === true)
  let pendingMcp: Parameters<typeof createChatHarnessCoreToolAdmission>[0]['pendingMcp']
  if (toolsSourceEnabled && hostBoundWorkspacePath) {
    const mcpStartedAt = performance.now()
    const discoveryInput = {
      sessionId: params.sessionId,
      ...(hostTurnPermissionState ? { environment: hostTurnPermissionState.environment } : {}),
      allowWorkspaceStdio: hostTurnPermissionState?.sandboxMode === 'danger-full-access'
        && hostTurnPermissionState.environmentId === 'local',
      mountedAssets: resolveMcpServerAssets(params, runtimeAssembly),
      ...(hostBoundWorkspacePath ? { workspacePath: hostBoundWorkspacePath } : {}),
      ...(dispatchSignal ? { signal: dispatchSignal } : {}),
    }
    const directMcp = executionRoute.kind === 'direct_model'
    const discovery = directMcp ? startChatEnvironmentMcpDiscovery(discoveryInput) : []
    // A pick waits for this one existing service to become ready before declaring the turn.
    // The rest of the directory retains its ordinary progressive disclosure.
    if (params.mcpRequest) {
      await discovery.find(service => service.id === params.mcpRequest?.serverId)?.discovery
      if (dispatchSignal?.aborted) return cancelledChatDispatchResult()
    }
    const select = (entries: RuntimeCapabilityEntry[]) => directMcp
      ? selectDirectMcp(entries, runtimeAssembly)
      : entries.filter(entry => !runtimeAssembly?.capabilityPolicy?.mcpDisabled.includes(entry.sourceRef.id) && sessionAllowsMcpTool(entry, runtimeAssembly?.mcpToolRestriction))
    const explicitMcpNames = effectiveAllowedToolsSource === 'explicit-caller'
      ? filterAllowedToolsByRuntimeContextPolicy(params.allowedTools, runtimeAssembly?.runtimeContextPolicy)
          .filter(name => outsideSessionControls(name) && name !== 'access_mcp_service' && !getCanonicalToolRegistryEntry(name))
      : undefined
    const directCatalog = directMcp && !extensionAgent && !restrictBuiltins ? projectChatMcpCatalog(discovery, select, explicitMcpNames, true,
      inheritedToolNames?.includes('access_mcp_service') ? inheritedMcpServerIds : undefined) : undefined
    const environmentMcpCapabilities = directCatalog?.ready ?? (extensionAgent || restrictBuiltins ? select((await Promise.all(discovery.map(entry => entry.discovery))).flat()) : select(await discoverChatEnvironmentMcpCapabilities(discoveryInput)))
    pendingMcp = directCatalog?.pending
    if (dispatchSignal?.aborted) return cancelledChatDispatchResult()
    if (environmentMcpCapabilities.length > 0) {
      const discoveredServers = new Set(environmentMcpCapabilities.map(entry => entry.sourceRef.id))
      const byId = new Map(capabilityEntries.filter(entry => entry.kind !== 'mcp.tool'
        || !discoveredServers.has(entry.sourceRef.id)).map((entry) => [entry.id, entry]))
      for (const entry of environmentMcpCapabilities) {
        if (!byId.has(entry.id)) byId.set(entry.id, entry)
      }
      capabilityEntries = [...byId.values()]
      if (effectiveAllowedToolsSource !== 'explicit-caller') {
        effectiveAllowedTools = [...new Set([
          ...effectiveAllowedTools,
          ...environmentMcpCapabilities.map((entry) => entry.name),
        ])]
      } else {
        // Discovery happens after the first surface compile. Restore only the
        // caller-selected MCP names that could not exist before tools/list;
        // do not widen the explicit list to every discovered server tool.
        const discoveredNames = new Set(environmentMcpCapabilities.map(entry => entry.name))
        effectiveAllowedTools = [...new Set([...resolveDiscoveredHbsMcpToolSelection(environmentMcpCapabilities, effectiveAllowedTools),
          ...resolveDiscoveredHbsMcpToolSelection(environmentMcpCapabilities,
            explicitMcpNames ?? [])
            .filter(name => discoveredNames.has(name)),
        ])]
      }
      const refreshed = compileTurnTools('chat-runtime-environment-capabilities')
      finalToolSurfaceLifecycleDecision = refreshed.decision
      compiledRuntimeToolSurface = refreshed.surface
      effectiveAllowedTools = compiledRuntimeToolSurface.allowedTools
      capabilityEntries = compiledRuntimeToolSurface.capabilityEntries
    }
    mcpDiscoveryMs = Math.max(0, Math.round(performance.now() - mcpStartedAt))
  }
  if (params.mcpRequest && (executionRoute.kind !== 'direct_model'
    || !hasRequestedMcp(params.mcpRequest, capabilityEntries, effectiveAllowedTools))) {
    return emitChatDispatchAdmissionError(params, params.sessionId, 'chat_dispatch_invalid_request',
      '本轮选择的 MCP 服务或工具未获准、已更改或连接失败。请检查挂载与授权后重新选择。', admittedTurnProjection?.assistantMessageId)
  }
  const requestedHostContextToolNames = effectiveAllowedTools.filter(
    name => isDirectApiHostContextBoundRuntimeCapabilityName(name)
      || capabilityEntries.some(entry => entry.kind === 'mcp.tool' && entry.name === name),
  )
  const admittedPendingReviewerUser = params.rendererUserTurnClaim === 'new'
    ? pendingUserTurn
    : undefined
  const deferredReviewerEnvironmentHasNoDynamicCapabilities =
    isMainChatEnvironmentSelectionStaticForDeferredCore(environmentSelection)
  const deferredReviewerToolSurfaceIsStatic =
    isDeferredChatHarnessCoreToolSurfaceEligible({
      providerAllowedTools: effectiveAllowedTools,
      compiledSurface: compiledRuntimeToolSurface,
      pendingMcp,
    })
  const defersCoreReviewerAuthorityUntilDurableTurn = Boolean(
    admittedPendingReviewerUser
    && (requestedHostContextToolNames.length > 0 || pendingMcp)
    // Main-issued child work carries the parent's admitted tools as an explicit
    // list. It still needs its own durable user row before reviewer binding.
    && (effectiveAllowedToolsSource !== 'explicit-caller' || Boolean(params.agentTaskWork))
    && deferredReviewerEnvironmentHasNoDynamicCapabilities
    && deferredReviewerToolSurfaceIsStatic
    && executionRoute.kind === 'direct_model'
    && apiProviderConfig
    && approvalReviewTurnBinding === null
    && turnPermissionResolution?.status === 'unavailable'
    && turnPermissionResolution.reasonCode === 'hbs_permission_turn_reviewer_binding_invalid'
    && hasRawHarnessCoreToolModel
    && hostWorkspaceBindingIsIssuedForSession
    && hostWorkspaceBinding
    && hostBoundWorkspacePath
    && admittedPermissionCatalogSnapshot
    && admittedPermissionSessionSecurityInstance
  )
  const deferredTurnPermissionDescriptor = !hostTurnPermissionState && defersCoreReviewerAuthorityUntilDurableTurn
    ? projectMainChatDeferredTurnPermissionDescriptor(permissionInput)
    : undefined
  const issueWorkspaceExecutionContext = (
    permissionState: Readonly<HbsTurnPermissionState>,
  ): ToolExecutionContext => {
    if (!hostWorkspaceBinding || !hostBoundWorkspacePath) {
      throw new Error('chat_workspace_execution_context_unavailable')
    }
    return issueChatHostWorkspaceExecutionContext({
      binding: hostWorkspaceBinding,
      folderPath: hostBoundWorkspacePath,
      accessMode: permissionState.sandboxMode === 'read-only'
        ? 'read-only'
        : 'workspace-write',
      sessionId: params.sessionId,
      loadWorkspaces: () => loadConfig(['workspaces']).workspaces ?? [],
    })
  }
  if (hostTurnPermissionState && hostWorkspaceBinding && hostBoundWorkspacePath) {
    try {
      hostExecutionContext = issueWorkspaceExecutionContext(hostTurnPermissionState)
    } catch (error) {
      console.warn('[ChatHandler] Main workspace authority issuance failed', {
        reasonCode: error instanceof Error ? error.message : 'workspace_authority_issue_failed',
      })
    }
  }
  const resolveDeferredCoreReviewerAuthority: ChatHarnessCoreDeferredToolAuthorityResolver | undefined =
    defersCoreReviewerAuthorityUntilDurableTurn && admittedPendingReviewerUser
      ? async (context) => {
          const { evidenceBinding, permissionState, executionContext } = resolveDurableReviewerAuthority({
            context, sessionId: params.sessionId, permissionTurnId, dispatchSignal, runtimeAuthorityGeneration,
            executionRoute, apiProviderConfig, reviewerRuntime, delegatedWork: params.agentTaskWork,
            pendingUser: admittedPendingReviewerUser, currentUserModelContent,
            defaultSelection: orchestratorReadOnlyPlanning ? undefined : defaultEnvironmentSelection,
            resolvePermission: createTurnPermissionResolution,
            issueWorkspaceExecutionContext,
          })
          approvalReviewEvidenceBinding = evidenceBinding
          hostTurnPermissionState = permissionState
          hostExecutionContext = executionContext
          prepareApprovalReviewForTurn(evidenceBinding, permissionState)
          return Object.freeze({
            permissionState,
            executionContext,
            rollback() {
              if (hostExecutionContext !== executionContext) return
              turnAuthority.release()
              hostTurnPermissionState = undefined
            },
          })
        }
      : undefined
  const coreToolAuthorityDecision = resolveChatCoreToolSurfaceAuthorityDecision({
    requestedWorkspaceToolNames: executionRoute.kind === 'direct_model'
      ? requestedHostContextToolNames
      : [],
    requestedAllowedToolsSource: effectiveAllowedToolsSource,
    authorityFailureReasonCode: defersCoreReviewerAuthorityUntilDurableTurn
      ? undefined
      : resolveChatCoreToolAuthorityFailureReasonCode({
          hasRawHarnessCoreToolModel,
          workspaceBindingReady: Boolean(hostWorkspaceBindingIsIssuedForSession && hostBoundWorkspacePath),
          ...(admittedPermissionSelection ? { permissionSelection: admittedPermissionSelection } : {}),
          permissionCatalogReady: Boolean(admittedPermissionCatalogSnapshot),
          sessionSecurityInstanceReady: Boolean(admittedPermissionSessionSecurityInstance),
          ...(turnPermissionResolution ? { turnPermissionResolution } : {}),
          executionContextReady: Boolean(hostExecutionContext),
        }),
  })
  if (coreToolAuthorityDecision.status === 'rejected') {
    return emitChatDispatchAdmissionError(
      params,
      params.sessionId,
      coreToolAuthorityDecision.errorCode,
      coreToolAuthorityDecision.errorCode === 'chat_core_tool_model_unavailable' && chatFunctionToolIssue
        ? chatFunctionToolIssue
        : `The requested HBS tools could not be admitted (${coreToolAuthorityDecision.reasonCode}).`,
      assistantMessageId,
    )
  }
  if (coreToolAuthorityDecision.status === 'model_only') {
    mergeAdmittedChatTurnMetadata(admittedTurnProjection, emitMessageMetadataChunk(win, {
      sessionId: params.sessionId,
      meta: coreToolAuthorityDecision.metadata,
      responseRoutingMeta,
      emitResponses: params.emitResponses !== false,
    }))
  }
  if (
    (!hostTurnPermissionState || !hostExecutionContext)
    && !defersCoreReviewerAuthorityUntilDurableTurn
  ) {
    const withoutHostContextTool = (toolName: string) => (
      !isDirectApiHostContextBoundRuntimeCapabilityName(toolName)
    )
    effectiveAllowedTools = effectiveAllowedTools.filter(withoutHostContextTool)
    capabilityEntries = capabilityEntries.filter((entry) => withoutHostContextTool(entry.name))
    compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, withoutHostContextTool)
  }
  const projectsAutomaticToolsIntoHarnessCore = executionRoute.kind === 'direct_model'
    && effectiveAllowedToolsSource !== 'explicit-caller'
  if (projectsAutomaticToolsIntoHarnessCore) {
    const projected = projectChatHarnessCoreWorkspaceToolSurface({
      providerAllowedTools: effectiveAllowedTools,
      compiledSurface: compiledRuntimeToolSurface,
      toolBindingAuthorityAvailable: Boolean(hasRawHarnessCoreToolModel
        && hostBoundWorkspacePath
        && ((hostTurnPermissionState && hostExecutionContext)
          || defersCoreReviewerAuthorityUntilDurableTurn)),
    })
    effectiveAllowedTools = projected.providerAllowedTools
    capabilityEntries = projected.compiledSurface.capabilityEntries
    compiledRuntimeToolSurface = projected.compiledSurface
  }
  // Preferences narrow this newly assembled turn; already-running turns keep their bound surface.
  const extensionToolNames = extensionAgent ? new Set([
    ...(runtimeAssembly?.permittedTools ?? []),
    ...capabilityEntries.filter(entry => entry.kind === 'mcp.tool' && entry.name.startsWith('mcp_') && runtimeAssembly?.selectedMcpServerIds?.includes(entry.sourceRef.id)).map(entry => entry.name),
  ]) : undefined
  const sceneMcpNames = new Set(capabilityEntries.filter(entry => entry.kind === 'mcp.tool').map(entry => entry.name))
  const sceneToolAllowed = (name: string) => sceneMcpNames.has(name) || (policyAllows(name) && sceneAllowsBuiltin(runtimeAssembly?.builtinTools, name))
  const selectedTool = (name: string) => sceneToolAllowed(name) && (!extensionToolNames || extensionToolNames.has(name)) && runtimeAssembly?.toolPreferences?.[name] !== false
  effectiveAllowedTools = effectiveAllowedTools.filter(selectedTool)
  capabilityEntries = capabilityEntries.filter(entry => selectedTool(entry.name))
  compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, selectedTool, { capabilityEntries })
  const selectedSessionTool = (name: string) => sceneToolAllowed(name) && sessionAllows(name)
  const spawnEnabled = toolsSourceEnabled && !orchestratorReadOnlyPlanning && selectedSessionTool('spawn_agent')
  const workflowStartEnabled = toolsSourceEnabled && !orchestratorReadOnlyPlanning && selectedSessionTool('start_workflow')
  const hasCoreToolCatalog = !cliBackend && hasRawHarnessCoreToolModel && executionRoute.kind === 'direct_model'
  const goalToolsConfigured = toolsSourceEnabled && policyAllows(CREATE_CHAT_GOAL_TOOL_NAME) && isSessionToolSelected(CREATE_CHAT_GOAL_TOOL_NAME, runtimeAssembly?.toolPreferences)
  const goalToolNames = hasCoreToolCatalog && goalToolsConfigured && !params.agentTaskWork && goalController
    ? CHAT_GOAL_CONTROL_TOOL_NAMES.filter(selectedSessionTool) : []
  // An already running Goal needs its reporting tools to settle. Preserve it
  // for resumption when the user disables them between turns.
  if (goalWork && goalController && !params.agentTaskWork && !goalToolsConfigured) {
    const goal = goalController.readCurrent(params.sessionId)
    if (goal?.id === goalWork.goalId && goal.intentRevision === goalWork.intentRevision && goal.status === 'running') {
      goalController.pause(params.sessionId, 'session_changed')
    }
  }
  const additionalSessionToolNames = new Set<string>(ADDITIONAL_SESSION_TOOL_NAMES.filter(name => toolsSourceEnabled
    && !(orchestratorReadOnlyPlanning && ORCHESTRATOR_READ_ONLY_BLOCKED_SESSION_TOOLS.has(name))
    && selectedSessionTool(name)))
  const managementTools = resolveManagementTools(
    executionRoute.kind === 'direct_model' && hasRawHarnessCoreToolModel && !orchestratorReadOnlyPlanning
      && !params.agentTaskWork && compiledRuntimeToolSurface.toolsSourceEnabled,
    selectedSessionTool,
  )
  const effectiveGenerativeUiPolicy = toolSurfacePolicy.generativeUiPolicy
  const generativeUiAvailable = executionRoute.kind === 'direct_model' && hasRawHarnessCoreToolModel
    && compiledRuntimeToolSurface.toolsSourceEnabled && effectiveGenerativeUiPolicy !== 'off'
    && !params.agentTaskWork
  const publishUiAvailable = generativeUiAvailable && selectedSessionTool(PUBLISH_UI_TOOL_NAME)
  const previewTools = generativeUiAvailable && (publishUiAvailable || secretary)
    ? runtimeToolNames.filter(name => selectedSessionTool(name) && !((secretary || orchestratorReadOnlyPlanning) && name === 'control_runtime')) : []
  const skillToolNames = executionRoute.kind === 'direct_model' && hasRawHarnessCoreToolModel && compiledRuntimeToolSurface.toolsSourceEnabled
    ? SKILL_TOOL_NAMES.filter(selectedSessionTool) : []
  const skillToolsAvailable = skillToolNames.length > 0
  // Skill discovery has a session binding, not a workspace execution grant.
  // Keep all other declared names intact for the exact workspace admission guard.
  const isWorkspaceTool = (name: string) => isTurnWorkspaceTool(name, sessionControlNames)
  if (effectiveAllowedTools.some(name => !isWorkspaceTool(name)) || capabilityEntries.some(entry => !isWorkspaceTool(entry.name))) {
    effectiveAllowedTools = effectiveAllowedTools.filter(isWorkspaceTool)
    capabilityEntries = capabilityEntries.filter(entry => isWorkspaceTool(entry.name))
    compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, isWorkspaceTool)
  }
  // Preserve declared workspace claims, including invalid ones, for the exact admission guard.
  const workspaceFileReadAvailable = effectiveAllowedTools.includes('file_read')
    || capabilityEntries.some(entry => entry.name === 'file_read')
  const workspaceMediaReadAvailable = effectiveAllowedTools.includes('media_read')
    && capabilityEntries.some(entry => entry.name === 'media_read')
  const workspaceExtractKeyframesAvailable = effectiveAllowedTools.includes('extract_keyframes')
    && capabilityEntries.some(entry => entry.name === 'extract_keyframes')
  const sessionAttachmentsAvailable = !extensionAgent && executionRoute.kind === 'direct_model' && hasRawHarnessCoreToolModel
    && (pendingUserTurn?.attachments?.some((attachment) => attachment.type === 'file' || attachment.type === 'image') === true
      || hasHbsSessionFileAttachments(params.sessionId) || currentChatTurnControlService() !== undefined)
  const sessionMediaAvailable = !extensionAgent && hasRawHarnessCoreToolModel && mediaReadSelected && selectedSessionTool('media_read')
  const sessionKeyframesAvailable = !extensionAgent && hasRawHarnessCoreToolModel && extractKeyframesSelected && selectedSessionTool('extract_keyframes')
  if (sessionAttachmentsAvailable || sessionMediaAvailable || sessionKeyframesAvailable) {
    if (!workspaceMediaReadAvailable && sessionMediaAvailable) {
      effectiveAllowedTools = [...effectiveAllowedTools.filter(name => name !== 'media_read'), 'media_read']
      capabilityEntries = [...capabilityEntries, createBuiltinCapability('media_read')]
    }
    if (!workspaceExtractKeyframesAvailable && sessionKeyframesAvailable) {
      effectiveAllowedTools = [...effectiveAllowedTools.filter(name => name !== 'extract_keyframes'), 'extract_keyframes']
      capabilityEntries = [...capabilityEntries, createBuiltinCapability('extract_keyframes')]
    }
    if (sessionAttachmentsAvailable && !workspaceFileReadAvailable && policyAllows('file_read')) {
      effectiveAllowedTools = [...effectiveAllowedTools.filter((name) => name !== 'file_read'), 'file_read']
      capabilityEntries = [...capabilityEntries.filter((entry) => entry.name !== 'file_read'), createBuiltinCapability('file_read')]
    }
    compiledRuntimeToolSurface = {
      ...compiledRuntimeToolSurface, toolsSourceEnabled: true,
      allowedTools: [...effectiveAllowedTools], visibleToolNames: [...effectiveAllowedTools], executableToolNames: [...effectiveAllowedTools], capabilityEntries,
    }
  }
  if ((hostTurnPermissionState?.sandboxMode ?? deferredTurnPermissionDescriptor?.sandboxMode) === 'read-only' || admittedPermissionSelection?.status === 'ready' && admittedPermissionSelection.selection.profileId === ':read-only' || orchestratorReadOnlyPlanning) {
    const blockedTools = orchestratorReadOnlyPlanning
      ? ORCHESTRATOR_READ_ONLY_FILE_TOOLS
      : new Set(['file_move', 'file_delete'])
    const allowed = new Set(effectiveAllowedTools.filter((name) => !blockedTools.has(name)))
    effectiveAllowedTools = [...allowed]
    capabilityEntries = capabilityEntries.filter((entry) => allowed.has(entry.name))
    compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, name => allowed.has(name), {
      allowedTools: effectiveAllowedTools, capabilityEntries,
    })
  }
  getCapabilityBroker().ensureSession(params.sessionId, { allowedTools: effectiveAllowedTools })
  const providerAllowedTools = cliBackend ? [] : effectiveAllowedTools
  const mediaAdmission = {
    providerSessionPdfSupport: providerName === 'openai-responses' && !!apiProviderConfig
      && resolveCompatibleModelPolicy(apiProviderConfig, params.model ?? apiProviderConfig.model ?? '').responsesPdf === true,
    workspaceMediaReadAvailable, workspaceExtractKeyframesAvailable, providerMediaReadRoute,
    youtubeDisabled: apiProviderConfig?.provider?.toLowerCase() !== 'google' || !isOfficialGoogleGenerateContentBaseUrl(apiProviderConfig.baseUrl),
    providerMediaReadDisabled: !providerMediaReadRoute || !providerAllowedTools.includes('media_read'),
  }
  const workflows = currentStageWorkflowService()
  const taskServicesAvailable = !extensionAgent && hasCoreToolCatalog && toolsSourceEnabled && Boolean(agentTasks)
  // Host receipts use stable owner IDs. The binding, catalog and child all receive the selected wire tools.
  const taskOwnerNames = taskServicesAvailable
    ? [...AGENT_TASK_TOOL_NAMES, ...(workflows ? STAGE_WORKFLOW_TOOL_NAMES : [])].filter(selectedSessionTool) : []
  const coordinationNames = taskServicesAvailable && asyncToolSurfaceVersion === 'v2'
    ? ASYNC_ORCHESTRATION_V2_TOOL_NAMES.filter(name => selectedSessionTool(name)
      && (Boolean(workflows) || (name !== 'start_workflow' && name !== 'control_workflow')))
    : taskOwnerNames.map(resolveBuiltinToolWireAlias)
  // Session attachment reads share the model-visible read tool, but do not
  // grant workspace filesystem authority. Each child binds its own session
  // reader; inherit only the parent's admitted runtime tool selection.
  const delegatedRuntimeToolNames = [...new Set([...providerAllowedTools.filter(name =>
    (name !== 'file_read' || workspaceFileReadAvailable) && (name !== 'media_read' || workspaceMediaReadAvailable) && (name !== 'extract_keyframes' || workspaceExtractKeyframesAvailable)),
    ...(toolExecutionPlan.search.route === 'hosted' && toolExecutionPlanInput.searchPermitted ? ['web_search'] : []),
    ...(pendingMcp?.servers.length ? ['access_mcp_service'] : []),
    ...skillToolNames, ...additionalSessionToolNames, ...coordinationNames.map(resolveBuiltinToolLogicalName), ...runCodeEnabled ? ['run_code'] : []])]
  const delegatedMcpServerIds = runtimeAssembly?.mcpServerAssets.map(asset => asset.id) ?? []
  const hostDirectToolNames = cliBackend
    ? []
    : projectDirectApiProviderToolNamesForPrompt({
        allowedTools: providerAllowedTools,
        capabilityEntries,
      })
  const [hostShellCommandTransportProfile, terminalShellLanguage] = await Promise.all([
    hostExecutionContext
      && turnIntent !== 'generic_chat'
      && hostDirectToolNames.includes(NATIVE_RUNTIME_TOOL_NAMES_FOR_PROMPT.runCommand)
      ? resolveShellCommandHostTransportProfile(hostExecutionContext)
      : Promise.resolve(undefined),
    resolveTerminalModelShellLanguage(hostDirectToolNames.includes('read') || hostDirectToolNames.includes('file_read')),
  ])
  const childTask = params.agentTaskWork ? agentTasks?.documentForChild(params.sessionId) : undefined
  const childRole = childTask?.settings.subagent
  const preferences = readDiscoveryPreferences(appConfig.pluginDiscovery)
  const liveAllowed = toolsSourceEnabled && !extensionAgent && !params.agentTaskWork && !cliBackend && !orchestratorReadOnlyPlanning
    && effectiveAllowedToolsSource !== 'explicit-caller'
  const live = liveAllowed ? liveCallDisclosure(params.sessionId) : {}
  const canUseLiveLeanDisclosure = Boolean(
    live.liveCallId
    && hasCoreToolCatalog && !isolated && !orchestratorTurnConfig
    && sceneToolAllowed('access_tool_catalog')
    && sessionMetadata?.[LIVE_LEAN_DISCLOSURE_METADATA_KEY] !== false,
  )
  const isFreshLiveSession = hasNoPriorHistory
    && sessionMetadata?.hbsHarnessCoreToolPrefixV1 === undefined
    && !params.continuation
    && !params.interruptedContinuation
    && !params.goalContinuation
    && !params.runtimeTaskContinuation
    && !params.inboxContinuation
    && !params.orchestratorContinuation
  let liveLeanDisclosure = canUseLiveLeanDisclosure && isLiveLeanDisclosurePinned(sessionMetadata)
  let pendingClearPinnedLiveLean = !liveLeanDisclosure && isLiveLeanDisclosurePinned(sessionMetadata)
  if (canUseLiveLeanDisclosure && !liveLeanDisclosure && isFreshLiveSession) {
    liveLeanDisclosure = true
    sessionMetadata = { ...(sessionMetadata ?? {}), [LIVE_LEAN_DISCLOSURE_METADATA_KEY]: true }
    persistLiveLeanDisclosurePin(params.sessionId, 'pin', 'ChatDispatch')
    if (runtimeAssembly && !runtimeAssembly.liveLeanDisclosure) {
      runtimeAssembly = {
        ...runtimeAssembly,
        liveLeanDisclosure: true,
        ...(!runtimeAssembly.mountedSkillIds && {
          promptParts: {
            ...runtimeAssembly.promptParts,
            skills: deferSkillCatalog(runtimeAssembly.promptParts.skills),
          },
        }),
      }
      effectiveRuntimePrompt = resolveEffectiveAgentRuntimePrompt(runtimeAssembly)
    }
  }
  const effectiveDirectSkillsList = shouldDeclareSkillsListDirectly(runtimeAssembly)
  const effectiveToolPrefixDisclosure = liveLeanDisclosure
    ? { ...toolPrefixDisclosure, liveLeanDisclosure: true as const, directSkillsList: effectiveDirectSkillsList }
    : toolPrefixDisclosure
  // Keep the declaration stable on automatic Goal continuation. The invitation
  // handler still requires a fresh, foreground user turn before sending.
  const continuedGoal = Boolean(params.goalContinuation?.fromTurnId && !params.goalContinuation.allowInterrupted
    && win && params.emitResponses !== false && goalWork && !params.samplingRetry)
  const allowCallInvite = Boolean(liveAllowed && !live.liveCallId && !isolated && !params.scheduledDelivery
    && (canPersistCurrentUserModelContent || continuedGoal) && selectedTool('request_voice_call')
    && sessionModelScope(appConfig, sessionMetadata ?? {}).preference('live').mode !== 'off')
  const baseDisclosure = {
    ...live,
    ...(liveLeanDisclosure ? { liveLeanDisclosure: true } : {}),
    allowCallInvite,
    ...(allowCallInvite && { promotedTools: new Set(['request_voice_call']) }),
    liveCallId: policyAllows('end_voice_call') && (secretary || sceneToolAllowed('end_voice_call')) ? live.liveCallId : undefined,
    capabilityPolicy: runtimeAssembly?.capabilityPolicy,
    discoveryRules: preferences.rules,
    secretarySettingsCatalog: secretaryCatalogEnabled(runtimeAssembly, toolsSourceEnabled && hasCoreToolCatalog),
    directSkillsList: effectiveToolPrefixDisclosure.directSkillsList,
  }
  const surfaceNames = [...new Set([
    ...(allowCallInvite ? ['request_voice_call'] : []),
    ...(secretary && toolsSourceEnabled ? runtimeAssembly?.permittedTools.filter(name => selectedSessionTool(name) && (name.startsWith('secretary_') || name === 'send_sticker' || name === 'send_voice_message')) ?? [] : []),
    ...(baseDisclosure.liveCallId ? ['end_voice_call'] : []), ...hostDirectToolNames, ...coordinationNames, ...skillToolNames, ...goalToolNames,
    ...(orchestratorTurnConfig ? [orchestratorTurnConfig.activeToolName] : []),
    ...(secretary ? [...additionalSessionToolNames].filter(name => name === 'schedule') : createHbsScheduleTools().filter(tool => additionalSessionToolNames.has(tool.name)).map(tool => tool.name)),
    ...capabilityEntries.filter(entry => entry.kind === 'mcp.tool' && compiledRuntimeToolSurface.executableToolNames.includes(entry.name)).map(entry => entry.name),
    ...(publishUiAvailable ? [PUBLISH_UI_TOOL_NAME] : []), ...previewTools,
    ...managementTools.names,
  ].map(resolveBuiltinToolWireAlias))]
  const deferredHosted = hasCoreToolCatalog && toolsSourceEnabled && !isolated && !secretary && !extensionAgent
    && !params.agentTaskWork && !orchestratorTurnConfig && sceneToolAllowed('access_tool_catalog')
    ? createDeferredHostedTools(toolExecutionPlan.hostedSelections, baseDisclosure) : undefined
  const deferred = secretary
    ? secretaryDeferredTools(surfaceNames, baseDisclosure.secretarySettingsCatalog, baseDisclosure)
    : hasCoreToolCatalog && !isolated && sceneToolAllowed('access_tool_catalog') ? surfaceNames.filter(name => isProgrammaticToolCandidate({ name }, baseDisclosure)) : []
  const humanText = pendingUserTurn?.displayContent ?? params.rawUserContent
  const discovery: TurnDiscovery = humanText && deferred.length && !params.agentTaskWork && !orchestratorReadOnlyPlanning
    && !extensionAgent && !sessionMetadata?.secretaryBackground && runtimeAssembly?.envelopeMode !== 'bare'
    && sceneToolAllowed('access_tool_catalog') && !runtimeAssembly?.modelTuning?.disabledPromptBlockIds.includes('tool-action-surface')
    ? discoverTurnTools({
      text: humanText, preferences, deferred, isolated,
      ...(liveLeanDisclosure ? { allowDynamicPromotion: false } : {}),
      modelPreference: id => turnModelPreference(id, appConfig, sessionMetadata),
      surface: secretary ? 'secretary' : discoverySurface(runtimeAssembly?.scene && (readSessionExtensionAssistantApp(sessionMetadata) ?? runtimeAssembly.scene)),
      direct: [...surfaceNames.filter(name => !deferred.includes(name)), ...(hostedTools.length && !deferredHosted ? ['web_search'] : [])],
      attachmentTypes: pendingUserTurn?.attachments?.map(item => item.mimeType ?? ''),
      previous: getCapabilityBroker().previousDiscoveryKey(params.sessionId),
      inventory: runtimeAssembly?.marketplaceInventory,
      publicHints: listDiscoverableCapabilities, market: getActiveMarketplaceCatalogEntries, platform: process.platform,
    }) : { context: [] }
  // An explicit lookup rule takes precedence over a dynamic suggestion.
  const disclosure = { ...baseDisclosure, promotedTool: discovery.promotedTool, deferredHosted }
  const programmaticToolNames = discovery.promotedTool
    ? deferred.filter(name => isProgrammaticToolCandidate({ name }, disclosure)) : deferred
  const directNames = hostDirectToolNames.filter(name => !programmaticToolNames.includes(name))
  const { hostDirectToolPromptProjection, toolActionSurfaceSummary } = buildChatDispatchToolActionSurface({
    compiledSurface: compiledRuntimeToolSurface,
    capabilityEntries,
    nativeToolNames: surfaceNames,
    programmaticToolNames,
    mountedMcpServices: hasCoreToolCatalog && (hostExecutionContext || defersCoreReviewerAuthorityUntilDurableTurn)
      ? pendingMcp?.servers : undefined,
    secretary,
    liveLean: liveLeanDisclosure,
    coordinator: runtimeAssembly?.agentKind === 'coordinator',
    terminalShellLanguage,
    browserStatus: effectiveRuntimePrompt.browserStatus,
    includeDirectGuidance: !cliBackend,
    messages,
    providerAllowedTools,
    directNames,
    turnIntent,
    hostShellCommandTransportProfile,
    appConfig,
    sessionMetadata,
    activeChatProvider: apiProviderConfig?.provider ?? (
      typeof sessionMetadata?.apiProvider === 'string' ? sessionMetadata.apiProvider : undefined
    ),
    imageGenerationAvailable,
    isDelegatedTask: Boolean(params.agentTaskWork),
    ...(params.sessionId && !params.agentTaskWork
      ? {
          genUi: {
            generativeUiPolicy: effectiveGenerativeUiPolicy,
            hasProjectWorkspace: Boolean(projectWorkspacePath),
            publishUiAvailable,
          },
        }
      : {}),
  })
  const toolSurfaceRoutingTrace = initialToolSurfaceLifecycleDecision
    ? projectRuntimeLifecycleBeforeToolCallTrace(
        finalToolSurfaceLifecycleDecision,
        {
          source: 'chat-runtime-final-surface',
          compiledSurface: compiledRuntimeToolSurface,
        },
      )
    : undefined
  // Canonical runtime state is rebuilt from current Main-owned authority on
  // every dispatch. It lives in the turn tail so stable system/tool prefixes
  // remain cacheable and no stale permissions are frozen into a summary.
  const hasExplicitMcpCapability = compiledRuntimeToolSurface.capabilityEntries
    .some((entry) => entry.kind === 'mcp.tool')
  // Core receives Main-issued ToolPort registrations, never raw process or
  // remote connection definitions. Their exact discovery bindings remain Host-owned.
  const mcpServerAssets = cliBackend || executionRoute.kind === 'direct_model' || !toolsSourceEnabled
    || !hasExplicitMcpCapability
    ? undefined
    : resolveMcpServerAssets(params, runtimeAssembly)
  const priorCoreHydrationTexts = !mainProviderHistory.fullHistoryLoaded
    && transcriptLifecycle.observedOwner === 'core_v1'
    && executionRoute.kind === 'direct_model'
    ? readPriorCoreHydrationTexts(getDb(), params.sessionId, params.userMessageId)
    : undefined
  const hydratedRuntimeContext = runtimeAssembly?.envelopeMode === 'bare' ? { currentUserModelContent } : hydrateChatDispatchRuntimeContext({
    sessionId: params.sessionId,
    sessionMetadata,
    previousCheckpoint: null,
    providerMessageOverlayParts,
    currentUserProviderContent,
    messages,
    accountingMessages,
    ...(priorCoreHydrationTexts !== undefined ? { priorRetainedHydrationTexts: priorCoreHydrationTexts } : {}),
    hydration: {
      allowedTools: effectiveAllowedTools,
      capabilityEntries,
      compiledToolSurface: compiledRuntimeToolSurface,
      mcpServerAssets,
    },
  })
  const promptPrepStartedAt = performance.now()
  const activityManaged = secretary && !sessionMetadata?.secretaryBackground
  const assembledPromptContext = await assembleChatDispatchWorkspacePromptContext({
    activityManaged,
    win,
    params,
    secretary,
    executionRoute,
    promptRoute,
    runtimeAssembly,
    modelTuning: modelTuningForTools(runtimeAssembly, cliBackend ? [] : surfaceNames) ?? modelTuning,
    effectiveRuntimePrompt,
    explicitSkillPrompt,
    toolActionSurfaceSummary,
    capabilityEntries,
    mainContextWindowCapability,
    hostBoundWorkspacePath,
    projectWorkspacePath,
    hostWorkspaceBinding,
    hostExecutionContext,
    hostTurnPermissionState,
    deferredTurnPermissionDescriptor,
    defersCoreReviewerAuthorityUntilDurableTurn,
    agentTasks,
    childRole,
    providerMessageOverlayParts,
    currentUserModelContent: hydratedRuntimeContext.currentUserModelContent,
    messages,
    accountingMessages,
    admittedTurnProjection,
    responseRoutingMeta,
    dispatchSignal,
  })
  if (assembledPromptContext.status === 'cancelled') return assembledPromptContext.result
  const {
    forkParentTask,
    forkInMemoryParentPrefix,
    sameDirectoryFork,
    projectMemorySnapshot,
    workspaceSegment,
    projectMemoryContext,
    workspaceAgentsContext,
    currentPermissionPrompt,
    systemPromptParts,
    chatDispatchSystemPromptEnvelope,
    providerPromptPayload,
    systemPrompt,
  } = assembledPromptContext
  currentUserModelContent = assembledPromptContext.currentUserModelContent
  const originalClarificationHandler = win
    ? createClarificationDispatcher(win, { sessionId: params.sessionId ?? '' })
    : undefined
  const clarificationRequestHandler: typeof originalClarificationHandler = originalClarificationHandler
    ? async (...args) => {
        const interactionWork = goalWork
        const waiting = interactionWork ? goalController?.beginInteraction(interactionWork, 'question') : false
        agentInteraction('question', 1)
        try {
          const result = await originalClarificationHandler(...args)
          if (waiting && interactionWork) goalController?.finishInteraction(interactionWork, 'question', result.status === 'submitted')
          return result
        } catch (error) {
          if (waiting && interactionWork) goalController?.finishInteraction(interactionWork, 'question', false)
          throw error
        } finally {
          agentInteraction('question', -1)
        }
      }
    : undefined
  const preparedHarnessCoreAdmission = prepareChatDispatchHarnessCoreAdmission({
    sessionAttachmentsAvailable,
    workspaceFileReadAvailable, ...mediaAdmission,
    params,
    assistantMessageId,
    executionRoute,
    observedTranscriptOwner: admittedSessionTranscriptOwner,
    providerHistoryOwnership,
    providerName,
    hasRawHarnessModel,
    hasRawHarnessCoreToolModel,
    providerVisionCapability,
    providerImageMediaTypes,
    providerImageTokenUpperBound,
    messages,
    providerAllowedTools,
    capabilityEntries,
    mcpServerAssets,
    pendingMcp,
    hasPersistedContextReplacement: Boolean(mainProviderHistory.replacement),
    structuredToolsRequestIntent, hostDirectToolPromptProjection, runtimeTaskNotificationPrompt,
    contextWindowCapability: mainContextWindowCapability, runtimeAuthorityGeneration,
    permissionState: hostTurnPermissionState, executionContext: hostExecutionContext,
    workspacePath: hostBoundWorkspacePath, compiledSurface: compiledRuntimeToolSurface,
    dispatchSignal,
    clarificationRequestHandler,
    requestCommandApproval: goalCommandApproval,
    ...(resolveDeferredCoreReviewerAuthority
      ? { resolveDeferredAuthority: resolveDeferredCoreReviewerAuthority }
      : {}),
    hasUnsupportedAttachments: pendingUserTurn?.hasUnsupportedAttachments === true,
    hasRuntimeTurnRecoveryPrompt: false,
  })
  const harnessCoreAdmission = selectPreparedChatDispatchHarnessCoreAdmission({
    prepared: preparedHarnessCoreAdmission,
    transcriptWriterSelection,
  })
  if (harnessCoreAdmission.status === 'core_route_unsupported') {
    const requestedTools = structuredToolsRequestIntent.required || providerAllowedTools.length > 0
      || capabilityEntries.length > 0 || Boolean(mcpServerAssets?.length)
    return rejectUnsupportedCoreRoute(requestedTools ? chatFunctionToolIssue : undefined)
  }
  const {
    contextOwner,
    turnId: harnessCoreTurnId,
    toolBinding: harnessCoreToolBinding,
    hasIssuedToolBinding: hasIssuedHarnessCoreToolBinding,
  } = harnessCoreAdmission
  if (contextOwner !== 'harness_core') return rejectUnsupportedCoreRoute()
  const {
    orchestratorMonitor,
    withGoalTools,
    combinedToolBinding,
    programmaticToolsAvailable,
    agentResultContext,
    steerableTools,
    sessionToolNames,
    agentIdentityContext,
    ancestors,
    goalContext,
    hostedSearchAuthorization,
  } = composeAdmittedChatSessionTools({
    win,
    params,
    sessionMetadata,
    secretary,
    extensionAgent,
    toolsSourceEnabled,
    runCodeEnabled,
    restrictBuiltins,
    sceneToolAllowed,
    spawnEnabled,
    workflowStartEnabled,
    taskServicesAvailable,
    hasRawHarnessCoreToolModel,
    executionRoute,
    apiProviderConfig,
    canonicalProviderBaseUrl,
    canonicalTurnRoute,
    runtimeAuthorityGeneration,
    harnessCoreTurnId,
    harnessCoreToolBinding,
    orchestratorTurnConfig,
    runtimeAssembly,
    capabilityEntries,
    compiledRuntimeToolSurface,
    pendingMcp,
    asyncToolSurfaceVersion,
    disclosure,
    goalController,
    agentTasks,
    workflows,
    goalToolNames,
    skillToolNames,
    skillToolsAvailable,
    selectedSkill,
    publishUiAvailable,
    providerMediaReadRoute,
    previewTools,
    managementTools,
    additionalSessionToolNames,
    taskOwnerNames,
    coordinationNames,
    delegatedRuntimeToolNames,
    delegatedMcpServerIds,
    selectedSessionTool,
    hostBoundWorkspacePath,
    projectWorkspacePath,
    workspaceAssetAuthorityIssuer,
    sameDirectoryFork,
    forkInMemoryParentPrefix,
    forkParentTask,
    childRole,
    currentPermissionPrompt,
    hostedSearchAdmission,
    toolExecutionPlan,
    effectiveAllowedToolsSource,
    admittedTurnProjection,
    responseRoutingMeta,
    dispatchSignal,
    onGoalWorkBound,
    agentInteraction,
    getGoalWork: () => goalWork,
    setGoalWork: (work) => {
      goalWork = work
      params.goalWork = work
    },
    getDirectGoalSource: () => directGoalSource,
    getAgentTaskSourceUserId: () => agentTaskSourceUserId,
    getHostTurnPermissionState: () => hostTurnPermissionState,
    getHostExecutionContext: () => hostExecutionContext,
  })
  const providerTurnSettlementProjection =
    createHarnessCoreProviderTurnSettlementProjectionController({ sessionId: params.sessionId })
  // Prepare only Host-owned limits and observability. Harness Core is
  // the sole owner of history replacement, compaction, and context checkpoints.
  const response = { text: '', toolCallObserved: false }
  let terminalResponseEmitted = false
  const terminalFailure = <T extends object>(result: T) => {
    turnAuthority.sealed = false
    return markChatDispatchTerminalProjection(result, terminalResponseEmitted)
  }
  const contextPreparation = prepareHarnessCoreChatDispatchContext({
    params,
    toolDefinitions: !combinedToolBinding ? [] : executionRoute.kind === 'direct_model'
      && effectiveAllowedToolsSource !== 'explicit-caller' && !params.agentTaskWork
      ? projectHbsHarnessCoreRequestToolDefinitions({
          providerMediaReadRoute,
          sessionId: params.sessionId, activeTools: providerAllowedTools, assembly: runtimeAssembly ? { ...runtimeAssembly, capabilityEntries } : null,
          provider: executionRoute.providerId, model: executionRoute.modelId ?? params.model,
          endpoint: canonicalProviderBaseUrl ?? apiProviderConfig?.baseUrl, protocolAdapterId: apiProviderConfig?.protocolAdapterId,
          workspaceAvailable: workspaceFileReadAvailable, sessionReadAvailable: sessionAttachmentsAvailable,
          userMessagesEnabled: Boolean(win && params.emitResponses !== false),
          mcpServices: pendingMcp?.servers ?? [],
          promotedTool: discovery.promotedTool,
          promotedTools: baseDisclosure.promotedTools,
          deferredHostedNames: deferredHosted?.names,
          liveCallId: baseDisclosure.liveCallId,
          ...(liveLeanDisclosure ? { liveLeanDisclosure: true } : {}),
          allowCallInvite,
          asyncToolSurfaceVersion,
          ...(orchestratorTurnConfig ? { orchestratorPhase: orchestratorTurnConfig.phase } : {}),
        })
      : undefined,
    programmaticToolsAvailable,
    discoveryContext: discovery.context,
    programmaticToolNames: combinedToolBinding ? programmaticToolNames : [],
    mcpServices: combinedToolBinding ? pendingMcp?.servers : undefined,
    catalogEnabled: Boolean(combinedToolBinding && toolsSourceEnabled && sceneToolAllowed('access_tool_catalog') && (!isolated || programmaticToolNames.length)),
    messages,
    accountingMessages,
    systemPrompt,
    providerAllowedTools,
    capabilityEntries,
    compiledRuntimeToolSurface,
    mainContextWindowCapability,
    configuredMaxOutputTokens: apiProviderConfig?.maxTokens,
    apiProviderConfig,
    emitTelemetry: (telemetry) => mergeAdmittedChatTurnMetadata(admittedTurnProjection, emitMessageMetadataChunk(win, {
      sessionId: params.sessionId,
      meta: { contextCompactionTelemetry: telemetry },
      responseRoutingMeta,
      emitResponses: params.emitResponses !== false,
    })),
  })
  const {
    systemPromptTokenEstimate,
    liveToolsSchemaTokenEstimate,
    resolveDispatchContextBudget,
    contextCompactionTelemetry,
  } = contextPreparation
  promptPrepMs = Math.max(0, Math.round(performance.now() - promptPrepStartedAt))
  let { dispatchContextBudget, runtimeContextBudget } = contextPreparation
  const providerAnchoredInitialInputTokenEstimate = mainProviderHistory.fullHistoryLoaded
    ? resolveChatDispatchInitialInputTokenEstimate(dispatchContextBudget.contextEstimate) : undefined
  let runtimeMessages = [...messages]
  if (!orchestratorTurnConfig) {
    rememberSessionExecutionRoute({
      ...params,
      preservePreferredThinkingTier: isVoiceDelegatedTurn
        || Boolean(params.userMessageId?.startsWith('voice-user-')),
    })
  }
  let responseProjectionCoalescer: ChatResponseProjectionCoalescer | undefined
  const cancelRuntimeTurn = () => {
    responseProjectionCoalescer?.dispose(true)
    return terminalFailure(cancelledChatDispatchResult(response.text))
  }
  const providerAttemptAttribution = createChatProviderAttemptAttributionController({
    params, sourceMessageCount: messages.length, providerHistoryOwnership,
    contextWindowCapability: mainContextWindowCapability,
    providerOptions: {
      model: params.model, apiProvider: params.apiProvider, backendType: params.backendType,
      turnIntent, reasoningConfig: params.reasoningConfig,
      runtimeContextPolicy: runtimeAssembly?.runtimeContextPolicy,
    },
    initialAttempt: {
      runtimeMessages, retainedMessageCount: runtimeMessages.length,
      compacted: false,
      providerVisibleContextEstimate: dispatchContextBudget.contextEstimate,
      runtimeContextBudget,
    },
    emit: (meta) => mergeAdmittedChatTurnMetadata(admittedTurnProjection, emitMessageMetadataChunk(win, {
      sessionId: params.sessionId, meta, responseRoutingMeta,
      emitResponses: params.emitResponses !== false,
    })),
  })

  // Dispatch the provider stream and forward protocol chunks.
  let runtimeTaskNotificationContextLease:
    ReturnType<typeof acquireChatDispatchRuntimeTaskNotificationContext>
  try {
    runtimeTaskNotificationContextLease =
      contextOwner === 'harness_core'
        ? acquireChatDispatchRuntimeTaskNotificationContext(
            preparedRuntimeTaskNotification.coreReservationInput,
          )
        : undefined
    const providerProjections = createChatProviderProjectionControllers({
      win, sessionId: params.sessionId, responseRoutingMeta,
      emitResponses: params.emitResponses !== false,
      backendType: params.backendType,
      directProvider: apiProviderConfig?.provider,
      ...(contextOwner === 'harness_core' ? { toolReferenceOwner: 'harness_core' as const } : {}),
      onMetadata: (meta) => mergeAdmittedChatTurnMetadata(admittedTurnProjection, meta),
    })
    responseProjectionCoalescer = providerProjections.responseProjectionCoalescer
    const regex = new SessionRegexRuntime(params.sessionId, {
      workspacePath: hostBoundWorkspacePath, modelId: params.model, backendType: executionRoute.backendType,
      apiProvider: apiProviderConfig?.provider, sceneIds: regexSceneIds(runtimeAssembly?.scene, secretary),
      isRemoteProvider: isRemoteModelEndpoint({ provider: apiProviderConfig?.provider, baseUrl: canonicalProviderBaseUrl ?? undefined }),
    }, resolveHostEffectiveRegexPacks())
    const personalMemory = !isolated && !params.agentTaskWork && !params.scheduledDelivery && !runtimeAssembly?.scene
      && !sessionMetadata?.sessionProfile && !sessionMetadata?.parentSessionId && !sameDirectoryFork
      ? conversationMemory(getDb()) : undefined
    const reports = agentTasks && harnessCoreTurnId && executionRoute.kind === 'direct_model'
      && runtimeAssembly?.envelopeMode !== 'bare' && coordinationNames.includes('send_agent_message')
      ? createAgentReportContext(agentTasks, params.sessionId, harnessCoreTurnId, asyncToolSurfaceVersion === 'v2') : undefined
    const durableHarnessCoreTurn = createAdmittedChatHarnessCoreDurableTurn({
      regex, personalMemory, ...(reports && { collectReports: reports.collect }),
      ...(pluginTurn && { prepareActivity:pluginTurn.prepareActivity }),
      ...(secretary && { prepareActivity: prepareSecretaryActivity({
        sessionId: params.sessionId, background: !activityManaged, provider: apiProviderConfig?.provider ?? params.apiProvider ?? '',
        model: apiProviderConfig?.model ?? params.model ?? '', protocol: apiProviderConfig ? resolveDirectModelProtocol(apiProviderConfig) : providerName,
        channel: apiProviderConfig ?? undefined, permitted: runtimeAssembly?.permittedTools ?? [],
        selected: effectiveAllowedTools, trace: toolSurfaceRoutingTrace, exclusions: runtimeAssembly?.secretaryToolExclusions,
        retainedHydration: 'retainedHydration' in hydratedRuntimeContext ? hydratedRuntimeContext.retainedHydration : undefined, mcp: runtimeAssembly?.selectedMcpServerIds,
        state: runtimeAssembly?.promptParts.selfState, segments: chatDispatchSystemPromptEnvelope.effectivePromptSegments,
      }) }),
      astraMetadata: params.astra && astraModel && astraEndpoint
        ? astraTurnMetadata(params.astra, astraModel, astraEndpoint) : undefined,
      bareEnvelope: runtimeAssembly?.envelopeMode === 'bare',
      workspaceContextReceipt: workspaceSegment && params.userMessageId
        ? workspaceSegment.receipt(params.userMessageId, currentUserModelContent) : undefined,
      contextOwner, orchestratorPhase: orchestratorTurnConfig?.phase,
      ...(orchestratorMonitor && orchestratorTurnConfig ? {
        orchestratorTurnLifecycle: {
          ...createOrchestratorContextLifecycle(orchestratorTurnConfig),
          finalizeModelRequest: (boundary) => orchestratorMonitor.beforeModelRequest(boundary),
        },
      } : {}),
      params,
      assistantMessageId,
      turnId: harnessCoreTurnId,
      runtimeAuthorityGeneration,
      signal: dispatchSignal,
      hasIssuedToolBinding: hasIssuedHarnessCoreToolBinding || Boolean(combinedToolBinding),
      toolBinding: steerableTools?.binding ?? harnessCoreToolBinding,
      hostedTools,
      canonicalRoute: canonicalTurnRoute,
      initialAssistantMessageMetadata: readAdmittedChatTurnMetadata(admittedTurnProjection),
      readAssistantMessageMetadata: () => readAdmittedChatTurnMetadata(admittedTurnProjection),
      transcriptLifecycle,
      onBeforeTurnTerminal: () => {
        responseProjectionCoalescer?.flush()
      },
      onInputAccepted: async (event) => {
        const turnSteeringIds = event.session.turns.find(turn => turn.id === event.turnId)?.steeringMessageIds
        const isSteeringInput = turnSteeringIds?.includes(event.inputMessage.id) === true
        const isDelegatedSteering = isSteeringInput && isAuthorizedDelegatedAgentMessageMetadata(
          event.inputMessage.metadata,
          params.agentTaskWork,
          params.sessionId,
          event.inputMessage.id,
        )
        responseProjectionCoalescer?.resetHop()
        response.text = ''
        resetAdmittedChatTurnSegment(admittedTurnProjection)
        if (!isDelegatedSteering) {
          responseRoutingMeta.userMessageId = event.inputMessage.id
          agentTaskSourceUserId = event.inputMessage.id
        }
        if (!params.agentTaskWork && isSteeringInput) directGoalSource = event.inputMessage.id
        if (isDelegatedSteering) {
          if (approvalReviewEvidenceBinding) {
            const coordinationText = event.inputMessage.content
              .flatMap(part => part.type === 'text' ? [part.text] : [])
              .join('\n')
            if (coordinationText) {
              appendHbsApprovalReviewMainAssistantEvidence(approvalReviewEvidenceBinding, coordinationText)
            }
          }
        } else if (approvalReviewEvidenceBinding && hostTurnPermissionState && steerableTools
            && executionRoute.kind === 'direct_model' && apiProviderConfig
            && turnSteeringIds?.at(-1) === event.inputMessage.id) {
          const presentation = readHbsHarnessCorePresentation(event.inputMessage.metadata)
          if (presentation?.displayContent === undefined) throw new Error('chat_steering_user_presentation_missing')
          const binding = captureHbsApprovalReviewTurnBinding({
            sessionId: params.sessionId, turnId: permissionTurnId,
            source: { kind: 'persisted_user_message', messageId: event.inputMessage.id, expectedContent: presentation.displayContent },
            executionRoute: reviewerRuntime?.executionRoute ?? executionRoute, providerConfig: reviewerRuntime?.providerConfig ?? apiProviderConfig,
            delegatedWork: params.agentTaskWork,
          })
          const evidence = binding ? resolveHbsApprovalReviewTurnBinding(binding, { sessionId: params.sessionId, turnId: permissionTurnId }) : null
          if (!binding || !evidence) throw new Error('chat_steering_review_binding_failed')
          let nextContext: ToolExecutionContext | undefined
          let permission: ReturnType<typeof createTurnPermissionResolution>
          try {
            permission = createTurnPermissionResolution(binding)
            if (permission?.status !== 'ready') throw new Error('chat_steering_review_binding_failed')
            nextContext = hostBoundWorkspacePath ? issueWorkspaceExecutionContext(permission.state) : undefined
            const next = createChatHarnessCoreToolAdmission({
              sessionAttachmentsAvailable, workspaceFileReadAvailable, ...mediaAdmission, params: { ...params, userMessageId: event.inputMessage.id }, assistantMessageId,
              executionRoute, providerName, hasRawHarnessCoreToolModel, runtimeAuthorityGeneration,
              permissionState: permission.state, executionContext: nextContext,
              workspacePath: hostBoundWorkspacePath, providerAllowedTools, providerImageMediaTypes,
              compiledSurface: compiledRuntimeToolSurface, mcpServerAssets, pendingMcp, dispatchSignal,
              clarificationRequestHandler, requestCommandApproval: goalCommandApproval,
            })
            if (!next.toolBinding) throw new Error('chat_steering_tool_binding_failed')
            await steerableTools.replace(withGoalTools(next.toolBinding)!, event.session)
          } catch (error) {
            releaseMainWorkspaceToolExecutionContext(nextContext)
            revokeHbsApprovalReviewMainEvidence(evidence)
            throw error
          }
          releaseMainWorkspaceToolExecutionContext(hostExecutionContext)
          revokeHbsApprovalReviewMainEvidence(approvalReviewEvidenceBinding)
          hostExecutionContext = nextContext
          hostTurnPermissionState = permission.state
          approvalReviewEvidenceBinding = evidence
          prepareApprovalReviewForTurn(approvalReviewEvidenceBinding, hostTurnPermissionState)
        }
      },
    })
    const usageContext = chatUsageContext({
      sessionId: params.sessionId, turnId: harnessCoreTurnId, requestId: params.requestId, userMessageId: params.userMessageId,
      metadata: sessionMetadata, workspacePath: projectWorkspacePath, plugin: pluginTurn?.scope,
      task: childTask, scene: runtimeAssembly?.scene,
      scheduledDelivery: params.scheduledDelivery,
      automatic: Boolean(params.goalContinuation || params.runtimeTaskContinuation || params.inboxContinuation),
      goalId: goalWork?.goalId, fromTurnId: orchestratorContinuationSourceTurnId,
    })
    const reportLiveRequest = livePerception.bindModelProgress(params.sessionId)
    preRunTurnAt = performance.now()
    let turnPrepRecorded = false
    const providerStreamFactory = createHarnessCoreAwareProviderStreamFactory({
      providerManager, usageContext,
      readTurnPrepTiming: () => {
        if (turnPrepRecorded) return undefined
        turnPrepRecorded = true
        const now = performance.now()
        return {
          ...(isVoiceDelegatedTurn && {
            voiceDelegated: true,
            ...(params.userMessageId && { steerInput: diagnosticKey(params.sessionId, params.userMessageId) }),
          }),
          ...(params.thinkingTier ? { thinkingTier: params.thinkingTier } : {}),
          ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
          dispatchPrepMs: Math.max(0, Math.round(now - dispatchStartedAt)),
          ...(assemblyMs !== undefined ? { assemblyMs } : {}),
          ...(mcpDiscoveryMs !== undefined ? { mcpDiscoveryMs } : {}),
          ...(promptPrepMs !== undefined ? { promptPrepMs } : {}),
          ...(preRunTurnAt !== undefined ? { durableTurnMs: Math.max(0, Math.round(now - preRunTurnAt)) } : {}),
        }
      },
      // HTTP headers or a WebSocket acknowledgement can arrive well before the
      // first model delta. Keep these transient states out of the Core transcript.
      onRequestProgress: progress => {
        reportLiveRequest?.(progress)
        const currentRecovery = readAdmittedChatTurnMetadata(admittedTurnProjection)?.providerRecovery
        const providerRecovery = projectRequestRecovery(progress, currentRecovery)
        if (providerRecovery || currentRecovery) {
          mergeAdmittedChatTurnMetadata(admittedTurnProjection, { providerRecovery })
        }
        if (win && params.emitResponses !== false) chatDispatchSupport.emitProtocolMessage(win, {
          type: 'attempt_progress', sessionId: params.sessionId, ...responseRoutingMeta, progress,
        })
      },
      isHostedToolPending: combinedToolBinding ? deferredHosted?.isPending : undefined,
      authorizeAnswerRequest: (request) => {
        if (params.agentTaskWork) resolveAgentTaskWork(params.agentTaskWork, params.sessionId)
        if (goalWork) goalController?.assertRequest(goalWork)
        if (hostedSearchAuthorization) hostedSearchAuthorization.assertRequest(request)
        else if (request.hostedTools?.length) throw new Error('provider_hosted_search_not_authorized')
      },
      authorizeSummaryRequest: () => {
        if (goalWork) goalController?.assertRequest(goalWork)
        if (params.agentTaskWork) resolveAgentTaskWork(params.agentTaskWork, params.sessionId)
      },
      observeModelRequest: (observation) => {
        if (pluginTurn && observation.usage) pluginTurn.usage.set(observation.requestId, observation.usage)
        if (goalWork) goalController?.observe(goalWork, observation)
        if (params.agentTaskWork) agentTasks?.observe(params.agentTaskWork, observation)
      },
      createParams: () => bindChatParamsToExecutionRoute({
      messages: runtimeMessages,
      // Keep the persisted-turn verifier on the renderer-visible canonical
      // content, never on Provider overlays appended to runtimeMessages.
      rawUserContent: params.rawUserContent ?? params.content,
      ...providerPromptPayload,
      model: params.model,
      sessionId: params.sessionId,
      ...(hostDirectToolPromptProjection
        ? { hostDirectToolLoopGuidanceMirrored: true }
        : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(hostExecutionContext ? { hostExecutionContext } : {}),
      ...(hostTurnPermissionState ? { hostTurnPermissionState } : {}),
      hostContextWindowCapability: mainContextWindowCapability,
      ...(params.contextInputPolicy?.inputBudgetTokens == null ? {} : { hostInputTokenBudget: params.contextInputPolicy.inputBudgetTokens }),
      // Goal continuation retains Core messages after the original user input.
      // Main's pre-input history is not that full working transcript; let Core
      // estimate its checkpoint-aware context (including on a Goal retry).
      ...(personalMemory || params.interruptedContinuation !== undefined || params.goalContinuation !== undefined || params.inboxContinuation !== undefined || params.orchestratorContinuation !== undefined || projectMemorySnapshot !== undefined || providerAnchoredInitialInputTokenEstimate === undefined
        ? {}
        : {
            hostInitialInputTokenEstimate: providerAnchoredInitialInputTokenEstimate,
          }),
      hostProviderVisionCapability: providerVisionCapability,
      ...(providerImageMediaTypes
        ? { hostProviderImageMediaTypes: providerImageMediaTypes }
        : {}),
      ...(dispatchContextBudget.maxOutputTokens === undefined
        ? {}
        : { hostMaxOutputTokens: dispatchContextBudget.maxOutputTokens }),
      hostToolResultFixedContextReserveTokens: systemPromptTokenEstimate
        + liveToolsSchemaTokenEstimate,
      hostShellCommandTransportProfile,
      allowedTools: [...providerAllowedTools, ...sessionToolNames],
      toolSurfaceRoutingTrace,
      mcpServerAssets,
      capabilityEntries: [...capabilityEntries, ...sessionToolNames.map(name => createBuiltinCapability(name))],
      requiresStructuredTools: structuredToolsRequestIntent.required,
      structuredToolsRequestClass: structuredToolsRequestIntent.requestClass,
      runtimeContextPolicy: runtimeAssembly?.runtimeContextPolicy,
      reasoningConfig: params.reasoningConfig,
      ...(speedTier === undefined ? {} : { speedTier }),
      ...(params.astra ? { astra: params.astra } : {}),
      ...(disabledMediaRoutes.length ? { disabledMediaRoutes } : {}),
      turnIntent,
      onProviderRequestManifest: (manifest, readWebSocket) => {
        // This callback is outside the ChatChunk stream. Keep its attempt-local
        // accounting/signature private until the overflow wrapper accepts a
        // chunk; a retry can then replace the rejected attempt atomically.
        providerAttemptAttribution.replaceManifest(manifest, readWebSocket)
      },
      clarificationRequestHandler,
      externalAgentConfig: params.externalAgentConfig,
      ...(executionRoute.kind === 'external_agent' && externalAgentWorkspacePath
        ? {
            hostWorkspacePath: externalAgentWorkspacePath,
            hostWorkspaceBinding: externalAgentWorkspaceBinding,
          }
        : {}),
      signal: dispatchSignal,
      }, executionRoute),
      providerHistoryOwnership,
      transcriptHistoryProvenance: transcriptLifecycle.observedOwner === 'core_v1'
        ? 'observed_core_v1'
        : 'host_history',
      providerName, hasRawHarnessModel,
      providerImageTokenUpperBound,
      planningInputTokenEstimator,
      continuation: Boolean(params.continuation),
      hasDirectToolPromptProjection: Boolean(hostDirectToolPromptProjection?.toolNames.length
        || hostDirectToolPromptProjection?.guidance?.trim()),
      toolPrefixDisclosure: effectiveToolPrefixDisclosure,
      forkSource: { ...(sameDirectoryFork ? { inherited: true as const } : {}),
        capabilityPolicyHash: effectiveToolPrefixDisclosure.capabilityPolicyHash,
        agentId: runtimeAssembly?.agentID ?? null, roleId: childRole?.id,
        workspacePath: hostBoundWorkspacePath, systemParts: projectForkSystemPromptParts(systemPromptParts) },
      ...(sameDirectoryFork ? { forkToolDeclarations: sameDirectoryFork.tools } : {}),
      modelTuningSettings: appConfig.modelTuning,
      externalContext: runtimeAssembly?.envelopeMode === 'bare' ? extensionAgentTurnContext(params.sessionId, params.requestId) : [...extensionAgentTurnContext(params.sessionId, params.requestId), ...projectMemoryContext, ...workspaceAgentsContext, ...runtimeTaskNotificationContextLease?.context ?? [], ...goalContext, ...(orchestratorTurnConfig ? [buildOrchestratorRules(orchestratorTurnConfig)] : []), ...ancestors, ...agentIdentityContext, ...agentResultContext?.context ?? [], ...discovery.context],
      ...(agentTasks && params.agentTaskWork && agentIdentityContext.some(entry => entry.metadata?.placement === 'fork_prefix')
        ? (() => {
            const claims = resolveAgentTaskWork(params.agentTaskWork, params.sessionId)
            return { forkSourceSessionId: agentTasks.get(claims.rootSessionId, claims.taskId).parentSessionId }
          })()
        : {}),
      hasLegacyRuntimeTaskNotificationPrompt: Boolean(runtimeTaskNotificationPrompt),
      hasPersistedContextReplacement: Boolean(mainProviderHistory.replacement),
      ...(durableHarnessCoreTurn ? { durableTurn: { ...durableHarnessCoreTurn,
        mcpDisplayByWireName: admittedMcpDisplayByWireName(capabilityEntries, compiledRuntimeToolSurface.executableToolNames),
      } } : {}),
      onContextCompacted: createHarnessCoreContextCompactionObserver({
        win, sessionId: params.sessionId, responseRoutingMeta,
        emitResponses: params.emitResponses !== false,
      }),
      startContextCompactionTelemetry: () => {
        emitMessageMetadataChunk(win, {
          sessionId: params.sessionId,
          projectionOnly: true,
          meta: {
            providerStats: {
              source: 'hbs-context-compaction',
              phase: 'compacting',
              status: 'running',
            },
          },
          responseRoutingMeta,
          emitResponses: params.emitResponses !== false,
        })
        const attempt = contextCompactionTelemetry.start('auto_budget')
        const finishLiveCompaction = livePerception.startCompaction(params.sessionId)
        const clearCompactingPhase = () => {
          emitMessageMetadataChunk(win, {
            sessionId: params.sessionId,
            projectionOnly: true,
            meta: {
              providerStats: {
                source: 'hbs-context-compaction',
                phase: 'compacted',
                status: 'completed',
              },
            },
            responseRoutingMeta,
            emitResponses: params.emitResponses !== false,
          })
        }
        return {
          captureSummaryUsage: (usage) => attempt.captureSummaryUsage(usage),
          complete: (input) => {
            finishLiveCompaction?.(true)
            clearCompactingPhase()
            attempt.complete(input)
          },
          fail: (input) => {
            finishLiveCompaction?.(false)
            clearCompactingPhase()
            attempt.fail(input)
          },
        }
      },
      onAnswerSamplePrepared: ({ attributionMessages: answerMessages,
        systemPrompt: answerSystemPrompt, checkpoint }) => {
        responseProjectionCoalescer?.resetHop()
        const answerAttribution = projectHarnessCoreAnswerAttribution({
          messages: answerMessages, systemPrompt: answerSystemPrompt, checkpoint,
          resolveDispatchContextBudget,
        })
        runtimeMessages = answerAttribution.runtimeMessages
        dispatchContextBudget = answerAttribution.dispatchContextBudget
        runtimeContextBudget = dispatchContextBudget.budget
        // Capture the usage boundary before a delayed manifest or receipt can cross a clear.
        let usageGeneration: number | undefined
        try { if (usageContext) usageGeneration = usageContext.generation ?? agentUsageGeneration(usageContext.database) }
        catch { /* Local accounting is optional. */ }
        providerAttemptAttribution.beginCoreAnswerAttempt(answerAttribution.attribution, usageGeneration)
      },
      onAnswerSampleObserved: (observation) => {
        if (pendingClearPinnedLiveLean) {
          pendingClearPinnedLiveLean = false
          persistLiveLeanDisclosurePin(params.sessionId, 'unpin', 'ChatDispatch')
        }
        if (observation?.sampledTurnId === harnessCoreTurnId) reports?.accepted()
        const snapshot = chatDispatchSystemPromptEnvelope.mirrorSnapshot
        const complete = observation && isChatDispatchSystemPromptMirrorCompleteForSystemPrompt({ systemPrompt: observation.systemPrompt ?? '', snapshot })
        const broker = getCapabilityBroker()
        broker.recordChatDispatchSystemPromptMirror(params.sessionId, complete ? snapshot : null)
        if (!observation || (observation.sampledSystemPrompt ?? observation.systemPrompt ?? '') !== systemPrompt) {
          broker.recordPromptReadback(params.sessionId, undefined)
          return
        }
        const readback = { route: { ...promptRoute, model: promptRoute.model ?? null },
          effectivePromptSegments: [...chatDispatchSystemPromptEnvelope.effectivePromptSegments,
            ...projectExternalPromptSegments(observation.externalPromptContext ?? [], resolveTextTokenFamily(promptRoute.model))] }
        broker.recordPromptReadback(params.sessionId, readback)
        if (observation.sampledTurnId) retainPromptReadback(params.sessionId, observation.sampledTurnId, systemPrompt, readback)
      },
      ...(runtimeTaskNotificationContextLease || agentResultContext
        ? {
            onFirstAnswerSampleAccepted: async () => {
              runtimeTaskNotificationContextLease?.verifyBeforeAnswerSample()
              agentResultContext?.verifyBeforeAnswerSample()
            },
            onFirstAnswerSampleCommitted: async () => {
              await runtimeTaskNotificationContextLease?.commitFirstAnswerSample()
              agentResultContext?.commitFirstAnswerSample()
            },
          }
        : {}),
    })
    const createProviderStream = providerStreamFactory.createStream
    if (
      shouldConsiderAutoSessionTitle
      && executionRoute.kind === 'direct_model'
      && apiProviderConfig
      && !dispatchSignal?.aborted
    ) {
      void scheduleAutoSessionTitleGeneration({
        sessionId: params.sessionId,
        rawUserContent: params.rawUserContent ?? params.content,
        executionRoute,
        providerConfig: apiProviderConfig,
        modelId: canonicalTurnRoute.modelId ?? params.model,
        sessionMetadata,
        regex,
      })
    }
    const yieldPoint = createWorkbenchYieldPoint()
    const streamEvents = createChatDispatchStreamEvents({
      harnessCoreTurnId,
      win, params, responseRoutingMeta, controllers: providerProjections, admittedTurnProjection,
      capabilityEntries, promptSnapshot: runtimeAssembly?.promptAssemblySnapshot, extensionAgent, response,
      secretaryMessageId: secretary && !sessionMetadata?.secretaryBackground ? assistantMessageId : undefined,
      providerTurnSettlementProjection, emitProviderStreamStart, providerAttemptAttribution,
      contextCompactionTelemetry, usageContext, mainContextWindowCapability, pluginTurn,
      mirrorSnapshot: chatDispatchSystemPromptEnvelope.mirrorSnapshot,
      appendEvidence(text) {
        if (approvalReviewEvidenceBinding) appendHbsApprovalReviewMainAssistantEvidence(approvalReviewEvidenceBinding, text)
      },
      sealEvidence() {
        if (approvalReviewEvidenceBinding) {
          turnAuthority.sealed = sealHbsApprovalReviewMainEvidence(approvalReviewEvidenceBinding)
        }
      },
      onTerminalResponseEmitted: () => { terminalResponseEmitted = true },
    })
    try {
      for await (const chunk of createProviderStream()) {
        const failure = streamEvents.observe(chunk)
        if (failure) return terminalFailure(failure)
        if (chunk.type === 'metadata' && chunk.meta.providerRecovery !== undefined) {
          publishLiveWorkChange({ sessionId: childTask?.parentSessionId ?? params.sessionId,
            retryChanged: true, childTaskId: childTask?.id })
        }
        // Already buffered Provider events and synchronous SQLite commits only
        // yield microtasks. Give window/IPC/stop handlers an event-loop turn during
        // long bursts without dropping or reordering any stream event.
        const pendingYield = !streamEvents.outcome.completed && yieldPoint()
        if (pendingYield) await pendingYield
      }
    } finally {
      streamEvents.flushTierDiagnostics()
    }
    // Finalize successful turns and route assistant mentions.
    return settleAdmittedChatDispatchStreamOutcome({
      win,
      params,
      ...streamEvents.outcome,
      assistantResponseText: response.text,
      assistantMessageId,
      responseProjectionCoalescer,
      transcriptLifecycle,
      providerTurnSettlementProjection,
      responseRoutingMeta,
      toolExecutionPlan,
      toolExecutionPlanInput,
      hostedSearchAdmission,
      searchProviderIdentity,
      orchestratorMonitor,
      harnessCoreTurnId,
      dispatchSignal,
      onTerminalResponseEmitted: () => { terminalResponseEmitted = true },
      terminalFailure,
    })
  } catch (err) {
    return handleAdmittedChatDispatchException({
      err,
      win,
      params,
      assistantResponseText: response.text,
      dispatchSignal,
      responseProjectionCoalescer,
      transcriptLifecycle,
      providerTurnSettlementProjection,
      responseRoutingMeta,
      cancelRuntimeTurn,
      onTerminalResponseEmitted: () => { terminalResponseEmitted = true },
      terminalFailure,
    })
  } finally {
    finalizeAdmittedChatDispatchTurnResources({
      sessionId: params.sessionId,
      unfinishedTurnId: transcriptLifecycle.coreTerminalCommitted ? undefined : permissionTurnId,
      dispatchSignal,
      providerTurnSettlementProjection,
      runtimeTaskNotificationContextLease,
      providerManager,
      persistProviderState,
    })
  }
}
  return dispatchAdmittedChatToSession
}
