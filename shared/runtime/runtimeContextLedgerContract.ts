// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCompactionPrompt, RuntimeContextCompactionPolicy, RuntimeContextSourceId } from './runtimeContextPolicy'
import type { ModelTuningOverlay, ModelTuningRoute } from '../prompts/modelTuning'
import type { CacheAffinity, PromptSegmentPlacement } from '../prompts/prompt-envelope/types'
import type { ProjectMemoryState } from '../workspace/projectMemory'

export const RUNTIME_CONTEXT_LEDGER_CHANNEL = 'chat:runtime-context-ledger' as const

export const RUNTIME_CONTEXT_LEDGER_DETAIL_LEVELS = [
  'summary',
  'prompt',
  'documents',
  'plan',
  'tools',
  'full',
] as const

export type RuntimeContextLedgerDetailLevel = typeof RUNTIME_CONTEXT_LEDGER_DETAIL_LEVELS[number]

export interface RendererRuntimeContextLedgerReadRequest {
  readonly sessionId: string
  readonly detailLevel: RuntimeContextLedgerDetailLevel
}

export interface RendererRuntimeCheckpointLedgerReadRequest {
  readonly sessionId: string
  readonly checkpointOnly: true
}

export type RendererRuntimeContextLedgerRequest =
  | RendererRuntimeContextLedgerReadRequest
  | RendererRuntimeCheckpointLedgerReadRequest

export type RendererRuntimeContextLedgerRequestProjection =
  | Readonly<{ ok: true; request: Readonly<RendererRuntimeContextLedgerRequest> }>
  | Readonly<{ ok: false }>

export type PromptSegmentCategory = 'host-policy' | 'model-tuning' | 'persona-preset' | 'prompt-module' | 'user-profile' | 'plugin-hook' | 'capability-surface' | 'extension-role' | 'scene-contract' | 'plugin-context'

export interface PromptSceneSource {
  extensionId: string
  packageId: string
  extensionName: string
  slotId?: string
  sessionProfileId?: string
}

export interface PromptSegmentContent {
  id: string
  title: string
  category: PromptSegmentCategory
  source: string
  content: string
  scene?: PromptSceneSource
}

export interface EffectivePromptSegment extends PromptSegmentContent {
  placement: PromptSegmentPlacement | 'model-step'
  cacheAffinity: CacheAffinity
  enabled: boolean
  estimatedTokens: number
  contentHash: string
  excerpt: string
  matchedRules?: ModelTuningOverlay['matchedRules']
  traits?: string[]
  family?: string | null
  builtinFamilyEnabled?: boolean
}

export const DRAFT_PROMPT_PREVIEW_CHANNEL = 'chat:preview-draft-prompt-context'
export interface DraftPromptContextRequest extends ModelTuningRoute {
  workspacePath?: string | null
  agentProfileId?: string
  sessionProfileId?: string
  envelopeMode?: 'collab' | 'autonomous' | 'bare'
  extensionId?: string
  slotId?: string
  appId?: string
}
export interface DraftPromptContextPreview {
  route: RuntimeContextLedger['route']
  modelTuning: ModelTuningOverlay
  scene?: PromptSceneSource & { selectedMcpServerIds: string[] }
  effectivePromptSegments: EffectivePromptSegment[]
  estimatedSystemPromptTokens: number
  /** Blocks whose exact input needs a future turn binding. */
  pendingPromptBlockIds: string[]
  diagnostics: Array<{ source: string; message: string }>
}

export interface RuntimeLedgerPromptBlock {
  id: string
  title: string
  source: string
  scope: string
  tags: string[]
  tokenBudgetHint?: number
  contentHash?: string
  estimatedTokens: number
  excerpt: string
}

export interface RuntimeLedgerChatDispatchPromptMirrorBlock {
  id: string
  source: string
  placement: string
  cacheProjection: string
  effectiveMutability: string
  effectiveCacheAffinity: string
  stableCacheEligible: boolean
  present: boolean
  textLength: number | null
  contentHash: string | null
}

export interface RuntimeLedgerChatDispatchPromptMirror {
  schemaVersion: string
  source: 'chat-dispatch-system-prompt'
  compiledSystemPromptHash: string
  compiledSystemPromptLength: number
  blockCount: number
  cacheProjection?: {
    expectedStableThrough: number
    lastTurnDeltaBlocks: number[]
    blockHashes: Array<{
      index: number
      sourceSegments: string[]
      cacheAffinity: string
      hash: string
      cumulativeHash: string
    }>
  }
  blocks: RuntimeLedgerChatDispatchPromptMirrorBlock[]
}

export interface RuntimeLedgerProviderTurnSettlementEvent {
  kind: string
  sourceChunkType: string
  toolFactAuthority: string
  canCreateHbsToolFact: boolean
  textLength?: number
  contentHash?: string
  toolName?: string
  runtimeStatus?: string
}

export interface RuntimeLedgerProviderTurnSettlementProjection {
  schemaVersion: string
  source: 'provider-turn-settlement'
  settlement: {
    finishReason: string | null
    continuationState: string
    hasHbsToolFacts: boolean
    hasExternalProviderClaims: boolean
  }
  eventCount: number
  events: RuntimeLedgerProviderTurnSettlementEvent[]
}

export interface RuntimeLedgerDocumentEntry {
  path: string
  title: string
  excerpt: string
  source: string
  missing?: boolean
  readError?: string
}

export interface RuntimeLedgerContextSource {
  id: RuntimeContextSourceId
  enabled: boolean
  priority: number
  tokenBudget: number
  reason?: string
}

export interface ProviderToolDeclarationSnapshot {
  protocol: string
  tools: Array<{ name: string; logicalName?: string; type?: string }>
}

export interface RuntimeLedgerToolsSnapshot {
  requestSnapshot?: { tools: Array<{ name: string; revision: string }>; providerDeclaration?: ProviderToolDeclarationSnapshot } | null
  allowedTools: string[]
  compiledSurface: {
    schemaVersion: string
    source: string
    toolsSourceEnabled: boolean
    visible: number
    executable: number
    visibleToolNames: string[]
    executableToolNames: string[]
  }
  commandSurface: {
    schemaVersion: string
    generatedAt: string
    states: Record<string, number>
    visible: number
    executable: number
    items: Array<{
      capabilityId: string
      capabilityName: string
      commandState: string
      risk: string
      scopeSummary: string
      reason: string
    }>
  } | null
  toolScopes: Array<{ id: string; label: string; toolNames: string[]; status: string }>
  mcpServers: Array<{ id: string; name: string; transport: string; enabled: boolean }>
  capabilitySummary: {
    total: number
    availability: { ready: number; unavailable: number }
    risk: Record<string, number>
  }
  capabilities: Array<{
    id: string
    name: string
    kind: string
    risk: string
    policyState: string
    enabled: boolean
    mounted: boolean
    source: string
    auditState: string
    reason: string
  }>
  channels: Array<{
    id: string
    label: string
    kind: string
    status: string
    backendType: string
    apiProvider: string | null
    defaultModel: string | null
    modelCount: number
  }>
}

export interface RuntimeLedgerProjectMemory extends ProjectMemoryState {
  source: 'project-memory'
  requestKind?: 'answer' | 'compaction'
  turnId: string
  requestId?: string
  estimatedTokens: number
  originalAvailable: boolean
}

export interface RuntimeLedgerWorkspaceFolderInstructions {
  present: boolean
  fileName?: string
  mode?: 'inline' | 'index'
  totalLines?: number
  estimatedTokens: number
  budgetTokens: number
  excerpt?: string
  content?: string
}

export interface RuntimeLedgerWorkspaceFolder {
  path: string
  name: string
  instructions: RuntimeLedgerWorkspaceFolderInstructions
}

export interface RuntimeLedgerSessionLineage {
  parentSessionId: string | null
  branchedFromMessageId: string | null
  branchBoundarySequence: number | null
}

export interface RuntimeLedgerCompactionCheckpoint {
  id: string
  ordinal: number
  createdAt: string
  trigger: 'manual' | 'automatic'
  sourceProjection: 'full' | 'tool_results'
  summary: string
  summaryTokens: number
  startSequence: number
  endSequence: number
  visibleMessageCount: number
  firstVisibleMessageId: string | null
  lastVisibleMessageId: string | null
  estimatedTokensBefore: number | null
  estimatedTokensAfter: number | null
  inherited: boolean
}

export interface RuntimeLedgerActiveToolCallRef {
  messageId: string
  callId: string
  name: string
  hasResult: boolean
}

export interface RuntimeLedgerActiveHistoryWindow {
  afterSequence: number
  visibleMessageCount: number
  firstVisibleMessageId: string | null
  lastVisibleMessageId: string | null
  conversationTokens: number
  toolResultTokens: number
  activeSummaryTokens: number
  providerAnchorTokens: number | null
  contextWindowTokens: number | null
  activeToolCalls: RuntimeLedgerActiveToolCallRef[]
}

export interface RuntimeLedgerCompactionOverview {
  checkpoints: RuntimeLedgerCompactionCheckpoint[]
  activeWindow: RuntimeLedgerActiveHistoryWindow
}

export interface RuntimeContextLedger {
  projectMemory?: RuntimeLedgerProjectMemory | null
  lineage?: RuntimeLedgerSessionLineage | null
  compaction?: RuntimeLedgerCompactionOverview | null
  version: number
  detailLevel: RuntimeContextLedgerDetailLevel
  generatedAt: string
  session: { id: string; title: string; messageCount: number }
  workspace: { path: string | null; folders?: RuntimeLedgerWorkspaceFolder[] }
  route: {
    backendType: string | null
    apiProvider: string | null
    model: string | null
  }
  contextPolicy: {
    profileId: string | null
    profileName: string | null
    scope: 'profile' | 'session'
    globalTokenBudget: number
    compactionPrompt?: RuntimeCompactionPrompt
    compaction?: RuntimeContextCompactionPolicy
    activeSources: RuntimeLedgerContextSource[]
    sources: RuntimeLedgerContextSource[]
    updatedAt: string | null
  }
  stats: {
    estimatedTotalTokens: number
    systemPromptTokens?: number
    contextScopeTokens: number
    promptAppendTokens: number
    promptBlockTokens: number
    documentTokens: number
    historyTokens: number
    historyImages?: { imageCount: number; byteLength: number }
    historyMessages: number
  }
  prompt: {
    profileId: string | null
    profileName: string | null
    libraryAccessEnabled: boolean
    resolvedPromptModuleIds: string[]
    skippedPromptModuleIds?: string[]
    unresolvedPromptModuleIds: string[]
    disabledPromptModuleIds: string[]
    hashes: Record<string, string | null> | null
    segmentBasis?: 'sampled' | 'configuration'
    promptModuleReadErrors?: Array<{ id: string; scope: string; message: string }>
    effectivePromptSegments?: EffectivePromptSegment[]
    blocks: RuntimeLedgerPromptBlock[]
    chatDispatchSystemPromptMirror: RuntimeLedgerChatDispatchPromptMirror | null
    providerTurnSettlementProjection: RuntimeLedgerProviderTurnSettlementProjection | null
  }
  documents: {
    manifestPath: string | null
    pinned: RuntimeLedgerDocumentEntry[]
    excluded: string[]
  }
  plan: {
    includedInContextScope: boolean
    assignedPlanId: string | null
    assignedStepId: string | null
    sessionPlan: { id: string | null; title: string; status: string; stepCount: number } | null
    globalPlan: { id: string | null; title: string; status: string; stepCount: number } | null
    scope: Record<string, unknown> | null
  }
  tools: RuntimeLedgerToolsSnapshot
}

export interface RuntimeCheckpointLedgerSnapshot {
  version: number
  id: string
  sessionId: string
  status: string
  createdAt: string
  updatedAt: string
  workspacePath: string
  backendType: string
  apiProvider: string
  model: string
  historyMessageCount: number
  retainedMessageCount: number
  estimatedInputTokens: number
  estimatedRetainedTokens: number
  compactionSegmentIds: string[]
  supersedesCheckpointIds: string[]
  supersededByCheckpointId: string
  recoverySourceCheckpointId: string
  recoveryPromptInjectedAt: string
  currentUserPreview: string
  responsePreview: string
  errorMessage: string
  reason: string
}

export interface RuntimeCheckpointLedger {
  version: number
  generatedAt: string
  runtimeCheckpoint: RuntimeCheckpointLedgerSnapshot | null
}

export const RUNTIME_CONTEXT_LEDGER_LIMITS = Object.freeze({
  sessionIdBytes: 512,
  stringBytes: Number.MAX_SAFE_INTEGER,
  arrayItems: Number.MAX_SAFE_INTEGER,
  recordKeys: Number.MAX_SAFE_INTEGER,
  jsonDepth: Number.MAX_SAFE_INTEGER,
})
