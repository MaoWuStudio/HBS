// SPDX-License-Identifier: MPL-2.0
/** Shared Turn-1 live-lean pin persistence, tool-surface/search helpers, and OpenAI voice prewarm builder. */

import { randomUUID } from 'node:crypto'
import {
  createModelCacheHint,
  type HarnessModelRequest,
  type HarnessToolDefinition,
} from '@hongbaoshu/harness-core'
import { AGENT_TASK_TOOL_NAMES } from '@shared/agents/agentTaskTools'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import { type AsyncTaskSurfaceVersion } from '@shared/agents/asyncTaskToolContractsV2'
import {
  CREATE_CHAT_GOAL_TOOL_NAME,
  GET_CHAT_GOAL_TOOL_NAME,
  UPDATE_CHAT_GOAL_TOOL_NAME,
} from '@shared/chat/chatGoalTools'
import { PUBLISH_UI_TOOL_NAME, type GenerativeUiPolicy } from '@shared/chat/chatUiArtifactDelivery'
import { SKILL_TOOL_NAMES } from '@shared/assets/skillToolContract'
import type { ShellCommandHostTransportProfile } from '@shared/commands/shellCommandContract'
import { runtimeToolNames } from '@shared/gen-ui/runtimePreview'
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS, type PermissionApprovalSettings } from '@shared/permissions/permissionApprovalSettings'
import { modelTuningForTools, resolveModelTuning } from '@shared/prompts/modelTuning'
import { PROJECT_MEMORY_GUIDANCE } from '@shared/prompts/projectMemoryPolicy'
import { defaultModelPromptProfile } from '@shared/prompts/prompt-envelope/compiler'
import type { ModelSpeedTier } from '@shared/providers/modelSpeedTier'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { createRuntimeLifecycleBeforeToolCallDecision } from '@shared/runtime/lifecycle/runtimeLifecycleSpine'
import type { ReasoningTier } from '@shared/runtime/reasoningRuntime'
import { wasRetiredNetworkProxyEnabled } from '@shared/runtime/retiredRuntimeFeatures'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { resolveBuiltinToolLogicalName, resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { disabledMediaReadRoutes, resolveMediaReadRoute, type MediaReader } from '@shared/tools/mediaRead'
import type { RuntimeToolSurfaceCompilerResult } from '@shared/tools/runtimeToolSurfaceCompiler'
import { isSessionToolSelected } from '@shared/tools/toolConfiguration'
import {
  normalizeToolSurfaceEntryContext,
  resolveToolSurfaceScenarioActivation,
} from '@shared/tools/toolSurfaceScenarioActivation'
import { STAGE_WORKFLOW_TOOL_NAMES } from '@shared/workflows/stageWorkflows'
import { sceneAllowsBuiltin } from '@shared/workspace/workspaceCollections'
import {
  buildDirectApiToolLoopGuidance,
  projectDirectApiProviderToolNamesForPrompt,
} from '../../ai/direct-api-host-tool-guidance'
import { isDirectApiHostContextBoundRuntimeCapabilityName } from '../../ai/direct-api-host-tools/runtime-capability-exposure'
import type { ChatParams, ProviderConfig, TurnIntent } from '../../ai/types'
import type { AppConfig } from '../../config/config-store'
import { resolvePermissionApprovalSettings } from '../../config/permission-approval-settings'
import { resolveScopedPermissionDefaults } from '../../config/scoped-permission-defaults'
import { buildGenUiPolicyGuidance } from '../../gen-ui/gen-ui-state-store'
import type { SessionRuntimeAssemblyResult } from '../../harness/agents/agent-runtime-assembly'
import { resolveSessionCacheAffinityId } from '../../harness/agents/agent-task-session'
import { captureWorkspaceAgentsSnapshot, projectWorkspaceAgentsContext } from '../../harness/context/workspace-agents-context'
import { buildChatToolActionSurfacePrompt } from '../../harness/contracts/tool-action-surface-contract'
import { isPrimaryProjectMemorySession, projectProjectMemoryContext } from '../../harness/memory/project-memory-context'
import { projectHbsHarnessReasoningOptions } from '../../harness/model-adapters/harness-reasoning'
import {
  assembleRuntimeSystemPromptParts,
  resolveEffectiveAgentRuntimePrompt,
  shouldDeclareSkillsListDirectly,
} from '../../harness/prompts/agent-runtime-prompt'
import { buildChatDispatchSystemPromptEnvelope } from '../../harness/prompts/chat-dispatch-system-prompt-inventory'
import { projectHbsHarnessCoreRequestToolDefinitions } from '../../harness/prompts/harness-request-tool-definitions'
import { snapshotHbsToolPrefixDisclosure } from '../../harness/prompts/harness-tool-prefix'
import { buildNarrationGuidance } from '../../harness/prompts/runtime-instruction-guidance'
import { selectDirectMcp } from '../../harness/mcp/composer-mcp-request'
import { currentChatTurnControlService } from '../../harness/sessions/chat-turn-control-service'
import { ASYNC_ORCHESTRATION_V2_TOOL_NAMES } from '../../harness/tool-bindings/async-task-tools'
import { LIVE_LEAN_DISCLOSURE_METADATA_KEY } from '../../harness/tool-bindings/live-call-tool'
import { createDeferredHostedTools, toolPolicyAllows } from '../../harness/tool-bindings/programmatic-catalog'
import { hasHbsSessionFileAttachments } from '../../harness/tool-bindings/session-attachment-tools'
import { isSessionOnlyManagementTool } from '../../harness/tool-bindings/settings-tools'
import { patchMainSessionMetadataFields } from '../../persistence/database/app-database'
import { scopedGenerationConfig } from '../../persistence/session-generation'
import {
  inheritSessionImageGenerationExecution,
  inheritSessionSpeechToTextExecution,
} from '../../persistence/session-modality-preferences'
import { inheritSessionWebSearchExecution } from '../../persistence/session-web-search-preferences'
import { bindMainOwnedReasoningRuntime } from '../../routing/main-reasoning-runtime-config'
import { resolveTerminalModelShellLanguage } from '../../terminal/terminal-model-context'
import type { TerminalShellLanguage } from '../../terminal/terminal-shell-catalog'
import { isOpenAIAutoImageRoutingActive } from '../../tools/image-generation/runtime-image-generation-service'
import { readMainHbsSessionEnvironmentAttachments } from '../../tools/permissions/environment-attachment-store'
import {
  revalidateMainHbsWorkspaceBinding,
  type HbsMainWorkspaceBinding,
} from '../../tools/permissions/main-workspace-binding'
import { resolveSessionPermissionProfileSelection } from '../../tools/permissions/session-permission-profile-state'
import {
  captureHbsSessionSecurityInstanceSnapshot,
  revalidateHbsSessionSecurityInstanceSnapshot,
} from '../../tools/permissions/session-security-instance'
import { resolveMainWorkspaceConfigurationId } from '../../tools/permissions/session-workspace-root-selection'
import { getHbsTrustedPermissionProfileCatalogHostState } from '../../tools/permissions/trusted-permission-profile-catalog-host'
import { bindMediaReader } from '../../workspace/media/media-review'
import { loadProjectMemorySnapshotForBinding } from '../../workspace/project-memory'
import { resolveProviderMaxOutputTokensForDispatch } from '../../providers/protocol/provider-tool-result-budget'
import {
  discoverChatEnvironmentMcpCapabilities,
  projectChatMcpCatalog,
  startChatEnvironmentMcpDiscovery,
} from '../context/chat-environment-capability-projection'
import {
  projectMainChatDeferredTurnPermissionDescriptor,
  resolveMainChatEnvironmentSelection,
} from '../permissions/chat-turn-permission-state'
import { resolveChatSearchPlan } from '../providers/chat-search-plan'
import { resolveReadOnlyVoiceChatSpeedTier } from '../providers/main-chat-speed-tier'
import { projectChatHarnessCoreWorkspaceToolSurface } from './chat-dispatch-harness-core-tool-binding'
import { projectChatDispatchPermissionPrompt } from './chat-dispatch-prompt-runtime'
import {
  filterAllowedToolsByRuntimeContextPolicy,
  filterCapabilityEntriesByRuntimeContextPolicy,
  resolveCapabilityEntries,
} from './chat-dispatch-support'
import { filterCompiledTools, resolveChatTurnCapabilities } from './chat-turn-capabilities'

export const CHAT_GOAL_CONTROL_TOOL_NAMES = [
  GET_CHAT_GOAL_TOOL_NAME,
  CREATE_CHAT_GOAL_TOOL_NAME,
  UPDATE_CHAT_GOAL_TOOL_NAME,
] as const

/** Persist or remove the live-lean disclosure pin without blocking transient or speculative turns. */
export function persistLiveLeanDisclosurePin(
  sessionId: string,
  action: 'pin' | 'unpin' | 'remove',
  logScope: string,
): void {
  try {
    patchMainSessionMetadataFields(
      sessionId,
      action === 'remove'
        ? { remove: [LIVE_LEAN_DISCLOSURE_METADATA_KEY] }
        : { set: { [LIVE_LEAN_DISCLOSURE_METADATA_KEY]: action === 'pin' } },
    )
  } catch (error) {
    console.warn(
      `[${logScope}] Failed to ${action} ${LIVE_LEAN_DISCLOSURE_METADATA_KEY}:`,
      error instanceof Error ? error.message : String(error),
    )
  }
}

export function createTurnSessionControlNames(
  asyncToolSurfaceVersion: AsyncTaskSurfaceVersion,
): Set<string> {
  return new Set<string>([
    ...AGENT_TASK_TOOL_NAMES,
    ...STAGE_WORKFLOW_TOOL_NAMES,
    ...CHAT_GOAL_CONTROL_TOOL_NAMES,
    'run_code',
    ...(asyncToolSurfaceVersion === 'v2' ? ASYNC_ORCHESTRATION_V2_TOOL_NAMES : []),
  ])
}

export function isTurnWorkspaceTool(
  name: string,
  sessionControlNames: ReadonlySet<string>,
): boolean {
  return !sessionControlNames.has(resolveBuiltinToolLogicalName(name))
    && !isSessionOnlyManagementTool(name)
    && name !== PUBLISH_UI_TOOL_NAME
    && !runtimeToolNames.some(tool => tool === name)
    && !SKILL_TOOL_NAMES.some(skillName => skillName === name)
}

export function filterTurnMediaCapabilities(input: Readonly<{
  supportedCapabilities: readonly RuntimeCapabilityEntry[]
  providerMediaReadRoute: MediaReader | undefined
  providerImageMediaTypes: readonly string[] | undefined
  toolsSourceEnabled: boolean
  toolPreferences: Readonly<Record<string, boolean>> | undefined
  effectiveAllowedToolsSource: string | undefined
  effectiveAllowedTools: readonly string[]
  hostBoundWorkspacePath: string | undefined
}>): Readonly<{
  mediaReadSelected: boolean
  extractKeyframesSelected: boolean
  capabilityEntries: RuntimeCapabilityEntry[]
}> {
  const {
    supportedCapabilities,
    providerMediaReadRoute,
    providerImageMediaTypes,
    toolsSourceEnabled,
    toolPreferences,
    effectiveAllowedToolsSource,
    effectiveAllowedTools,
    hostBoundWorkspacePath,
  } = input
  const mediaReadSelected = Boolean(
    providerMediaReadRoute
    && toolsSourceEnabled
    && toolPreferences?.media_read !== false
    && supportedCapabilities.some(entry => entry.kind === 'builtin.tool' && entry.name === 'media_read')
    && (effectiveAllowedToolsSource !== 'explicit-caller' || effectiveAllowedTools.includes('media_read')),
  )
  const extractKeyframesSelected = Boolean(
    providerImageMediaTypes?.some(type => type === 'image/jpeg' || type === 'image/png')
    && toolsSourceEnabled
    && toolPreferences?.extract_keyframes !== false
    && supportedCapabilities.some(entry => entry.kind === 'builtin.tool' && entry.name === 'extract_keyframes')
    && (effectiveAllowedToolsSource !== 'explicit-caller' || effectiveAllowedTools.includes('extract_keyframes')),
  )
  const capabilityEntries = supportedCapabilities.filter(entry =>
    (entry.name !== 'media_read' || (mediaReadSelected && Boolean(hostBoundWorkspacePath)))
    && (entry.name !== 'extract_keyframes' || (extractKeyframesSelected && Boolean(hostBoundWorkspacePath))))
  return { mediaReadSelected, extractKeyframesSelected, capabilityEntries }
}

/** Resolve hosted vs host web_search and prune web_search from the local surface whenever route !== 'host'. */
export function applyChatDispatchSearchPlan(
  input: Parameters<typeof resolveChatSearchPlan>[0] & Readonly<{
    compiledRuntimeToolSurface: RuntimeToolSurfaceCompilerResult
    effectiveAllowedTools: string[]
    capabilityEntries: RuntimeCapabilityEntry[]
  }>,
) {
  const {
    compiledRuntimeToolSurface: initialSurface,
    effectiveAllowedTools: initialAllowedTools,
    capabilityEntries: initialCapabilityEntries,
    ...searchPlanInput
  } = input
  const planResult = resolveChatSearchPlan(searchPlanInput)
  let compiledRuntimeToolSurface = initialSurface
  let effectiveAllowedTools = initialAllowedTools
  let capabilityEntries = initialCapabilityEntries
  if (planResult.toolExecutionPlan.search.route !== 'host' && effectiveAllowedTools.includes('web_search')) {
    compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, name => name !== 'web_search')
    effectiveAllowedTools = compiledRuntimeToolSurface.allowedTools
    capabilityEntries = compiledRuntimeToolSurface.capabilityEntries
  }
  return {
    ...planResult,
    compiledRuntimeToolSurface,
    effectiveAllowedTools,
    capabilityEntries,
  }
}

/** Shared Turn tool-action-surface, direct tool-loop guidance, and GenUI policy prompt composer. */
export function buildChatDispatchToolActionSurface(input: Readonly<{
  compiledSurface: RuntimeToolSurfaceCompilerResult
  capabilityEntries: readonly RuntimeCapabilityEntry[]
  nativeToolNames: readonly string[]
  programmaticToolNames: readonly string[]
  mountedMcpServices?: readonly { readonly id: string }[]
  secretary?: boolean
  liveLean: boolean
  coordinator?: boolean
  terminalShellLanguage?: TerminalShellLanguage
  browserStatus?: string
  includeDirectGuidance: boolean
  messages: ChatParams['messages']
  providerAllowedTools: readonly string[]
  directNames: readonly string[]
  turnIntent: TurnIntent
  hostShellCommandTransportProfile?: ShellCommandHostTransportProfile
  appConfig: AppConfig
  sessionMetadata: Record<string, unknown> | null | undefined
  activeChatProvider: string | undefined
  imageGenerationAvailable: boolean
  isDelegatedTask?: boolean
  genUi?: Readonly<{
    generativeUiPolicy: GenerativeUiPolicy
    hasProjectWorkspace: boolean
    publishUiAvailable: boolean
  }>
}>): Readonly<{
  hostDirectToolPromptProjection: { toolNames: string[]; guidance: string } | undefined
  toolActionSurfaceSummary: string
}> {
  const hostDirectToolPromptProjection = input.includeDirectGuidance
    ? {
        toolNames: [...input.directNames],
        guidance: buildDirectApiToolLoopGuidance({
          messages: input.messages,
          allowedTools: [...input.providerAllowedTools],
          capabilityEntries: [...input.capabilityEntries],
          turnIntent: input.turnIntent,
          hostShellCommandTransportProfile: input.hostShellCommandTransportProfile,
        }, { exposedRuntimeToolNames: input.directNames }),
      }
    : undefined
  const openAiAutoImageRouting = Boolean(
    !input.isDelegatedTask
    && input.imageGenerationAvailable
    && isOpenAIAutoImageRoutingActive({
      configSnapshot: scopedGenerationConfig(input.appConfig, input.sessionMetadata),
      activeChatProvider: input.activeChatProvider,
    }),
  )
  const genUiGuidance = input.genUi
    ? buildGenUiPolicyGuidance({
        generativeUiPolicy: input.genUi.generativeUiPolicy,
        hasProjectWorkspace: input.genUi.hasProjectWorkspace,
        publishUiAdmitted: input.genUi.publishUiAvailable && !input.liveLean,
      })
    : undefined
  const toolActionSurfaceSummary = buildChatToolActionSurfacePrompt({
    compiledSurface: input.compiledSurface,
    mountedMcpServices: input.mountedMcpServices,
    nativeToolNames: input.nativeToolNames,
    secretary: input.secretary,
    liveLean: input.liveLean,
    capabilityEntries: input.capabilityEntries,
    programmaticToolNames: input.programmaticToolNames,
    coordinator: input.coordinator,
    terminalShellLanguage: input.terminalShellLanguage,
    openAiAutoImageRouting,
  }, input.browserStatus, hostDirectToolPromptProjection?.guidance, genUiGuidance)
  return { hostDirectToolPromptProjection, toolActionSurfaceSummary }
}

/** Mirror Turn-1 modality inheritance purely in memory so fresh-session prewarm matches dispatch. */
function withInheritedTurn1ModalityRouting(
  sessionMetadata: Record<string, unknown>,
  appConfig: AppConfig,
): Record<string, unknown> {
  const inherited: Record<string, unknown> = {}
  if (sessionMetadata.webSearchExecution === undefined) {
    inherited.webSearchExecution = inheritSessionWebSearchExecution(
      sessionMetadata,
      appConfig.agentProfiles ?? [],
      appConfig.webSearchSettings?.execution,
    )
  }
  if (
    sessionMetadata.imageGenerationExecution === undefined
    && sessionMetadata.generationDefaults === undefined
    && sessionMetadata.imageGenerationRoute === undefined
    && resolveSessionAgentProfile(sessionMetadata, appConfig.agentProfiles ?? [])?.imageGenerationRoute === undefined
  ) {
    inherited.imageGenerationExecution = inheritSessionImageGenerationExecution(
      sessionMetadata,
      appConfig.agentProfiles ?? [],
      appConfig.imageGenerationSettings?.execution,
    )
  }
  if (sessionMetadata.speechToTextExecution === undefined) {
    inherited.speechToTextExecution = inheritSessionSpeechToTextExecution(
      sessionMetadata,
      appConfig.agentProfiles ?? [],
      appConfig.voiceSettings?.speechToText?.execution,
    )
  }
  return Object.keys(inherited).length > 0
    ? { ...sessionMetadata, ...inherited }
    : sessionMetadata
}

/**
 * Build the frozen Turn-1 OpenAI Responses HarnessModelRequest for generate:false
 * KV-cache prewarm, reusing the exact Turn-1 tool-surface, permission-prompt,
 * hosted web_search, and workspace-context projection rules from formal dispatch.
 */
export async function buildOpenAIVoiceTurn1PrewarmRequest(input: Readonly<{
  sessionId: string
  model: string
  thinkingTier: ReasoningTier
  speedTier?: ModelSpeedTier | undefined
  appConfig: AppConfig
  apiProviderConfig: ProviderConfig
  sessionMetadata: Record<string, unknown>
  assembly: SessionRuntimeAssemblyResult
  binding: Readonly<HbsMainWorkspaceBinding> | undefined
  projectWorkspacePath: string | undefined
  live: Readonly<{ liveCallId?: string; promotedTools?: ReadonlySet<string> }>
  liveLean: boolean
  catalogAllowed: boolean
  userMessagesEnabled: boolean
  signal?: AbortSignal
}>): Promise<HarnessModelRequest | undefined> {
  const {
    sessionId,
    appConfig,
    apiProviderConfig,
    assembly,
    binding,
    projectWorkspacePath,
    live,
    liveLean,
    catalogAllowed,
    userMessagesEnabled,
    signal,
  } = input
  const sessionMetadata = withInheritedTurn1ModalityRouting(input.sessionMetadata, appConfig)
  const effectiveModel = apiProviderConfig.model ?? input.model
  const providerId: 'openai' | 'openai-codex' = apiProviderConfig.provider === 'openai-codex' ? 'openai-codex' : 'openai'
  const providerName = providerId === 'openai-codex' ? 'openai-codex-oauth' : 'openai-responses'
  const promptRoute = {
    backendType: 'native_agent' as const,
    apiProvider: providerId,
    model: effectiveModel,
  }
  const executionRoute = Object.freeze({
    kind: 'direct_model' as const,
    backendType: 'native_agent' as const,
    providerId,
    modelId: effectiveModel,
    authOwner: 'host' as const,
  })
  const canonicalProviderBaseUrl = resolveProviderRouteBaseUrl(
    providerId,
    apiProviderConfig.baseUrl ?? appConfig.providers[providerId]?.baseUrl,
  )
  const reasoned = bindMainOwnedReasoningRuntime(
    { sessionId, content: '', thinkingTier: input.thinkingTier },
    executionRoute,
    effectiveModel,
    apiProviderConfig.baseUrl,
  )
  const plannedReasoning = projectHbsHarnessReasoningOptions(reasoned.reasoningConfig)

  // Read-only permission & environment projection (identical to Turn 1, zero side effects).
  const permissionCatalogHostState = getHbsTrustedPermissionProfileCatalogHostState()
  const permissionCatalogSnapshot = permissionCatalogHostState.status === 'ready'
    ? permissionCatalogHostState.snapshot
    : undefined
  const permissionSecurityCapture = captureHbsSessionSecurityInstanceSnapshot(sessionId)
  const permissionSessionSecurityInstance = (
    permissionSecurityCapture.status === 'ready'
    && revalidateHbsSessionSecurityInstanceSnapshot(permissionSecurityCapture.snapshot, sessionId)
  )
    ? permissionSecurityCapture.snapshot
    : undefined
  const hostWorkspaceBindingIsIssuedForSession = revalidateMainHbsWorkspaceBinding(binding)
    && binding.sessionId === sessionId
  const hostBoundWorkspacePath = hostWorkspaceBindingIsIssuedForSession ? binding.canonicalPath : undefined
  const permissionDefaults = resolveScopedPermissionDefaults(
    appConfig,
    resolveMainWorkspaceConfigurationId(binding),
  )
  const permissionSelection = resolveSessionPermissionProfileSelection(sessionId, {
    ...(permissionCatalogSnapshot ? { catalogSnapshot: permissionCatalogSnapshot } : {}),
    ...(binding ? { workspaceBinding: binding } : {}),
    defaultModeId: permissionDefaults.newSessionPermissionMode,
    defaultProfileId: permissionDefaults.newSessionPermissionProfileId,
    defaultApprovalPolicy: permissionDefaults.newSessionApprovalPolicy,
    defaultApprovalReviewer: permissionDefaults.newSessionApprovalReviewer,
  })
  let approvalSettings: Readonly<PermissionApprovalSettings> = DEFAULT_PERMISSION_APPROVAL_SETTINGS
  try {
    approvalSettings = resolvePermissionApprovalSettings(
      appConfig,
      resolveMainWorkspaceConfigurationId(binding),
      false,
    )
  } catch (error) {
    console.warn(
      '[ChatRuntime] Voice prewarm skipped due to invalid permission approval settings:',
      error instanceof Error ? error.message : String(error),
    )
    return undefined
  }
  const environmentAttachments = readMainHbsSessionEnvironmentAttachments(sessionId)
  const persistedEnvironmentSelection = environmentAttachments.status === 'ready'
    ? environmentAttachments.selections[0]
    : undefined
  const currentEnvironmentWorkspaceRoots = binding?.roots.map(root => root.canonicalPath)
  const environmentDecision = resolveMainChatEnvironmentSelection({
    attachments: environmentAttachments,
    ...(persistedEnvironmentSelection ? { persistedSelection: persistedEnvironmentSelection } : {}),
    ...(hostBoundWorkspacePath ? { hostBoundWorkspacePath } : {}),
    ...(currentEnvironmentWorkspaceRoots
      ? { currentWorkspaceRoots: currentEnvironmentWorkspaceRoots }
      : {}),
  })
  const permissionDescriptor = projectMainChatDeferredTurnPermissionDescriptor({
    approvalSettings,
    backendType: 'native_agent',
    apiProviderConfigured: true,
    ...(binding ? { hostWorkspaceBinding: binding } : {}),
    ...(hostBoundWorkspacePath ? { hostBoundWorkspacePath } : {}),
    admittedPermissionSelection: permissionSelection,
    ...(permissionCatalogSnapshot ? { admittedPermissionCatalogSnapshot: permissionCatalogSnapshot } : {}),
    ...(permissionSessionSecurityInstance
      ? { admittedPermissionSessionSecurityInstance: permissionSessionSecurityInstance }
      : {}),
    ...(environmentDecision.selection ? { environmentSelection: environmentDecision.selection } : {}),
    networkProxyFeatureEnabled: wasRetiredNetworkProxyEnabled(appConfig.features?.network_proxy),
    ...(appConfig.sandbox?.windowsSandbox === undefined
      ? {}
      : { sandboxImplementation: appConfig.sandbox.windowsSandbox }),
    ...(appConfig.sandbox?.sandboxPrivateDesktop === undefined
      ? {}
      : { sandboxPrivateDesktop: appConfig.sandbox.sandboxPrivateDesktop }),
    ...(appConfig.sandbox?.allowLoginShell === undefined
      ? {}
      : { allowLoginShell: appConfig.sandbox.allowLoginShell }),
    ...(appConfig.sandbox?.shellEnvironmentPolicy === undefined
      ? {}
      : { shellEnvironmentPolicy: appConfig.sandbox.shellEnvironmentPolicy }),
    sessionId,
    turnId: `prewarm-${randomUUID()}`,
  })
  const permissionPrompt = projectChatDispatchPermissionPrompt(permissionDescriptor)
  const workspaceToolAuthorityAvailable = Boolean(hostBoundWorkspacePath && permissionDescriptor)

  // Mirror Turn-1 tool-surface compilation and capability filtering.
  const toolsSourceEnabled = isRuntimeContextSourceActive(assembly.runtimeContextPolicy, 'tools')
  const policyAllows = (name: string) => toolPolicyAllows(assembly.capabilityPolicy, name, catalogAllowed)
  const configuredMediaRoute = resolveMediaReadRoute({
    providerName,
    provider: apiProviderConfig.provider,
    baseUrl: apiProviderConfig.baseUrl,
    protocolAdapterId: apiProviderConfig.protocolAdapterId,
    model: effectiveModel,
  })
  const disabledMediaRoutes = disabledMediaReadRoutes(assembly.toolPreferences)
  const providerMediaReadRoute = bindMediaReader(appConfig, configuredMediaRoute, disabledMediaRoutes)
  const toolPrefixDisclosure = snapshotHbsToolPrefixDisclosure(
    sessionMetadata,
    appConfig,
    undefined,
    shouldDeclareSkillsListDirectly(assembly),
    assembly.mcpServerAssets,
    assembly,
  )
  const { asyncToolSurfaceVersion, toolSurfacePolicy } = toolPrefixDisclosure
  const sessionControlNames = createTurnSessionControlNames(asyncToolSurfaceVersion)
  const outsideSessionControls = (name: string) => !sessionControlNames.has(resolveBuiltinToolLogicalName(name))

  let effectiveAllowedTools = filterAllowedToolsByRuntimeContextPolicy(
    [...assembly.permittedTools],
    assembly.runtimeContextPolicy,
  ).filter(policyAllows).filter(outsideSessionControls)
  let capabilityEntries = toolsSourceEnabled
    ? (filterCapabilityEntriesByRuntimeContextPolicy(
        resolveCapabilityEntries(
          { sessionId, content: '', backendType: 'native_agent', apiProvider: providerId, model: effectiveModel },
          assembly,
          sessionMetadata,
          { projectCoreToolPresetSelections: true },
        ),
        assembly.runtimeContextPolicy,
      ) ?? []).filter(entry => outsideSessionControls(entry.name)
        && (entry.kind === 'mcp.tool'
          ? !assembly.capabilityPolicy?.mcpDisabled.includes(entry.sourceRef.id)
          : policyAllows(entry.name)))
    : []
  if (toolsSourceEnabled && policyAllows('todo_write') && !capabilityEntries.some(entry => entry.name === 'todo_write')) {
    capabilityEntries.push(createBuiltinCapability('todo_write'))
  }
  const sessionAllows = (name: string) => isSessionToolSelected(name, assembly.toolPreferences, {
    provider: providerId,
    model: effectiveModel,
  })
  const canManageLibrary = toolsSourceEnabled
    && sessionAllows('manage_model_library')
    && policyAllows('manage_model_library')
    && sceneAllowsBuiltin(assembly.builtinTools, 'manage_model_library')
  const {
    backgroundTaskAvailable,
    webSearchAvailable,
    imageGenerationAvailable,
    providerImageMediaTypes,
    capabilityEntries: supportedCapabilities,
  } = resolveChatTurnCapabilities({
    canManageLibrary,
    sessionId,
    sessionMetadata,
    model: effectiveModel,
    direct: true,
    providerName,
    apiProviderConfig,
    appConfig,
    workspacePath: hostBoundWorkspacePath,
    capabilityEntries,
    toolSurfacePolicy,
    toolPreferences: assembly.toolPreferences,
  })
  const mediaCapabilities = filterTurnMediaCapabilities({
    supportedCapabilities,
    providerMediaReadRoute,
    providerImageMediaTypes,
    toolsSourceEnabled,
    toolPreferences: assembly.toolPreferences,
    effectiveAllowedToolsSource: 'profile-default',
    effectiveAllowedTools,
    hostBoundWorkspacePath,
  })
  const { mediaReadSelected, extractKeyframesSelected } = mediaCapabilities
  capabilityEntries = mediaCapabilities.capabilityEntries

  const scenarioActivation = resolveToolSurfaceScenarioActivation({
    entryContext: normalizeToolSurfaceEntryContext(undefined),
  })
  const initialDecision = createRuntimeLifecycleBeforeToolCallDecision({
    requestedAllowedTools: effectiveAllowedTools,
    requestedAllowedToolsSource: 'profile-default',
    capabilityEntries,
    toolsSourceEnabled,
    scenario: scenarioActivation.effectiveScenario,
    backgroundTaskAvailable,
    source: 'chat-runtime-final-surface',
  })
  const compiledInitialAllowed = filterAllowedToolsByRuntimeContextPolicy(
    initialDecision.compiledSurface.allowedTools,
    assembly.runtimeContextPolicy,
  ).filter(policyAllows)
  let compiledRuntimeToolSurface = compiledInitialAllowed.length === initialDecision.compiledSurface.allowedTools.length
    ? initialDecision.compiledSurface
    : filterCompiledTools(
        initialDecision.compiledSurface,
        name => new Set(compiledInitialAllowed).has(name),
        { allowedTools: compiledInitialAllowed },
      )
  effectiveAllowedTools = compiledRuntimeToolSurface.allowedTools
  capabilityEntries = compiledRuntimeToolSurface.capabilityEntries

  const searchPlan = applyChatDispatchSearchPlan({
    params: { model: effectiveModel },
    executionRoute,
    providerName,
    apiProviderConfig,
    canonicalProviderBaseUrl,
    plannedReasoning,
    hostedSearchAdmission: {
      sessionId,
      permissionSelection,
      sessionSecurityInstance: permissionSessionSecurityInstance,
    },
    webSearchExecution: sessionMetadata.webSearchExecution,
    searchPermitted: sceneAllowsBuiltin(assembly.builtinTools, 'web_search')
      && effectiveAllowedTools.includes('web_search'),
    hostSearchExecutable: webSearchAvailable
      && compiledRuntimeToolSurface.executableToolNames.includes('web_search'),
    compiledRuntimeToolSurface,
    effectiveAllowedTools,
    capabilityEntries,
  })
  const deferredHosted = catalogAllowed && !assembly.secretarySession && !assembly.extensionAgent
    ? createDeferredHostedTools(searchPlan.toolExecutionPlan.hostedSelections, {
      liveLeanDisclosure: liveLean, capabilityPolicy: assembly.capabilityPolicy, promotedTools: live.promotedTools,
    }) : undefined
  const hostedTools = searchPlan.hostedTools.filter(tool => !deferredHosted?.isPending(tool.profileId))
  compiledRuntimeToolSurface = searchPlan.compiledRuntimeToolSurface
  effectiveAllowedTools = searchPlan.effectiveAllowedTools
  capabilityEntries = searchPlan.capabilityEntries

  const restrictBuiltins = Boolean(assembly.builtinTools && assembly.builtinTools.mode !== 'inherit')
  let pendingMcp: ReturnType<typeof projectChatMcpCatalog>['pending']
  if (toolsSourceEnabled && hostBoundWorkspacePath) {
    const discoveryInput = {
      sessionId,
      ...(permissionDescriptor ? { environment: permissionDescriptor.environment } : {}),
      allowWorkspaceStdio: permissionDescriptor?.sandboxMode === 'danger-full-access'
        && permissionDescriptor.environment.environmentId === 'local',
      mountedAssets: assembly.mcpServerAssets,
      workspacePath: hostBoundWorkspacePath,
      ...(signal ? { signal } : {}),
    }
    const discovery = startChatEnvironmentMcpDiscovery(discoveryInput)
    const select = (entries: RuntimeCapabilityEntry[]) => selectDirectMcp(entries, assembly)
    const directCatalog = !restrictBuiltins ? projectChatMcpCatalog(discovery, select, undefined, true) : undefined
    const environmentMcpCapabilities = directCatalog?.ready
      ?? (restrictBuiltins
          ? select((await Promise.all(discovery.map(entry => entry.discovery))).flat())
          : select(await discoverChatEnvironmentMcpCapabilities(discoveryInput)))
    pendingMcp = directCatalog?.pending
    if (signal?.aborted) return undefined
    if (environmentMcpCapabilities.length > 0) {
      const discoveredServers = new Set(environmentMcpCapabilities.map(entry => entry.sourceRef.id))
      const byId = new Map(
        capabilityEntries
          .filter(entry => entry.kind !== 'mcp.tool' || !discoveredServers.has(entry.sourceRef.id))
          .map(entry => [entry.id, entry]),
      )
      for (const entry of environmentMcpCapabilities) {
        if (!byId.has(entry.id)) byId.set(entry.id, entry)
      }
      capabilityEntries = [...byId.values()]
      effectiveAllowedTools = [...new Set([
        ...effectiveAllowedTools,
        ...environmentMcpCapabilities.map(entry => entry.name),
      ])]
      const refreshedDecision = createRuntimeLifecycleBeforeToolCallDecision({
        requestedAllowedTools: effectiveAllowedTools,
        requestedAllowedToolsSource: 'profile-default',
        capabilityEntries,
        toolsSourceEnabled,
        scenario: scenarioActivation.effectiveScenario,
        backgroundTaskAvailable,
        source: 'chat-runtime-environment-capabilities',
      })
      const refreshedAllowed = filterAllowedToolsByRuntimeContextPolicy(
        refreshedDecision.compiledSurface.allowedTools,
        assembly.runtimeContextPolicy,
      ).filter(policyAllows)
      compiledRuntimeToolSurface = refreshedAllowed.length === refreshedDecision.compiledSurface.allowedTools.length
        ? refreshedDecision.compiledSurface
        : filterCompiledTools(
            refreshedDecision.compiledSurface,
            name => new Set(refreshedAllowed).has(name),
            { allowedTools: refreshedAllowed },
          )
      if (searchPlan.toolExecutionPlan.search.route !== 'host' && compiledRuntimeToolSurface.allowedTools.includes('web_search')) {
        compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, name => name !== 'web_search')
      }
      effectiveAllowedTools = compiledRuntimeToolSurface.allowedTools
      capabilityEntries = compiledRuntimeToolSurface.capabilityEntries
    }
  }

  if (!workspaceToolAuthorityAvailable) {
    const withoutHostContextTool = (toolName: string) => (
      !isDirectApiHostContextBoundRuntimeCapabilityName(toolName)
    )
    effectiveAllowedTools = effectiveAllowedTools.filter(withoutHostContextTool)
    capabilityEntries = capabilityEntries.filter(entry => withoutHostContextTool(entry.name))
    compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, withoutHostContextTool)
  }
  const projectedWorkspaceSurface = projectChatHarnessCoreWorkspaceToolSurface({
    providerAllowedTools: effectiveAllowedTools,
    compiledSurface: compiledRuntimeToolSurface,
    toolBindingAuthorityAvailable: workspaceToolAuthorityAvailable,
  })
  effectiveAllowedTools = projectedWorkspaceSurface.providerAllowedTools
  capabilityEntries = projectedWorkspaceSurface.compiledSurface.capabilityEntries
  compiledRuntimeToolSurface = projectedWorkspaceSurface.compiledSurface

  const sceneMcpNames = new Set(capabilityEntries.filter(entry => entry.kind === 'mcp.tool').map(entry => entry.name))
  const sceneToolAllowed = (name: string) => sceneMcpNames.has(name)
    || (policyAllows(name) && sceneAllowsBuiltin(assembly.builtinTools, name))
  const selectedTool = (name: string) => sceneToolAllowed(name) && assembly.toolPreferences?.[name] !== false
  effectiveAllowedTools = effectiveAllowedTools.filter(selectedTool)
  capabilityEntries = capabilityEntries.filter(entry => selectedTool(entry.name))
  compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, selectedTool, { capabilityEntries })

  const selectedSessionTool = (name: string) => sceneToolAllowed(name) && sessionAllows(name)
  const effectiveGenerativeUiPolicy = toolSurfacePolicy.generativeUiPolicy
  const publishUiAvailable = compiledRuntimeToolSurface.toolsSourceEnabled
    && effectiveGenerativeUiPolicy !== 'off'
    && selectedSessionTool(PUBLISH_UI_TOOL_NAME)

  const isWorkspaceTool = (name: string) => isTurnWorkspaceTool(name, sessionControlNames)
  if (effectiveAllowedTools.some(name => !isWorkspaceTool(name)) || capabilityEntries.some(entry => !isWorkspaceTool(entry.name))) {
    effectiveAllowedTools = effectiveAllowedTools.filter(isWorkspaceTool)
    capabilityEntries = capabilityEntries.filter(entry => isWorkspaceTool(entry.name))
    compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, isWorkspaceTool)
  }
  const workspaceFileReadAvailable = effectiveAllowedTools.includes('file_read')
    || capabilityEntries.some(entry => entry.name === 'file_read')
  const workspaceMediaReadAvailable = effectiveAllowedTools.includes('media_read')
    && capabilityEntries.some(entry => entry.name === 'media_read')
  const workspaceExtractKeyframesAvailable = effectiveAllowedTools.includes('extract_keyframes')
    && capabilityEntries.some(entry => entry.name === 'extract_keyframes')
  const sessionAttachmentsAvailable = hasHbsSessionFileAttachments(sessionId)
    || currentChatTurnControlService() !== undefined
  const sessionMediaAvailable = mediaReadSelected && selectedSessionTool('media_read')
  const sessionKeyframesAvailable = extractKeyframesSelected && selectedSessionTool('extract_keyframes')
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
      effectiveAllowedTools = [...effectiveAllowedTools.filter(name => name !== 'file_read'), 'file_read']
      capabilityEntries = [...capabilityEntries.filter(entry => entry.name !== 'file_read'), createBuiltinCapability('file_read')]
    }
    compiledRuntimeToolSurface = {
      ...compiledRuntimeToolSurface,
      toolsSourceEnabled: true,
      allowedTools: [...effectiveAllowedTools],
      visibleToolNames: [...effectiveAllowedTools],
      executableToolNames: [...effectiveAllowedTools],
      capabilityEntries,
    }
  }
  if (
    permissionDescriptor?.sandboxMode === 'read-only'
    || (permissionSelection.status === 'ready' && permissionSelection.selection.profileId === ':read-only')
  ) {
    const blockedTools = new Set(['file_move', 'file_delete'])
    const allowed = new Set(effectiveAllowedTools.filter(name => !blockedTools.has(name)))
    effectiveAllowedTools = [...allowed]
    capabilityEntries = capabilityEntries.filter(entry => allowed.has(entry.name))
    compiledRuntimeToolSurface = filterCompiledTools(compiledRuntimeToolSurface, name => allowed.has(name), {
      allowedTools: effectiveAllowedTools,
      capabilityEntries,
    })
  }

  const liveCallId = policyAllows('end_voice_call') && sceneToolAllowed('end_voice_call')
    ? live.liveCallId
    : undefined
  const deferred: string[] = []
  const tools: readonly HarnessToolDefinition[] = projectHbsHarnessCoreRequestToolDefinitions({
    sessionId,
    activeTools: effectiveAllowedTools,
    assembly: { ...assembly, capabilityEntries },
    provider: providerId,
    model: effectiveModel,
    endpoint: canonicalProviderBaseUrl ?? apiProviderConfig.baseUrl,
    protocolAdapterId: apiProviderConfig.protocolAdapterId,
    providerMediaReadRoute,
    workspaceAvailable: workspaceFileReadAvailable,
    sessionReadAvailable: sessionAttachmentsAvailable,
    userMessagesEnabled,
    mcpServices: pendingMcp?.servers ?? [],
    ...(liveCallId ? { liveCallId, promotedTools: live.promotedTools } : {}),
    ...(liveLean ? { liveLeanDisclosure: true } : {}),
    deferredHostedNames: deferredHosted?.names,
    asyncToolSurfaceVersion,
    onDeferredTools: entries => { deferred.push(...entries.map(tool => tool.name)) },
  })
  const effectiveRuntimePrompt = resolveEffectiveAgentRuntimePrompt(assembly)
  const surfaceNames = [...new Set([...tools.map(tool => tool.name), ...deferred].map(resolveBuiltinToolWireAlias))]
  const hostDirectToolNames = projectDirectApiProviderToolNamesForPrompt({
    allowedTools: effectiveAllowedTools,
    capabilityEntries,
  })
  const directNames = hostDirectToolNames.filter(name => !deferred.includes(name))
  const terminalShellLanguage = await resolveTerminalModelShellLanguage(
    hostDirectToolNames.includes('read') || hostDirectToolNames.includes('file_read'),
  )
  if (signal?.aborted) return undefined
  const { toolActionSurfaceSummary } = buildChatDispatchToolActionSurface({
    compiledSurface: compiledRuntimeToolSurface,
    capabilityEntries,
    nativeToolNames: surfaceNames,
    programmaticToolNames: deferred,
    mountedMcpServices: workspaceToolAuthorityAvailable ? pendingMcp?.servers : undefined,
    secretary: assembly.secretarySession,
    liveLean,
    coordinator: assembly.agentKind === 'coordinator',
    terminalShellLanguage,
    browserStatus: effectiveRuntimePrompt.browserStatus,
    includeDirectGuidance: true,
    messages: [],
    providerAllowedTools: effectiveAllowedTools,
    directNames,
    turnIntent: 'generic_chat',
    appConfig,
    sessionMetadata,
    activeChatProvider: apiProviderConfig.provider,
    imageGenerationAvailable,
    genUi: {
      generativeUiPolicy: effectiveGenerativeUiPolicy,
      hasProjectWorkspace: Boolean(projectWorkspacePath),
      publishUiAvailable,
    },
  })
  const projectMemoryEligible = isPrimaryProjectMemorySession(sessionId)
    && Boolean(projectWorkspacePath && binding && workspaceToolAuthorityAvailable)
  const workspaceAgentsEligible = Boolean(projectWorkspacePath && binding && workspaceToolAuthorityAvailable)
  const [projectMemorySnapshot, workspaceAgentsSnapshot] = await Promise.all([
    projectMemoryEligible
      ? loadProjectMemorySnapshotForBinding(binding!, signal).catch(error => {
          if (!signal?.aborted) {
            console.warn(
              '[ChatRuntime] Voice prewarm failed to load project memory snapshot:',
              error instanceof Error ? error.message : String(error),
            )
          }
          return undefined
        })
      : Promise.resolve(undefined),
    workspaceAgentsEligible
      ? captureWorkspaceAgentsSnapshot(projectWorkspacePath!, signal).catch(error => {
          if (!signal?.aborted) {
            console.warn(
              '[ChatRuntime] Voice prewarm failed to capture workspace AGENTS snapshot:',
              error instanceof Error ? error.message : String(error),
            )
          }
          return undefined
        })
      : Promise.resolve(undefined),
  ])
  if (signal?.aborted) return undefined
  const modelTuning = modelTuningForTools(assembly, surfaceNames) ?? resolveModelTuning(appConfig.modelTuning, promptRoute)
  const parts = assembleRuntimeSystemPromptParts(assembly, {
    'project-memory-guidance': projectMemorySnapshot?.enabled ? PROJECT_MEMORY_GUIDANCE : undefined,
    'runtime-permissions': permissionPrompt,
    'tool-action-surface': toolActionSurfaceSummary,
    'agent-preset': effectiveRuntimePrompt.persona,
    'model-tuning': modelTuning.content,
  }, buildNarrationGuidance, modelTuning)
  const envelope = buildChatDispatchSystemPromptEnvelope(parts, {
    personaSections: assembly.promptParts.sections,
    modelTuning,
    sessionId,
    modelProfile: defaultModelPromptProfile({
      provider: providerId,
      backendType: 'native_agent',
      model: effectiveModel,
    }),
  })
  const context = [
    ...projectProjectMemoryContext(projectMemorySnapshot),
    ...projectWorkspaceAgentsContext(workspaceAgentsSnapshot),
  ]
  const effectiveSpeedTier = resolveReadOnlyVoiceChatSpeedTier({
    requestedSpeedTier: input.speedTier,
    model: effectiveModel,
    config: apiProviderConfig,
    metadata: sessionMetadata,
  })
  const maxOutputTokens = resolveProviderMaxOutputTokensForDispatch({
    configuredMaxTokens: typeof apiProviderConfig.maxTokens === 'number'
      ? apiProviderConfig.maxTokens
      : undefined,
  })
  return {
    sessionId,
    turnId: `prewarm-${randomUUID()}`,
    modelId: effectiveModel,
    systemPrompt: envelope.systemPrompt,
    systemPromptCachePrefixLength: envelope.systemPromptCachePrefixLength,
    messages: [],
    context,
    tools,
    ...(hostedTools.length ? { hostedTools } : {}),
    cacheHint: createModelCacheHint({
      cacheIdentity: resolveSessionCacheAffinityId(sessionId),
      systemPrompt: envelope.systemPrompt,
      messages: [],
      tools,
    }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(effectiveSpeedTier ? { speedTier: effectiveSpeedTier } : {}),
    ...(plannedReasoning ? { reasoning: plannedReasoning } : {}),
    signal: signal ?? new AbortController().signal,
  }
}
