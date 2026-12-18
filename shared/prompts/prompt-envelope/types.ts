// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceTrustLevel } from '../../workspace/workContext'

export type PromptSegmentPlacement =
  | 'static-system'
  | 'policy-system'
  | 'policy-turn-overlay'
  | 'persona-system'
  | 'capability-contract'
  | 'runtime-context'
  | 'compaction-ledger'
  | 'synthetic-protocol'
  | 'recent-transcript'
  | 'user-turn-tail'
  | 'assistant-prefill'
  | 'meta-only'

export type PromptSegmentMutability =
  | 'static'
  | 'profile'
  | 'workspace'
  | 'session'
  | 'turn'

export type CacheAffinity =
  | 'kernel'
  | 'policy'
  | 'persona'
  | 'capability'
  | 'runtime'
  | 'ledger'
  | 'history'
  | 'tail'

export type PromptSegmentVisibility = 'visible' | 'collapsed' | 'hidden'

export type PromptSegmentWorkspaceTrust = 'standard' | WorkspaceTrustLevel

export type PromptSegmentEditRequirement = 'none' | PromptSegmentWorkspaceTrust

export type PromptSegmentOverrideRequirement = PromptSegmentEditRequirement | 'runtime'

export interface PromptSegmentAccessPolicy {
  defaultVisibility: PromptSegmentVisibility
  editableBy: PromptSegmentEditRequirement
  overrideBy: PromptSegmentOverrideRequirement
  runtimeTruthOnly: boolean
  auditedSynthetic: boolean
}

export interface ModelPromptProfile {
  provider: string
  model: string
  reasoningMode: 'native-reasoning-field' | 'hidden-provider' | 'visible-brief-plan' | 'disabled'
  toolMode: 'native-tools' | 'text-protocol' | 'cli-adapter' | 'none'
  supportsSystemMessages: boolean
  supportsAssistantPrefill: boolean
  contextCacheGranularity?: ModelCapabilityProbe['contextCacheGranularity']
  maxContextTokens?: number
}

export interface ModelCapabilityProbe {
  hasNativeReasoningField: boolean
  hasHiddenReasoningTokens: boolean
  acceptsAssistantPrefill: boolean
  acceptsSystemMessages: boolean
  acceptsNativeTools: boolean
  contextCacheGranularity: 'message-block' | 'string-prefix' | 'none'
}

export interface SegmentDependency {
  id: string
  optional?: boolean
  consumes: 'content' | 'hash' | 'handles' | 'meta'
}

export interface SegmentProtocolMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  synthetic?: 'host-protocol' | 'adapter-prefill' | 'compaction-derived'
}

export interface SegmentBody {
  text?: string
  messages?: SegmentProtocolMessage[]
  meta?: Record<string, unknown>
}

export type ResolvedDeps = Record<string, {
  segmentId: string
  contentHash: string
  body?: SegmentBody
  meta?: Record<string, unknown>
}>

export interface SegmentSpec<TContext = unknown> {
  id: string
  placement: PromptSegmentPlacement
  source: string
  priority?: number
  accessPolicy?: Partial<PromptSegmentAccessPolicy>
  requires?: SegmentDependency[]
  enabledWhen?: (probe: ModelCapabilityProbe) => boolean
  tokenBudgetHint?: number
  resolve: (ctx: TContext, deps: ResolvedDeps) => Promise<SegmentBody> | SegmentBody
}

export interface ResolvedSegment {
  id: string
  placement: PromptSegmentPlacement
  source: string
  priority: number
  body: SegmentBody
  contentHash: string
  mutability: PromptSegmentMutability
  cacheAffinity: CacheAffinity
  accessPolicy: PromptSegmentAccessPolicy
  resolvedDependencyHashes: Record<string, string>
  tokenBudgetHint?: number
}

export interface CacheProjectionBlock {
  index: number
  sourceSegments: string[]
  cacheAffinity: CacheAffinity
  hash: string
  cumulativeHash: string
}

export interface CacheProjection {
  blockHashes: CacheProjectionBlock[]
  expectedStableThrough: number
  lastTurnDeltaBlocks: number[]
}

export interface EnvelopeSystemBlock {
  text: string
  sourceSegments: string[]
  cacheAffinity: CacheAffinity
  cacheBreakpoint?: boolean
}

export interface EnvelopeSyntheticProtocolMessage {
  role: 'user' | 'assistant'
  content: string
  sourceSegments: string[]
  synthetic: 'host-protocol' | 'compaction-derived'
}

export interface EnvelopeRecentMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
}

export interface EnvelopePlan {
  systemBlocks: EnvelopeSystemBlock[]
  syntheticProtocolMessages: EnvelopeSyntheticProtocolMessage[]
  recentMessages: EnvelopeRecentMessage[]
  userTurnTail: string
  assistantPrefill?: string
  meta: {
    reasoningChannel?: 'native-field' | 'hidden-provider' | 'visible-brief-plan' | 'none'
    toolMode?: 'native-tools' | 'text-protocol' | 'cli-adapter' | 'none'
    [key: string]: unknown
  }
  cacheProjection: CacheProjection
}

export interface PromptEnvelope {
  version: 1
  requestId: string
  sessionId: string
  modelProfile: ModelPromptProfile
  specs: Array<SegmentSpec<never>>
  resolvedSegments: ResolvedSegment[]
  plan: EnvelopePlan
}

export interface PromptEnvelopeSnapshot {
  version: 1
  requestId: string
  sessionId: string
  modelProfile: ModelPromptProfile
  resolvedSegments: Array<{
    id: string
    placement: PromptSegmentPlacement
    source: string
    priority: number
    contentHash: string
    mutability: PromptSegmentMutability
    cacheAffinity: CacheAffinity
    accessPolicy: PromptSegmentAccessPolicy
    tokenBudgetHint?: number
    resolvedDependencyHashes: Record<string, string>
  }>
  plan: {
    systemBlocks: Array<{
      sourceSegments: string[]
      cacheAffinity: CacheAffinity
      hash: string
      textLength: number
      cacheBreakpoint?: boolean
    }>
    syntheticProtocolMessages: number
    recentMessages: number
    hasUserTurnTail: boolean
    hasAssistantPrefill: boolean
    meta: EnvelopePlan['meta']
    cacheProjection: CacheProjection
  }
  compiledSystemPromptHash: string
}

export type CapabilityDomainId = 'doc' | 'file' | 'plan' | 'runtime' | 'agent' | `mcp:${string}`

export type CapabilityRiskClass = 'read' | 'write' | 'exec' | 'network'

export type CapabilitySchemaSource = 'native-tools' | 'text-protocol' | 'meta-tool:describe_capability'

export interface CapabilityDigestDomain {
  id: CapabilityDomainId
  summary: string
  riskClass: CapabilityRiskClass
  activeToolCount: number
  guardrails?: string[]
}

export interface CapabilityDigest {
  fingerprint: {
    activeDomainCount: number
    digestHash: string
  }
  domains: CapabilityDigestDomain[]
  protocols: {
    schemaSource: CapabilitySchemaSource
    contractDocRef?: string
  }
}

export interface CapabilityDigestProjectionInput {
  domains: CapabilityDigestDomain[]
  protocols: CapabilityDigest['protocols']
}

export interface CapabilityContractDelta {
  addedDomains?: CapabilityDigestDomain[]
  removedDomainIds?: CapabilityDomainId[]
  changedDomains?: CapabilityDigestDomain[]
  protocolsChanged?: CapabilityDigest['protocols']
}

export type CapabilityContractSegment =
  | {
      mode: 'full'
      full: CapabilityDigest
    }
  | {
      mode: 'delta'
      fromDigestHash: string
      digestHash: string
      delta: CapabilityContractDelta
    }
