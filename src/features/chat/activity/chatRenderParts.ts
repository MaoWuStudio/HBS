// SPDX-License-Identifier: MPL-2.0
import type {
  ChatMessage,
  ContentSegment,
  ContextCompactionFold,
  ReasoningSummaryFold,
  ToolCall as ToolCallType,
} from '@shared/chat/workbenchMessageProtocol'
import {
  normalizeProviderToolResultOptimizationMetadata,
  type ProviderToolResultOptimizationMetadata,
} from '@shared/providers/messageMetadata'
import {
  getRuntimeCapabilityChainItems,
  isRuntimeCapabilityTraceMessage,
  type RuntimeCapabilityChainItem,
} from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import {
  getWorkflowChatStatusItems,
  type WorkflowChatStatusItem,
} from '@/features/chat/activity/workflowChatProjection'
import { PLAN_NATIVE_TOOL_NAMES } from '@shared/plans/planToolContract'
import {
  providerToolCallIdentityKey,
  validateProviderToolCallReference,
} from '@shared/providers/providerToolCallReference'
import { indexUniqueProviderToolCalls } from './providerToolCallIdentityIndex'
import type { ProviderActivity } from '@shared/providers/providerActivity'
import { readMessageProviderActivities, readProviderIncompletePresentation, type ProviderIncompletePresentation } from './providerActivityPresentation'

export const PLAN_TOOL_NAMES = new Set<string>(PLAN_NATIVE_TOOL_NAMES)

export type TurnErrorSummary = {
  source: 'bridge'
  code: string
  message: string
  occurredAt: number
  recoveryPolicy?: unknown
  messageId?: string
  hasCompletedToolSteps?: boolean
  retryCheckpointId?: string
  retryError?: string
  continuationUnavailable?: boolean
}

export type ActivityTimelineItem =
  | { type: 'thinking'; key: string; content: string; inline: boolean }
  | { type: 'tool-call'; key: string; toolCall: ToolCallType }
  | { type: 'tool-group'; key: string; toolCalls: ToolCallType[] }
  | { type: 'plan-tool-chain'; key: string; toolCalls: ToolCallType[] }
  | { type: 'runtime-capability-chain'; key: string; items: RuntimeCapabilityChainItem[] }
  | { type: 'provider_activity'; key: string; activity: ProviderActivity }
  // 执行中发生的压缩并进当前活动段；用户手动压缩仍是下面那个独立的 context-compaction-fold。
  | { type: 'context-compaction'; key: string; fold: ContextCompactionFold }

export type ChatRenderPart =
  | { type: 'text'; key: string; content: string }
  | ActivityTimelineItem
  | { type: 'activity-timeline'; key: string; items: ActivityTimelineItem[] }
  | { type: 'workflow-status-chain'; key: string; items: WorkflowChatStatusItem[] }
  | { type: 'reasoning-summary-fold'; key: string; fold: ReasoningSummaryFold }
  | { type: 'context-compaction-fold'; key: string; fold: ContextCompactionFold }
  | { type: 'tool-result-optimization-fold'; key: string; optimization: ProviderToolResultOptimizationMetadata }
  | { type: 'turn-error'; key: string; error: TurnErrorSummary }
  | { type: 'provider-incomplete'; key: string; incomplete: ProviderIncompletePresentation }

const chatRenderPartsCache = new WeakMap<ChatMessage, ChatRenderPart[]>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function getRecordString(record: Record<string, unknown> | null | undefined, key: string): string | undefined {
  const value = record?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function getRecordStringArray(record: Record<string, unknown> | null | undefined, key: string): string[] {
  const value = record?.[key]
  return Array.isArray(value)
    ? value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : []
}

function getRecordNumber(record: Record<string, unknown> | null | undefined, key: string): number | undefined {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function getTurnErrorSummary(message: ChatMessage): TurnErrorSummary | null {
  const turnError = isRecord(message.meta?.turnError) ? message.meta.turnError : null
  if (!turnError) {
    return null
  }
  const source = turnError.source === undefined ? 'bridge' : getRecordString(turnError, 'source')
  const code = getRecordString(turnError, 'code')
  const errorMessage = getRecordString(turnError, 'message')
  const occurredAt = turnError.occurredAt === undefined
    ? (typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? message.timestamp : 0)
    : getRecordNumber(turnError, 'occurredAt')
  if (source !== 'bridge' || !code || !errorMessage || occurredAt === undefined) {
    return null
  }
  const retryCheckpointId = getRecordString(message.meta, 'retryCheckpointId')
  const continuation = isRecord(message.meta?.continuation) && message.meta.continuation.status === 'failed'
    ? message.meta.continuation
    : null
  const continuationErrorMessage = getRecordString(continuation, 'errorMessage')
  const retryError = continuationErrorMessage && continuationErrorMessage !== errorMessage
    ? continuationErrorMessage
    : undefined
  const continuationUnavailable = code === 'chat_continuation_unavailable'
    || getRecordString(continuation, 'errorCode') === 'chat_continuation_unavailable'
  return {
    source,
    code,
    message: errorMessage,
    occurredAt,
    messageId: message.id,
    ...(message.meta?.hasCompletedToolSteps || message.toolCalls?.some(call => call.status === 'completed') ? { hasCompletedToolSteps: true } : {}),
    ...(retryCheckpointId ? { retryCheckpointId } : {}),
    ...(retryError ? { retryError } : {}),
    ...(continuationUnavailable ? { continuationUnavailable: true } : {}),
    ...('recoveryPolicy' in turnError && turnError.recoveryPolicy !== undefined
      ? { recoveryPolicy: turnError.recoveryPolicy }
      : {}),
  }
}

function firstRecordString(record: Record<string, unknown> | null | undefined, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = getRecordString(record, key)
    if (value) {
      return value
    }
  }
  return undefined
}

function firstRecordStringArray(record: Record<string, unknown> | null | undefined, keys: string[]): string[] {
  for (const key of keys) {
    const values = getRecordStringArray(record, key)
    if (values.length > 0) {
      return values
    }
  }
  return []
}

function foldSourceRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function normalizeFoldRefs(record: Record<string, unknown>): string[] {
  return firstRecordStringArray(record, ['refs', 'references', 'ledgerRefs', 'segmentRefs'])
}

function normalizeReasoningSummaryFold(value: unknown): ReasoningSummaryFold | null {
  const record = foldSourceRecord(value)
  if (!record) {
    return null
  }

  const fold: ReasoningSummaryFold = {
    id: firstRecordString(record, ['id', 'eventId']),
    title: firstRecordString(record, ['title', 'label']),
    summary: firstRecordString(record, ['summary', 'headline', 'content']),
    decisionBasis: firstRecordStringArray(record, ['decisionBasis', 'decisions', 'reasons', 'basis']),
    assumptions: firstRecordStringArray(record, ['assumptions']),
    risks: firstRecordStringArray(record, ['risks']),
    nextSteps: firstRecordStringArray(record, ['nextSteps', 'nextActions']),
    evidence: firstRecordStringArray(record, ['evidence']),
    refs: normalizeFoldRefs(record),
    source: firstRecordString(record, ['source']),
    createdAt: firstRecordString(record, ['createdAt', 'timestamp']),
  }

  const hasContent = Boolean(
    fold.title
    || fold.summary
    || fold.decisionBasis?.length
    || fold.assumptions?.length
    || fold.risks?.length
    || fold.nextSteps?.length
    || fold.evidence?.length,
  )
  return hasContent ? fold : null
}

function structuredStringArray(record: Record<string, unknown> | null, key: string): string[] {
  return getRecordStringArray(record, key)
}

function deriveContextRetainedLabels(structured: Record<string, unknown> | null): string[] {
  if (!structured) {
    return []
  }
  const labels: string[] = []
  const push = (label: string, present: boolean) => {
    if (present && !labels.includes(label)) {
      labels.push(label)
    }
  }
  push('目标', Boolean(getRecordString(structured, 'taskGoal')))
  push('当前状态', Boolean(getRecordString(structured, 'currentState')))
  push('已完成事项', structuredStringArray(structured, 'completed').length > 0)
  push('决策依据', structuredStringArray(structured, 'decisions').length > 0)
  push('约束', structuredStringArray(structured, 'constraints').length > 0)
  push('待办', structuredStringArray(structured, 'openTasks').length > 0 || structuredStringArray(structured, 'runtimeTodos').length > 0)
  push('风险', structuredStringArray(structured, 'risks').length > 0)
  push('文件', structuredStringArray(structured, 'files').length > 0 || structuredStringArray(structured, 'activeFiles').length > 0)
  return labels
}

function normalizeContextCompactionFold(value: unknown): ContextCompactionFold | null {
  const record = foldSourceRecord(value)
  if (!record) {
    return null
  }

  const structured = foldSourceRecord(record.structured)
  const tokenStats = foldSourceRecord(record.tokenStats)
  const stats = foldSourceRecord(record.stats)
  const retained = firstRecordStringArray(record, ['retained', 'preserved', 'kept'])
  const recoveryPoints = firstRecordStringArray(record, ['recoveryPoints', 'restorePoints', 'handoffNotes', 'continuityAnchors'])
  const explicitNextSteps = firstRecordStringArray(record, ['nextSteps', 'nextActions'])
  const nextSteps = explicitNextSteps.length > 0
    ? explicitNextSteps
    : structuredStringArray(structured, 'nextActions')

  const fold: ContextCompactionFold = {
    id: firstRecordString(record, ['id', 'eventId']),
    segmentId: firstRecordString(record, ['segmentId', 'id']),
    title: firstRecordString(record, ['title', 'label']),
    summary: firstRecordString(record, ['summary', 'headline', 'content']),
    retained: retained.length > 0 ? retained : deriveContextRetainedLabels(structured),
    omitted: firstRecordStringArray(record, ['omitted', 'dropped', 'discarded', 'omittedTypes']),
    recoveryPoints: recoveryPoints.length > 0
      ? recoveryPoints
      : [
          ...structuredStringArray(structured, 'handoffNotes'),
          ...structuredStringArray(structured, 'continuityAnchors'),
          ...structuredStringArray(structured, 'restoreActions'),
        ],
    decisions: firstRecordStringArray(record, ['decisions'])
      .concat(structuredStringArray(structured, 'decisions'))
      .slice(0, 8),
    risks: firstRecordStringArray(record, ['risks'])
      .concat(structuredStringArray(structured, 'risks'))
      .slice(0, 8),
    nextSteps: nextSteps.slice(0, 8),
    files: firstRecordStringArray(record, ['files'])
      .concat(structuredStringArray(structured, 'files'))
      .slice(0, 8),
    refs: normalizeFoldRefs(record),
    channel: firstRecordString(record, ['channel']),
    trigger: firstRecordString(record, ['trigger']),
    createdAt: firstRecordString(record, ['createdAt', 'timestamp']),
    sourceMessageCount: getRecordNumber(record, 'sourceMessageCount') ?? getRecordNumber(stats, 'sourceMessageCount'),
    retainedMessageCount: getRecordNumber(record, 'retainedMessageCount') ?? getRecordNumber(stats, 'retainedMessageCount'),
    sourceTokens: getRecordNumber(record, 'sourceTokens') ?? getRecordNumber(tokenStats, 'sourceTokens'),
    summaryTokens: getRecordNumber(record, 'summaryTokens') ?? getRecordNumber(tokenStats, 'summaryTokens'),
    replacementTokens: getRecordNumber(record, 'replacementTokens') ?? getRecordNumber(tokenStats, 'replacementTokens'),
    savedTokens: getRecordNumber(record, 'savedTokens') ?? getRecordNumber(tokenStats, 'savedTokens'),
    durationMs: getRecordNumber(record, 'durationMs'),
  }

  const hasContent = Boolean(
    fold.title
    || fold.summary
    || fold.retained?.length
    || fold.omitted?.length
    || fold.recoveryPoints?.length
    || fold.decisions?.length
    || fold.risks?.length
    || fold.nextSteps?.length
    || fold.sourceMessageCount !== undefined
    || fold.retainedMessageCount !== undefined
    || fold.sourceTokens !== undefined
    || fold.summaryTokens !== undefined
    || fold.replacementTokens !== undefined
    || fold.savedTokens !== undefined
    || fold.durationMs !== undefined,
  )
  return hasContent ? fold : null
}

function appendReasoningSummaryFoldPart(
  parts: ChatRenderPart[],
  fold: ReasoningSummaryFold | null,
  key: string,
) {
  if (!fold) {
    return
  }
  parts.push({ type: 'reasoning-summary-fold', key, fold })
}

/**
 * 压缩短行怎么显示：只有能确认是执行过程中自动发生的，才并进当前活动段当一条子行；
 * 用户手动发起、旧记录里分不出发起者的 `manual`、以及缺失/未知来源，一律保守地独立成块。
 */
export function classifyCompactionPresentation(fold: ContextCompactionFold): 'activity' | 'standalone' {
  switch (fold.trigger) {
    case 'manual_agent':
    case 'auto_budget':
    case 'overflow_retry':
    case 'phase_boundary':
      return 'activity'
    default:
      return 'standalone'
  }
}

function appendContextCompactionFoldPart(
  parts: ChatRenderPart[],
  fold: ContextCompactionFold | null,
  key: string,
) {
  if (!fold) {
    return
  }
  parts.push(classifyCompactionPresentation(fold) === 'activity'
    ? { type: 'context-compaction', key, fold }
    : { type: 'context-compaction-fold', key, fold })
}

function normalizeFoldList<T>(
  meta: unknown,
  singularKeys: string[],
  pluralKeys: string[],
  normalize: (value: unknown) => T | null,
): T[] {
  const record = isRecord(meta) ? meta : null
  if (!record) {
    return []
  }

  const folds: T[] = []
  for (const key of singularKeys) {
    const fold = normalize(record[key])
    if (fold) {
      folds.push(fold)
    }
  }
  for (const key of pluralKeys) {
    const value = record[key]
    if (Array.isArray(value)) {
      for (const item of value) {
        const fold = normalize(item)
        if (fold) {
          folds.push(fold)
        }
      }
    }
  }
  return folds
}

function getReasoningSummaryFolds(message: ChatMessage): ReasoningSummaryFold[] {
  return normalizeFoldList(
    message.meta,
    ['reasoningSummaryFold', 'reasoningSummary'],
    ['reasoningSummaryFolds', 'reasoningSummaries'],
    normalizeReasoningSummaryFold,
  )
}

function getContextCompactionFolds(message: ChatMessage): ContextCompactionFold[] {
  const folds = normalizeFoldList(
    message.meta,
    ['contextCompactionFold', 'contextCompaction'],
    ['contextCompactionFolds', 'contextCompactions'],
    normalizeContextCompactionFold,
  )
  const deduped: ContextCompactionFold[] = []
  const indexByIdentity = new Map<string, number>()
  for (const fold of folds) {
    const identity = contextCompactionFoldIdentity(fold)
    if (!identity) {
      deduped.push(fold)
      continue
    }
    const existingIndex = indexByIdentity.get(identity)
    if (existingIndex === undefined) {
      indexByIdentity.set(identity, deduped.length)
      deduped.push(fold)
    } else {
      deduped[existingIndex] = fold
    }
  }
  return deduped
}

function contextCompactionFoldIdentity(fold: ContextCompactionFold): string | undefined {
  const segmentId = fold.segmentId?.trim()
  if (segmentId) return segmentId
  const id = fold.id?.trim()
  return id || undefined
}

function getProviderToolResultOptimization(
  message: ChatMessage,
): ProviderToolResultOptimizationMetadata | undefined {
  return normalizeProviderToolResultOptimizationMetadata(
    message.meta?.providerToolResultOptimization,
  )
}

function appendProviderToolResultOptimizationPart(
  parts: ChatRenderPart[],
  optimization: ProviderToolResultOptimizationMetadata | undefined,
) {
  if (!optimization) {
    return
  }
  parts.push({
    type: 'tool-result-optimization-fold',
    key: 'provider-tool-result-optimization',
    optimization,
  })
}

export function isPlanToolCall(toolCall: ToolCallType): boolean {
  return PLAN_TOOL_NAMES.has(toolCall.name)
}

function appendGroupedToolParts(
  parts: ChatRenderPart[],
  toolCalls: ToolCallType[],
  keyPrefix: string,
) {
  if (toolCalls.length === 0) {
    return
  }

  // 单个工具单独显示（带友好工具名），≥2 个相邻工具合并为 "已运行 N 条命令"。
  // 相邻的多次工具调用合并为一行。
  if (toolCalls.length === 1) {
    parts.push({
      type: 'tool-call',
      key: `${keyPrefix}-tool-${toolCalls[0].id}`,
      toolCall: toolCalls[0],
    })
    return
  }

  parts.push({
    type: 'tool-group',
    key: `${keyPrefix}-tool-group-${toolCalls[0].id}`,
    toolCalls: [...toolCalls],
  })
}

function appendRuntimeCapabilityChainPart(
  parts: ChatRenderPart[],
  items: RuntimeCapabilityChainItem[],
  keyPrefix: string,
) {
  if (items.length === 0) {
    return
  }

  parts.push({
    type: 'runtime-capability-chain',
    key: `${keyPrefix}-runtime-chain-${items[0].id}`,
    items: [...items],
  })
}

function isActivityTimelineItem(part: ChatRenderPart): part is ActivityTimelineItem {
  return part.type === 'thinking'
    || part.type === 'tool-call'
    || part.type === 'tool-group'
    || part.type === 'plan-tool-chain'
    || part.type === 'runtime-capability-chain'
    || part.type === 'provider_activity'
    || part.type === 'context-compaction'
}

function isTimelineThinkingItem(part: ActivityTimelineItem): boolean {
  return part.type === 'thinking'
}

function hasReadableThinkingContent(content: string): boolean {
  const trimmed = content.trim()
  return trimmed.length > 0 && /[\p{L}\p{N}]/u.test(trimmed)
}

function compactMixedActivityTimelineParts(parts: ChatRenderPart[]): ChatRenderPart[] {
  const compacted: ChatRenderPart[] = []
  let run: ActivityTimelineItem[] = []

  const flushRun = () => {
    if (run.length === 0) {
      return
    }

    if (!run.some(isTimelineThinkingItem)) {
      compacted.push(...run)
      run = []
      return
    }

    compacted.push({
      type: 'activity-timeline',
      key: `activity-timeline-${run[0].key}`,
      items: [...run],
    })
    run = []
  }

  for (const part of parts) {
    if (isActivityTimelineItem(part)) {
      run.push(part)
      continue
    }
    flushRun()
    compacted.push(part)
  }
  flushRun()

  return compacted
}

function compactActivityTimelineParts(parts: ChatRenderPart[]): ChatRenderPart[] {
  return compactMixedActivityTimelineParts(parts)
}

function buildSegmentRenderParts(
  segments: ContentSegment[],
  toolCalls: ToolCallType[],
  runtimeCapabilityItems: RuntimeCapabilityChainItem[] = [],
  providerActivities: readonly ProviderActivity[] = [],
): ChatRenderPart[] {
  const parts: ChatRenderPart[] = []
  const toolCallMap = indexUniqueProviderToolCalls(toolCalls)
  const toolCallsByRawId = new Map<string, ToolCallType[]>()
  for (const toolCall of toolCalls) {
    const matches = toolCallsByRawId.get(toolCall.id) ?? []
    matches.push(toolCall)
    toolCallsByRawId.set(toolCall.id, matches)
  }
  const runtimeItemMap = new Map(runtimeCapabilityItems.map((item) => [item.id, item]))
  const providerActivityMap = new Map(providerActivities.map((activity) => [activity.id, activity]))
  const renderedActivityIds = new Set<string>()
  let toolRun: ToolCallType[] = []
  let toolRunStart = 0
  let runtimeRun: RuntimeCapabilityChainItem[] = []
  let runtimeRunStart = 0

  const flushTools = () => {
    if (toolRun.length === 0) return
    appendGroupedToolParts(parts, toolRun, `segment-${toolRunStart}`)
    toolRun = []
  }
  const flushRuntime = () => {
    if (runtimeRun.length === 0) return
    appendRuntimeCapabilityChainPart(parts, runtimeRun, `segment-${runtimeRunStart}`)
    runtimeRun = []
  }

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]
    if (segment.type === 'provider_activity') {
      const activity = providerActivityMap.get(segment.activityId)
      if (!activity || renderedActivityIds.has(activity.id)) continue
      flushTools()
      flushRuntime()
      renderedActivityIds.add(activity.id)
      parts.push({ type: 'provider_activity', key: `provider-activity-${activity.id}`, activity })
      continue
    }
    if (segment.type === 'reasoning-summary') {
      flushTools()
      flushRuntime()
      appendReasoningSummaryFoldPart(
        parts,
        normalizeReasoningSummaryFold(segment.fold),
        `segment-reasoning-summary-${index}`,
      )
      continue
    }

    if (segment.type === 'context-compaction') {
      flushTools()
      flushRuntime()
      appendContextCompactionFoldPart(
        parts,
        normalizeContextCompactionFold(segment.fold),
        `segment-context-compaction-${index}`,
      )
      continue
    }

    if (segment.type === 'tool') {
      flushRuntime()
      const referenceValidation = validateProviderToolCallReference(
        segment.providerToolCallRef,
        {
          fieldPresent: Object.prototype.hasOwnProperty.call(
            segment,
            'providerToolCallRef',
          ),
          toolCallId: segment.toolCallId,
        },
      )
      if (referenceValidation.status === 'invalid') continue
      const providerToolCallRef = referenceValidation.status === 'valid'
        ? referenceValidation.reference
        : undefined
      const toolCallIdentity = providerToolCallIdentityKey(
        segment.toolCallId,
        providerToolCallRef,
      )
      const legacyCandidates = toolCallsByRawId.get(segment.toolCallId) ?? []
      const toolCall = toolCallMap.get(toolCallIdentity)
        ?? (referenceValidation.status === 'absent' && legacyCandidates.length === 1
          ? legacyCandidates[0]
          : undefined)
      if (!toolCall) {
        continue
      }

      // 早期实现会在这里 `continue` 把 plan 工具从 segments 流里剥出来，
      // 让它们集中显示在顶部 plan-tool-chain 卡片里——但这会把模型真实的
      // "思考 → 调用 → 思考"时序压扁。现在 plan 工具也跟着 segments 时序
      // 累积，buildAssistantRenderParts 会在 legacy（无 segments）路径
      // 才额外拼一份 plan-tool-chain 顶部块。
      if (toolRun.length === 0) {
        toolRunStart = index
      }
      toolRun.push(toolCall)
      continue
    }

    if (segment.type === 'runtime-capability') {
      flushTools()
      const item = runtimeItemMap.get(segment.itemId)
      if (!item) {
        continue
      }
      if (runtimeRun.length === 0) {
        runtimeRunStart = index
      }
      runtimeRun.push(item)
      continue
    }

    // 关键修正：先判断本 segment 实际会不会渲染出可见 part，再决定是否打断 toolRun。
    // 之前的实现无条件 flushTools()，导致 stream 里出现一个空白 text 块时，多次相邻
    // 工具调用会被强行拆成多个独立短行（即使中间没有真正的「自言自语」）。
    if (segment.type === 'thinking') {
      if (!hasReadableThinkingContent(segment.content ?? '')) {
        // 空白 / 标点-only thinking：不渲染、不打断工具组。
        continue
      }
      flushTools()
      flushRuntime()
      parts.push({
        type: 'thinking',
        key: `segment-thinking-${index}`,
        content: segment.content,
        inline: true,
      })
      continue
    }

    // segment.type === 'text'
    const trimmedText = segment.content?.trim()
    if (!trimmedText) {
      // 空白 / 仅空格的 text：跳过，不打断工具组。
      continue
    }
    flushTools()
    flushRuntime()
    parts.push({
      type: 'text',
      key: `segment-text-${index}`,
      content: segment.content,
    })
  }

  flushTools()
  flushRuntime()

  return compactActivityTimelineParts(parts)
}

function buildAssistantRenderParts(message: ChatMessage): ChatRenderPart[] {
  const parts: ChatRenderPart[] = []
  const hasSegments = (message.segments?.length ?? 0) > 0
  const hasReasoningSummarySegments = message.segments?.some((segment) => segment.type === 'reasoning-summary') ?? false
  const reasoningSummaryFolds = getReasoningSummaryFolds(message)
  const segmentedContextCompactionIdentities = new Set(
    (message.segments ?? [])
      .filter((segment) => segment.type === 'context-compaction')
      .map((segment) => contextCompactionFoldIdentity(segment.fold))
      .filter((identity): identity is string => Boolean(identity)),
  )
  const contextCompactionFolds = getContextCompactionFolds(message).filter((fold) => {
    const identity = contextCompactionFoldIdentity(fold)
    return !identity || !segmentedContextCompactionIdentities.has(identity)
  })
  const providerToolResultOptimization = getProviderToolResultOptimization(message)
  const manualContextCompactionFolds = contextCompactionFolds.filter((fold) => (
    fold.trigger === 'manual' || fold.trigger === 'manual_user'
  ))
  const automaticContextCompactionFolds = contextCompactionFolds.filter((fold) => (
    fold.trigger !== 'manual' && fold.trigger !== 'manual_user'
  ))
  parts.push(...buildWorkflowStatusRenderParts(message))
  if (reasoningSummaryFolds.length > 0 && (!hasSegments || !hasReasoningSummarySegments)) {
    reasoningSummaryFolds.forEach((fold, index) => {
      appendReasoningSummaryFoldPart(parts, fold, `reasoning-summary-${fold.id ?? index}`)
    })
  }
  if (automaticContextCompactionFolds.length > 0) {
    automaticContextCompactionFolds.forEach((fold, index) => {
      appendContextCompactionFoldPart(parts, fold, `context-compaction-${fold.segmentId ?? fold.id ?? index}`)
    })
  }

  const toolCalls = [...indexUniqueProviderToolCalls(message.toolCalls ?? []).values()]
  const runtimeCapabilityChain = getRuntimeCapabilityChainItems(message)
  const providerActivities = readMessageProviderActivities(message)
  const anchoredProviderActivities = new Set(message.segments?.flatMap((segment) => segment.type === 'provider_activity' ? [segment.activityId] : []) ?? [])
  const runtimeCapabilitySegmentIds = new Set(
    (message.segments ?? [])
      .filter((segment) => segment.type === 'runtime-capability')
      .map((segment) => segment.itemId),
  )
  const hasPlanToolCalls = toolCalls.some(isPlanToolCall)
  const unanchoredRuntimeCapabilityChain = hasSegments
    ? runtimeCapabilityChain.filter((item) => !runtimeCapabilitySegmentIds.has(item.id))
    : []

  if (runtimeCapabilityChain.length > 0 && !hasSegments) {
    appendRuntimeCapabilityChainPart(parts, runtimeCapabilityChain, 'runtime-capability')
  }

  // 只有 legacy 模式（消息没有 segments 时序数据）才把 plan 工具集中渲染
  // 到顶部 plan-tool-chain 卡片。有 segments 时，plan 工具会按时序穿插
  // 在 buildSegmentRenderParts 的输出里。
  if (hasPlanToolCalls && !hasSegments) {
    parts.push({
      type: 'plan-tool-chain',
      key: 'plan-tool-chain',
      toolCalls,
    })
  }

  if (hasSegments) {
    const segmentParts = buildSegmentRenderParts(message.segments!, toolCalls, runtimeCapabilityChain, providerActivities)
    parts.push(...segmentParts)
    if (segmentParts.length === 0 && message.content?.trim()) {
      parts.push({
        type: 'text',
        key: 'content-fallback',
        content: message.content,
      })
    }
    if (unanchoredRuntimeCapabilityChain.length > 0) {
      appendRuntimeCapabilityChainPart(parts, unanchoredRuntimeCapabilityChain, 'runtime-capability-unanchored')
    }
    for (const activity of providerActivities) {
      if (!anchoredProviderActivities.has(activity.id)) parts.push({ type: 'provider_activity', key: `provider-activity-${activity.id}`, activity })
    }
    appendProviderToolResultOptimizationPart(parts, providerToolResultOptimization)
    if (manualContextCompactionFolds.length > 0) {
      manualContextCompactionFolds.forEach((fold, index) => {
        appendContextCompactionFoldPart(parts, fold, `manual-context-compaction-${fold.segmentId ?? fold.id ?? index}`)
      })
    }
    return parts
  }

  if (message.thinking) {
    if (hasReadableThinkingContent(message.thinking)) {
      parts.push({
        type: 'thinking',
        key: 'thinking',
        content: message.thinking,
        inline: false,
      })
    }
  }

  const visibleToolCalls = toolCalls.filter((toolCall) => !isPlanToolCall(toolCall))
  appendGroupedToolParts(parts, visibleToolCalls, 'legacy')
  for (const activity of providerActivities) parts.push({ type: 'provider_activity', key: `provider-activity-${activity.id}`, activity })

  if (message.content) {
    parts.push({
      type: 'text',
      key: 'content',
      content: message.content,
    })
  }

  const compactedParts = compactActivityTimelineParts(parts)
  appendProviderToolResultOptimizationPart(compactedParts, providerToolResultOptimization)
  if (manualContextCompactionFolds.length > 0) {
    manualContextCompactionFolds.forEach((fold, index) => {
      appendContextCompactionFoldPart(compactedParts, fold, `manual-context-compaction-${fold.segmentId ?? fold.id ?? index}`)
    })
  }
  return compactedParts
}

function buildWorkflowStatusRenderParts(message: ChatMessage): ChatRenderPart[] {
  const workflowStatusItems = getWorkflowChatStatusItems(message)
  if (workflowStatusItems.length === 0) {
    return []
  }
  return [{
    type: 'workflow-status-chain',
    key: `workflow-status-${workflowStatusItems[0].id}`,
    items: workflowStatusItems,
  }]
}

export function buildChatRenderParts(message: ChatMessage): ChatRenderPart[] {
  const cached = chatRenderPartsCache.get(message)
  if (cached) {
    return cached
  }

  let parts: ChatRenderPart[]
  const workflowStatusParts = buildWorkflowStatusRenderParts(message)
  if (workflowStatusParts.length > 0 && message.role !== 'assistant') {
    parts = message.content
      ? [...workflowStatusParts, { type: 'text', key: 'content', content: message.content }]
      : workflowStatusParts
    chatRenderPartsCache.set(message, parts)
    return parts
  }

  if (message.role === 'assistant') {
    parts = buildAssistantRenderParts(message)
    const incomplete = readProviderIncompletePresentation(message)
    if (incomplete) parts.push({ type: 'provider-incomplete', key: 'provider-incomplete', incomplete })
    const turnError = getTurnErrorSummary(message)
    const absorbedByIncomplete = Boolean(
      incomplete
      && incomplete.kind !== 'persistence'
      && isRecord(message.meta?.continuation)
      && message.meta.continuation.status === 'failed',
    )
    if (turnError && incomplete?.kind !== 'persistence' && !absorbedByIncomplete) {
      parts = [...parts, {
        type: 'turn-error',
        key: 'turn-error',
        error: turnError,
      }]
    }
    chatRenderPartsCache.set(message, parts)
    return parts
  }

  if (message.content) {
    parts = [{ type: 'text', key: 'content', content: message.content }]
    chatRenderPartsCache.set(message, parts)
    return parts
  }

  parts = []
  chatRenderPartsCache.set(message, parts)
  return parts
}

export function isInlineTraceSystemMessage(message: ChatMessage): boolean {
  return isRuntimeCapabilityTraceMessage(message)
}
