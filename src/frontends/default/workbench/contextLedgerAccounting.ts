// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage, SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { RuntimeContextLedger, RuntimeLedgerCompactionCheckpoint } from '@shared/runtime/runtimeContextLedger'
import { resolveProviderVisibleCheckpointProjection } from '@shared/runtime/context/providerVisibleContextAnchor'
import { resolveRuntimeContextWindowCapability } from '@shared/runtime/context/runtimeContextBudget'
import { resolveEffectiveReasoningTier, resolveReasoningCapability } from '@shared/runtime/reasoningRuntime'
import type { BackendType, ModelOption, ThinkingTier } from '@/app/workbenchStoreTypes'
import { estimateChatInputContextBudget } from '@/features/chat/context/chatInputContextBudget'

export interface ReconciledLedgerSegment {
  readonly id: 'memory' | 'system' | 'tools' | 'conversation' | 'results' | 'summary' | 'documents'
  readonly labelKey: string
  readonly value: number
  readonly color: string
  readonly widthPct: number
}

export interface AuthoritativeLedgerBreakdown {
  readonly displayTotalTokens: number
  readonly capacity: number | null
  readonly usagePct: number | null
  readonly triggerRatio: number | undefined
  readonly memoryTokens: number
  readonly systemPromptTokens: number
  readonly toolsTokens: number
  readonly conversationTokens: number
  readonly toolResultTokens: number
  readonly summaryTokens: number
  readonly documentTokens: number
  readonly workspaceInstructionsTokens: number
  readonly segments: readonly ReconciledLedgerSegment[]
  readonly activeSummaryText: string | null
  readonly activeSummaryProjection: 'full' | 'tool_results' | null
  readonly activeSummaryCheckpoint: RuntimeLedgerCompactionCheckpoint | null
}

export function formatLedgerTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  return value >= 1000
    ? `${(value / 1000).toFixed(1).replace(/\.0$/u, '')}k`
    : String(Math.round(value))
}

export function computeAuthoritativeLedgerBreakdown(input: Readonly<{
  messages: readonly ChatMessage[]
  visibleHistoryComplete: boolean
  ledger: RuntimeContextLedger | null
  session: SessionInfo | undefined
  model: ModelOption | undefined
  preferredModel: string
  effectiveBackend: BackendType
  thinkingTier: ThinkingTier
  planMode: boolean
  label: string
}>): AuthoritativeLedgerBreakdown {
  const {
    messages,
    visibleHistoryComplete,
    ledger,
    model,
    preferredModel,
    effectiveBackend,
    thinkingTier,
    planMode,
    label,
  } = input

  const reasoningCapability = resolveReasoningCapability({
    backendType: model?.backendType ?? effectiveBackend,
    provider: model?.provider,
    apiProvider: model?.providerId,
    model: model?.modelId ?? preferredModel,
    modelCapability: model?.reasoningCapability,
    endpointFingerprint: model?.endpointFingerprint,
  })
  const effectiveThinkingTier = resolveEffectiveReasoningTier(thinkingTier, reasoningCapability)

  const estimate = estimateChatInputContextBudget({
    messages,
    draft: '',
    model: model ?? { modelId: preferredModel, backendType: effectiveBackend },
    currentModelId: model?.modelId ?? preferredModel,
    selectedBackendType: effectiveBackend,
    reasoningTier: effectiveThinkingTier,
    toolSurfacePlanMode: planMode,
    visibleHistoryComplete,
    label,
  })

  const localCheckpoint = resolveProviderVisibleCheckpointProjection(messages)
  const sqliteCompaction = ledger?.compaction ?? null
  const sqliteCheckpoints = sqliteCompaction?.checkpoints ?? []
  const latestSqliteCheckpoint = sqliteCheckpoints.at(-1) ?? null

  const memoryTokens = ledger?.projectMemory?.estimatedTokens ?? 0
  const workspaceInstructionsTokens = (ledger?.workspace.folders ?? []).reduce(
    (sum, folder) => sum + (folder.instructions.present ? folder.instructions.estimatedTokens : 0),
    0,
  )
  const pinnedDocumentTokens = ledger?.stats.documentTokens ?? 0
  const fallbackPromptTokens = typeof ledger?.stats.systemPromptTokens === 'number'
    ? ledger.stats.systemPromptTokens
    : (ledger?.stats.promptBlockTokens ?? 0) + (ledger?.stats.promptAppendTokens ?? 0)
  const rawSystemTokensTotal = Math.max(estimate.systemPromptTokens, fallbackPromptTokens)
  const rawSystemNet = memoryTokens > 0 && rawSystemTokensTotal > memoryTokens
    ? rawSystemTokensTotal - memoryTokens
    : rawSystemTokensTotal
  const rawToolsTokens = estimate.liveToolsSchemaTokens
  const rawSummaryTokens = Math.max(
    estimate.compactionSummaryTokens,
    sqliteCompaction?.activeWindow.activeSummaryTokens ?? 0,
  )
  const rawConversationTokens = Math.max(
    estimate.visibleMessageTokens,
    sqliteCompaction?.activeWindow.conversationTokens ?? (messages.length === 0 ? (ledger?.stats.historyTokens ?? 0) : 0),
  )
  const rawToolResultTokens = Math.max(
    estimate.nativeToolResultTokens + estimate.runtimeSyntheticToolResultTokens,
    sqliteCompaction?.activeWindow.toolResultTokens ?? 0,
  )

  const rawSum = memoryTokens
    + rawSystemNet
    + rawToolsTokens
    + rawConversationTokens
    + rawToolResultTokens
    + rawSummaryTokens
    + pinnedDocumentTokens

  const hasLiveEstimate = messages.length > 0 && estimate.estimatedProviderPromptTokens > 0
  const displayTotalTokens = hasLiveEstimate
    ? estimate.estimatedProviderPromptTokens
    : (sqliteCompaction?.activeWindow.providerAnchorTokens ?? Math.max(ledger?.stats.estimatedTotalTokens ?? 0, rawSum))

  const capability = model ? resolveRuntimeContextWindowCapability(model) : null
  const capacity = estimate.contextWindowStatus === 'known'
    ? estimate.contextWindowTokens
    : (sqliteCompaction?.activeWindow.contextWindowTokens
      ?? (capability?.status === 'known' && capability.tokens > 0 ? capability.tokens : null))
  const triggerRatio = capability?.status === 'known' && capability.tokens > 0 && capability.autoCompactTriggerTokens
    ? capability.autoCompactTriggerTokens / capability.tokens
    : undefined

  const rawSegments: Array<{
    id: ReconciledLedgerSegment['id']
    labelKey: string
    raw: number
    color: string
    includeWhenZero?: boolean
  }> = [
    ...(memoryTokens > 0
      ? [{ id: 'memory' as const, labelKey: '记忆', raw: memoryTokens, color: 'var(--text-secondary)' }]
      : []),
    { id: 'system', labelKey: '系统提示', raw: rawSystemNet, color: 'var(--text-tertiary)', includeWhenZero: true },
    { id: 'tools', labelKey: '工具定义', raw: rawToolsTokens, color: 'var(--warning)', includeWhenZero: true },
    { id: 'conversation', labelKey: '会话正文', raw: rawConversationTokens, color: 'var(--accent)', includeWhenZero: true },
    { id: 'results', labelKey: '工具结果', raw: rawToolResultTokens, color: 'var(--success)', includeWhenZero: true },
    { id: 'summary', labelKey: '压缩摘要', raw: rawSummaryTokens, color: 'var(--accent-secondary, #7c3aed)', includeWhenZero: true },
    ...(pinnedDocumentTokens > 0
      ? [{ id: 'documents' as const, labelKey: '工作区资料', raw: pinnedDocumentTokens, color: '#0ea5e9' }]
      : []),
  ]

  // Reconcile segment weights strictly against `displayTotalTokens` using cumulative
  // boundary rounding (matching `buildChatContextBreakdown`), so the visual bar total
  // width always matches the bottom composer ring 1:1.
  const weight = rawSegments.reduce((sum, item) => sum + item.raw, 0)
  const reconciledValues = new Map<ReconciledLedgerSegment['id'], number>()
  if (displayTotalTokens > 0 && weight > 0) {
    let cumulative = 0
    let assigned = 0
    for (const item of rawSegments) {
      cumulative += item.raw
      const boundary = Math.round((cumulative / weight) * displayTotalTokens)
      reconciledValues.set(item.id, Math.max(0, boundary - assigned))
      assigned = boundary
    }
  } else {
    for (const item of rawSegments) {
      reconciledValues.set(item.id, item.raw)
    }
  }

  const totalBarPct = capacity && capacity > 0
    ? Math.min(100, Math.max(0, (displayTotalTokens / capacity) * 100))
    : 0
  const reconciledSum = [...reconciledValues.values()].reduce((sum, value) => sum + value, 0)

  const segments: ReconciledLedgerSegment[] = rawSegments.map((item) => {
    const value = reconciledValues.get(item.id) ?? 0
    const widthPct = capacity && capacity > 0 && reconciledSum > 0
      ? (value / reconciledSum) * totalBarPct
      : 0
    return {
      id: item.id,
      labelKey: item.labelKey,
      value,
      color: item.color,
      widthPct,
    }
  })

  const activeSummaryText = localCheckpoint?.fold.summary ?? latestSqliteCheckpoint?.summary ?? null
  const activeSummaryProjection = localCheckpoint
    ? (localCheckpoint.fold.sourceProjection === 'tool_results' ? 'tool_results' : 'full')
    : (latestSqliteCheckpoint?.sourceProjection ?? null)

  return {
    displayTotalTokens,
    capacity,
    usagePct: capacity && capacity > 0 ? Math.round((displayTotalTokens / capacity) * 100) : null,
    triggerRatio,
    memoryTokens: reconciledValues.get('memory') ?? memoryTokens,
    systemPromptTokens: reconciledValues.get('system') ?? rawSystemNet,
    toolsTokens: reconciledValues.get('tools') ?? rawToolsTokens,
    conversationTokens: reconciledValues.get('conversation') ?? rawConversationTokens,
    toolResultTokens: reconciledValues.get('results') ?? rawToolResultTokens,
    summaryTokens: reconciledValues.get('summary') ?? rawSummaryTokens,
    documentTokens: reconciledValues.get('documents') ?? pinnedDocumentTokens,
    workspaceInstructionsTokens,
    segments,
    activeSummaryText,
    activeSummaryProjection,
    activeSummaryCheckpoint: latestSqliteCheckpoint,
  }
}
