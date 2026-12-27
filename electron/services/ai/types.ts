// SPDX-License-Identifier: MPL-2.0
import type { ExplicitModelProtocol, OpenAIProtocolPreference } from '@shared/providers/openaiProtocol'
import type { ModelSpeedTier } from '@shared/providers/openaiServiceTier'
import type { ProviderPromptCacheSettings } from '@shared/contracts/providerConfig'
/**
 * AI Provider 统一类型定义
 */

/** 聊天消息 */
import type { McpServerAsset } from '@shared/assets/assetContracts'
import type { ProviderOAuthCredentials } from '../providers/auth/provider-oauth'
import type { RuntimeCapabilityExecutionRequest, RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { RuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { ReasoningRuntimeConfigPayload } from '@shared/runtime/reasoningRuntime'
import type { HostProviderNativeToolPolicy } from '../providers/protocol/provider-native-tool-policy'
import type { ClarificationRequest, ClarificationResult } from '@shared/tools/clarification'
import type { ToolSurfaceRoutingTrace } from '@shared/tools/toolSurfaceRoutingSnapshot'
import type { ProviderMessageMetadata } from '@shared/providers/messageMetadata'
import type { ProviderActivity, ProviderTurnOutcome } from '@shared/providers/providerActivity'
import type { ProviderPromptPayload } from '../providers/protocol/provider-prompt-payload'
import type { ProviderToolCallReference } from '@shared/providers/providerToolCallReferenceContract'
import type { ProviderTurnFinishReason } from '@shared/providers/providerTurnSettlementContract'
import type { OpenAIResponsesProviderTranscriptHostBinding } from '../providers/openai-responses-provider-transcript'
import type {
  DirectApiMutationPolicyToken,
  DirectApiUserTurnBoundaryToken,
} from '../providers/direct-api/direct-api-user-turn-boundary'
import type { ToolExecutionProvenance } from '@shared/tools/toolExecutionProvenance'
import type { ProviderStructuredToolsCapabilityProjection } from '@shared/providers/providerStructuredToolsCapability'
import type { StructuredToolsRequestClass } from '../providers/protocol/structured-tools-request-intent'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { ProviderImageSidecar } from '../providers/assets/provider-image-sidecar'
import type { ProviderHistorySegment } from '@shared/chat/workbenchMessageProtocol'
import type { ProviderToolInvocationSource } from '@shared/providers/providerToolInvocationSource'
import type { ProviderRequestManifestObserver } from '../providers/protocol/provider-request-manifest-observer'
import type { ProviderContextWindowOverflowEvidence } from '@shared/providers/modelCapabilities'
import type { ShellCommandHostTransportProfile } from '@shared/commands/shellCommandContract'
import type {
  DirectModelExecutionRoute,
  ExecutionRoute,
  ExternalAgentExecutionRoute,
} from '@shared/providers/executionRoute'
import type { ExternalAgentRuntimeConfig } from '@shared/providers/externalAgentRuntimeConfig'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import type { HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import type { ExternalAgentMainWorkspaceBinding } from '../providers/cli/external-agent-workspace-binding'
import type {
  RuntimePromptImage,
  RuntimePromptImageMediaType,
} from '@shared/runtime/context/runtimePromptImage'
import type { ProviderVisionCapability } from '@shared/providers/providerVisionCapability'
import type { HarnessModel } from '@hongbaoshu/harness-core'
import type { ProviderCredentialRouting } from './provider-manager-credential-routing'
import type { ProviderRequestMode } from '@shared/providers/providerRequestMode'

/** 互动澄清 dispatcher：把已脱敏的请求下发 renderer 并 await 结构化结果（数据通道，非授权）。 */
export type ClarificationRequestHandler = (
  request: ClarificationRequest,
  options?: Readonly<{ signal?: AbortSignal }>,
) => Promise<ClarificationResult>

/** @internal Main-process execution result bundle supplied only to a branded native provider. */
export interface HostRuntimeCapabilityExecution {
  readonly request: RuntimeCapabilityExecutionRequest
  readonly result: RuntimeCapabilityExecutionResult
  takeHostExecutionReceipt(): string | null
  takeProviderMediaSidecar?(): ProviderImageSidecar | null
}

/**
 * Typed Host refusal separated from RuntimeCapabilityExecutionResult.
 * `executionStage` preserves whether no target action began or whether the
 * Runtime returned but its Host receipt/result contract failed validation.
 */
export interface HostRuntimeCapabilityRejection {
  readonly kind: 'rejected'
  readonly disposition: 'denied' | 'failed'
  readonly reasonCode: string
  readonly message: string
  readonly retryable: boolean
  readonly executionStage: 'pre_execution' | 'post_execution_validation'
  readonly validationStage?: 'canonical_snapshot' | 'strict_schema'
}

/** @internal Provider intent only; it contains no Host identity or policy facts. */
export interface HostRuntimeCapabilityIntent {
  readonly toolCallId: string
  readonly capabilityId: string
  readonly args: Record<string, unknown>
  /** Durable running Provider turn identity; Host execution rejects its absence. */
  readonly source: ProviderToolInvocationSource
}

/** @internal Provider intent ingress; Host reconstructs identity and all policy fields. */
export type HostRuntimeCapabilityExecutor = (
  intent: HostRuntimeCapabilityIntent,
) => Promise<HostRuntimeCapabilityExecution | HostRuntimeCapabilityRejection | null>

export interface ChatMessageToolCall {
  id: string
  parentCallId?: string
  name: string
  /** null preserves invalid raw arguments; it is never executable input. */
  arguments: Record<string, unknown> | null
  argumentsJson?: string
  status: 'pending' | 'running' | 'completed' | 'failed'
  result?: string
  /** 只给界面看的附带数据；与 result 并排，不进模型载荷。 */
  displayJson?: string
  providerToolCallRef?: ProviderToolCallReference
  executionProvenance?: ToolExecutionProvenance
  providerName?: string
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  images?: RuntimePromptImage[]
  toolCalls?: ChatMessageToolCall[]
  segments?: ProviderHistorySegment[]
}

export type TurnIntent =
  | 'tool_surface_diagnostic'
  | 'command_execute'
  | 'command_gate_probe'
  | 'file_write_create'
  | 'file_edit_modify'
  | 'verification_run'
  | 'package_introspection'
  | 'read_only_command'
  | 'ask_user_question'
  | 'generic_chat'

/** 发送参数 */
export interface ChatParams extends ProviderPromptPayload {
  messages: ChatMessage[]
  rawUserContent?: string
  model?: string
  cwd?: string
  /** @internal Main-process workspace binding; renderer input must not set this field. */
  hostWorkspacePath?: string
  /** @internal Exact WeakSet-issued Main workspace binding for external Agent runtimes. */
  hostWorkspaceBinding?: Readonly<ExternalAgentMainWorkspaceBinding>
  /** @internal Main-authored filesystem authority; stripped before provider dispatch. */
  hostExecutionContext?: ToolExecutionContext
  /** @internal WeakSet-issued immutable Profile snapshot; kept as an exact Main-only reference. */
  hostTurnPermissionState?: Readonly<HbsTurnPermissionState>
  /** @internal Frozen Host scope for local native meta tools; never serialized to a remote API. */
  hostNativeToolExecutionContext?: ToolExecutionContext
  /** @internal Main-resolved shell identity for model-facing command syntax guidance. */
  hostShellCommandTransportProfile?: ShellCommandHostTransportProfile
  /** @internal Main-authored direct-model or external-agent route; renderer input is ignored. */
  hostExecutionRoute?: ExecutionRoute
  /** @internal Main-resolved, route-scoped context capability for this dispatch. */
  hostContextWindowCapability?: Readonly<ContextWindowCapability>
  /** @internal User-selected conversation input budget, snapshotted by Main for this turn. */
  hostInputTokenBudget?: number
  /** @internal One-shot Main estimate, potentially anchored to Provider usage. */
  hostInitialInputTokenEstimate?: number
  /** @internal Main-resolved input modality; Providers project unsupported images on a clone. */
  hostProviderVisionCapability?: ProviderVisionCapability
  /** @internal Main-resolved media subset for Providers with narrower image support. */
  hostProviderImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  /** @internal Main-selected wire output limit; Providers must send this exact ceiling. */
  hostMaxOutputTokens?: number
  /** @internal Main reserve for fixed provider-visible system/tool input during Direct API tool loops. */
  hostToolResultFixedContextReserveTokens?: number
  allowedTools?: string[]
  mcpServerAssets?: McpServerAsset[]
  capabilityEntries?: RuntimeCapabilityEntry[]
  toolSurfaceRoutingTrace?: ToolSurfaceRoutingTrace
  turnIntent?: TurnIntent
  /** @internal Host-authored intent only; it grants no execution authority. */
  requiresStructuredTools?: boolean
  /** @internal WeakSet-branded Main policy for a provider-native text-only turn. */
  hostProviderNativeToolPolicy?: HostProviderNativeToolPolicy
  /** @internal Parent cache/transcript projection identity; requires an issued compaction policy. */
  hostPromptCacheKeySessionId?: string
  /** @internal Bounded class paired with requiresStructuredTools. */
  structuredToolsRequestClass?: StructuredToolsRequestClass
  runtimeContextPolicy?: unknown
  reasoningConfig?: ReasoningRuntimeConfigPayload
  speedTier?: ModelSpeedTier
  disabledMediaRoutes?: readonly import('@shared/tools/mediaRead').MediaReadRoute[]
  astra?: import('@shared/providers/openaiAstra').AstraTurnOptions
  /** 用于取消请求 */
  signal?: AbortSignal
  /** 会话 ID — provider 用于 resume 多轮对话 */
  sessionId?: string
  /** @internal Installed by ProviderManager only for its own branded native provider instance. */
  hostRuntimeCapabilityExecutor?: HostRuntimeCapabilityExecutor
  /** @internal Main-owned durable OpenAI Responses protocol state. */
  hostOpenAIResponsesProviderTranscript?: OpenAIResponsesProviderTranscriptHostBinding
  /** @internal Opaque proof issued only after Main verifies a persisted chat-message source. */
  hostDirectApiUserTurnBoundary?: DirectApiUserTurnBoundaryToken
  /** @internal Main already placed Direct API tool-loop guidance inside the mirrored PromptEnvelope. */
  hostDirectToolLoopGuidanceMirrored?: boolean
  /** @internal Main-authored idempotency boundary for one Direct API user turn. */
  hostDirectToolRequestBoundaryId?: string
  /** @internal Manager-authored policy enforced by the shared Host Dispatcher. */
  hostDirectApiMutationPolicy?: DirectApiMutationPolicyToken
  /** @internal Observe-only callback for exact token-bearing Provider wire components and their labelled estimate. */
  onProviderRequestManifest?: ProviderRequestManifestObserver
  /** 互动澄清 dispatcher（renderer 往返）。缺省时澄清工具 fail-closed 成 unavailable。 */
  clarificationRequestHandler?: ClarificationRequestHandler
  /** Runtime-owned settings; impossible to project onto a Direct Model route by shape. */
  externalAgentConfig?: ExternalAgentRuntimeConfig
}

export type DirectModelChatParams = Omit<
  ChatParams,
  'hostExecutionRoute' | 'externalAgentConfig'
> & {
  hostExecutionRoute: DirectModelExecutionRoute
  externalAgentConfig?: never
}

export type ExternalAgentChatParams = Omit<ChatParams, 'hostExecutionRoute'> & {
  hostExecutionRoute: ExternalAgentExecutionRoute
}

export type RoutedChatParams = DirectModelChatParams | ExternalAgentChatParams

export interface ProviderSessionState {
  provider: string
  backendType?: string
  model?: string
  resumeToken: string
  runtimeHomePath?: string
  runtimeIsolationMode?: 'temporary' | 'session_scoped' | 'native_user_runtime' | 'provider_persistence_disabled'
  runtimeOwnerSessionId?: string
  workspacePath?: string
  systemPromptFingerprint?: string
  updatedAt?: string
}

/** 流式返回的 chunk */
export type ChatChunk =
  | (import('@shared/chat/workbenchMessageProtocol').SamplingAttemptSignal & { content: '' })
  | {
    type: 'text' | 'thinking'
    content: string
  }
  | {
    type: 'done'
    content: ''
    finishReason?: ProviderTurnFinishReason
    outcome?: ProviderTurnOutcome
    retryCheckpointId?: string
  }
  | {
    type: 'metadata'
    content: ''
    meta: ProviderMessageMetadata
  }
  | {
    type: 'provider_activity'
    content: ''
    providerActivity: ProviderActivity
  }
  | {
    type: 'tool_call_delta'
    displayJson?: string
    content: ''
    callId: string
    toolName?: string
    argumentsDelta: string
    providerToolCallRef?: ProviderToolCallReference
  }
  | {
    type: 'tool_call'
    displayJson?: string
    content: ''
    callId: string
    parentCallId?: string
    toolName: string
    arguments: Record<string, unknown> | null
    argumentsJson?: string
    providerToolCallRef?: ProviderToolCallReference
    executionProvenance?: ToolExecutionProvenance
    providerName?: string
  }
  | {
    type: 'tool_result'
    content: ''
    callId: string
    parentCallId?: string
    success: boolean
    result?: unknown
    resultJson?: string
    /** 只给界面看的附带数据；与 resultJson 并排，不参与模型载荷。 */
    displayJson?: string
    error?: string
    providerToolCallRef?: ProviderToolCallReference
    executionProvenance?: ToolExecutionProvenance
    providerName?: string
  }
  | {
    type: 'tool_progress'
    content: ''
    callId: string
    progress: import('@shared/tools/toolCallProgress').ToolCallProgress
    providerToolCallRef?: ProviderToolCallReference
  }
  | {
    type: 'error'
    content: string
    code?: string
    status?: number
    recoveryPolicy?: RuntimeRecoveryPolicy
    modelCapability?: ProviderStructuredToolsCapabilityProjection
    /** Bounded numeric evidence from a confirmed Provider context overflow. */
    contextWindowOverflowEvidence?: ProviderContextWindowOverflowEvidence
  }
  | {
    type: 'runtime_capability_execution'
    content: ''
    request: RuntimeCapabilityExecutionRequest
    result: RuntimeCapabilityExecutionResult
    providerToolCallRef?: ProviderToolCallReference
    /** @internal Main-process one-shot receipt identity. ProviderManager consumes and strips it. */
    hostExecutionReceipt?: string
  }

/** Main-owned Provider runtime. Raw-model Providers do not expose legacy chat dispatch. */
export interface AIProvider {
  readonly name: string
  /** Declares which side owns the complete conversational history. */
  readonly contextHistoryOwnership: 'host_full' | 'provider_thread'
  /** Raw model protocol for Core; this surface never executes Host tools. */
  readonly harnessModel?: HarnessModel
  /** Legacy compatibility dispatch for external Agents and deferred subscription routes only. */
  sendMessage?(params: ChatParams): AsyncGenerator<ChatChunk>
  stop(sessionId?: string): void
  destroy?(): void
  getSessionState?(): ProviderSessionState | null
  restoreSessionState?(state: ProviderSessionState | null): void
}

/** Provider 配置 */
export interface ProviderConfig extends ProviderPromptCacheSettings {
  anthropicThinkingTitles?: boolean
  anthropicResumptionTokens?: number
  localRuntime?: import('@shared/contracts/localRuntime').LocalRuntimeSettings
  localOnly?: boolean
  openaiProtocol?: OpenAIProtocolPreference
  modelProtocols?: Readonly<Record<string, ExplicitModelProtocol>>
  protocolAdapterId?: string | null
  requestMode?: ProviderRequestMode
  provider: string
  /** Main-only sampling-boundary credential selection; never part of a wire config. */
  credentialRouting?: ProviderCredentialRouting
  apiKey?: string
  /** Host-approved local OpenAI-compatible endpoint used without a key; requests carry no credentials. */
  keyless?: true
  /** 预留给显式支持账号登录的 provider；Anthropic 不使用这个字段 */
  authToken?: string
  /** Main-process OAuth record. It must never cross the preload boundary. */
  oauthCredentials?: ProviderOAuthCredentials
  onOauthCredentialsUpdated?: (credentials: ProviderOAuthCredentials) => void
  /** Stable, non-secret principal binding used for durable Provider transcripts. */
  credentialIdentity?: string
  /** Public pool entry used for this API request. */
  apiKeyEntryId?: string
  /** Host-only revocation check repeated on each session request and transport retry. */
  modelPolicyIssue?: () => string | undefined
  /** Provider-owned fetch transport, for example OAuth bearer injection and one 401 replay. */
  providerFetch?: typeof fetch
  baseUrl?: string
  model?: string
  temperature?: number
  topP?: number
  topK?: number
  frequencyPenalty?: number
  presencePenalty?: number
  maxTokens?: number
  /** Explicit JSON request-body target for image send copies; null uses the native endpoint attempt. */
  imageRequestMaxBytes?: number | null
  /** Optional Provider/profile override; Host hard ceilings still apply. */
  providerToolResultBudget?: {
    maxResultBytes?: number
    maxResultsPerTurnBytes?: number
  }
  /** Explicit capability metadata for compatible endpoints without a known profile. */
  contextWindowTokens?: number
  /** Explicit provider-neutral override for custom endpoint/model image input support. */
  modelCapabilityOverrides?: import('@shared/providers/providerModelGovernance').ModelCapabilityOverrides
  /** Read the current saved limits immediately before an admitted request. */
  verificationProbe?: boolean
  liveModelOverrides?: () => import('@shared/providers/providerModelGovernance').ModelCapabilityOverrides
  visionCapabilityOverride?: ProviderVisionCapability
  /** Explicit Host metadata override for strict JSON-schema final outputs. */
  finalOutputJsonSchemaCapabilityOverride?: boolean
  /** Exact accepted image MIME subset; an explicit empty array disables all image bytes. */
  visionMediaTypesOverride?: readonly RuntimePromptImageMediaType[]
  /** Maximum silence between provider stream chunks before the turn fails closed. */
  streamIdleTimeoutMs?: number
  /** Optional per-request server-side logging control on official APIs that honor `store` (e.g. Gemini Developer API). */
  store?: boolean
}
