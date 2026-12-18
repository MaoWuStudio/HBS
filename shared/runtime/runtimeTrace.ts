// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_TRACE_SCHEMA_VERSION = '2026-04-29.runtime-trace.v1' as const

export type RuntimeTraceTarget =
  | 'global-health'
  | 'chat-preflight'
  | 'chat-request'
  | 'capability-execution'
  | 'session-request'

export type RuntimeTracePhase =
  | 'request'
  | 'session'
  | 'persona'
  | 'prompt'
  | 'scope'
  | 'knowledge'
  | 'capability'
  | 'tool'
  | 'context'
  | 'channel'
  | 'model'
  | 'transform'
  | 'finalize'

export type RuntimeTraceSeverity = 'debug' | 'info' | 'warn' | 'error'

export type RuntimeTraceDecision =
  | 'selected'
  | 'included'
  | 'excluded'
  | 'disabled'
  | 'blocked'
  | 'opaque'
  | 'skipped'
  | 'applied'
  | 'failed'

export type RuntimeTraceEventKind =
  | 'request.created'
  | 'session.loaded'
  | 'persona.resolved'
  | 'prompt.compile_started'
  | 'prompt.compiled'
  | 'prompt_modules.resolved'
  | 'scope.filtered'
  | 'knowledge.policy_resolved'
  | 'capabilities.resolved'
  | 'channel.resolved'
  | 'channel.intrinsic_detected'
  | 'channel.adapted'
  | 'tools.registry_loaded'
  | 'tools.policy_filtered'
  | 'tools.exposed'
  | 'tools.disabled'
  | 'tools.opaque_reported'
  | 'tool.call_requested'
  | 'tool.call_blocked'
  | 'tool.call_completed'
  | 'context.budget_estimated'
  | 'context.compression_skipped'
  | 'context.compression_applied'
  | 'text_transform.preflight'
  | 'text_transform.applied'
  | 'model.request_started'
  | 'model.response_completed'
  | 'runtime.finalized'
  | 'runtime.failed'

export type RuntimeChannelKind =
  | 'openai-api'
  | 'anthropic-api'
  | 'deepseek-api'
  | 'claude-code-cli'
  | 'codex-cli'
  | 'local-model'
  | 'unknown'

export type RuntimeCapabilityOwner =
  | 'hongbaoshu-runtime'
  | 'model-protocol'
  | 'channel-intrinsic'
  | 'channel-opaque'

export type RuntimeToolExposureState =
  | 'exposed'
  | 'disabled'
  | 'blocked'
  | 'opaque'
  | 'available'

export interface RuntimeTraceRef {
  kind:
    | 'session'
    | 'chat'
    | 'message'
    | 'persona'
    | 'prompt-module'
    | 'knowledge-pack'
    | 'skill'
    | 'workflow'
    | 'tool'
    | 'capability'
    | 'mcp-server'
    | 'channel'
    | 'model'
    | 'workscene'
    | 'plan'
    | 'trace'
  id: string
  label?: string
}

export interface RuntimeTokenMetrics {
  inputEstimate?: number
  outputReserve?: number
  contextWindow?: number
  headroom?: number
  promptTokens?: number
  cachedTokens?: number
}

export interface RuntimeTraceEvent {
  id: string
  kind: RuntimeTraceEventKind
  phase: RuntimeTracePhase
  timestamp: string
  severity: RuntimeTraceSeverity
  decision?: RuntimeTraceDecision
  reason?: string
  inputRefs?: RuntimeTraceRef[]
  outputRefs?: RuntimeTraceRef[]
  metrics?: RuntimeTokenMetrics & Record<string, number | undefined>
  data?: Record<string, unknown>
}

export interface RuntimePromptSnapshot {
  profileId?: string
  profileName?: string
  resolvedPromptModuleIds: string[]
  resolvedPromptModules?: Array<{
    id: string
    name: string
    source: string
    scope: string
    originPackage?: string
    contentHash?: string
  }>
  unresolvedPromptModuleIds: string[]
  disabledPromptModuleIds: string[]
  filteredPromptModuleIds: string[]
  baseSystemPromptHash?: string
  promptModuleContentHash?: string
  compiledSystemPromptHash?: string
}

export interface RuntimeExposedTool {
  id: string
  label?: string
  owner: RuntimeCapabilityOwner
  source:
    | 'workbench-registry'
    | 'model-protocol'
    | 'channel-builtin'
    | 'mcp-server'
    | 'runtime-policy'
  state: RuntimeToolExposureState
  reason?: string
  opaque?: boolean
}

export interface RuntimeCapabilitySnapshot {
  allowedTools: RuntimeExposedTool[]
  disabledTools: RuntimeExposedTool[]
  opaqueCapabilities: RuntimeExposedTool[]
  modelProtocolCapabilities: string[]
  warnings: string[]
}

export interface RuntimeKnowledgeSnapshot {
  mode: 'tool-discovery' | 'scope-hit' | 'manual-injection' | 'disabled'
  mountedKnowledgePackIds: string[]
  candidateKnowledgePackIds: string[]
  injectedKnowledgePackIds: string[]
  reason?: string
}

export interface RuntimeContextSnapshot {
  strategy: 'active-maintenance' | 'passive-fallback' | 'disabled'
  compressionState: 'not-needed' | 'skipped' | 'applied' | 'failed'
  tokenMetrics: RuntimeTokenMetrics
  summaryRefs: RuntimeTraceRef[]
  checkpointRefs: RuntimeTraceRef[]
}

export interface RuntimeChannelSnapshot {
  channelKind: RuntimeChannelKind
  provider?: string
  model?: string
  adapterVersion?: string
  managedByWorkbench: boolean
  disabledChannelCapabilities: string[]
  opaqueChannelCapabilities: string[]
  warnings: string[]
}

export interface RuntimeTraceSnapshot {
  schemaVersion: typeof RUNTIME_TRACE_SCHEMA_VERSION
  traceId: string
  target: RuntimeTraceTarget
  requestId?: string
  sessionId?: string
  chatId?: string
  createdAt: string
  completedAt?: string
  prompt?: RuntimePromptSnapshot
  capabilities?: RuntimeCapabilitySnapshot
  knowledge?: RuntimeKnowledgeSnapshot
  context?: RuntimeContextSnapshot
  channel?: RuntimeChannelSnapshot
  events: RuntimeTraceEvent[]
}
