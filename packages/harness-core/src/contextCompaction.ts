// SPDX-License-Identifier: MPL-2.0
import {
  compactionMessageGroupRanges,
  HARNESS_TOOL_RESULT_IMAGE_EVICTION_METADATA_KEY,
  isModelVisibleMessage,
  estimateHarnessContentTokens,
  estimateModelContextTokens,
  projectCheckpointSummary,
  projectCheckpointMessages,
  latestContextResetCheckpoint,
  projectModelMessages,
  planToolResultImageEviction,
  readApplicableToolResultImageEviction,
  selectCompactionSourcePrefix,
} from './context.js'
import type { HarnessCoreConfig } from './defaultConfig.js'
import {
  HarnessContextWindowError,
  HarnessModelProtocolError,
} from './runtimeErrors.js'
import { runWithTimeout } from './runtimeServices.js'
import {
  applicableCheckpoint,
  cloneContent,
  cloneMetadata,
} from './runtimeValues.js'
import type {
  HarnessCompactor,
  HarnessContextCheckpoint,
  HarnessExternalContext,
  HarnessInputTokenEstimator,
  HarnessMessage,
  HarnessModelMessage,
  HarnessSessionSnapshot,
  HarnessToolDefinition,
  HarnessTurnInput,
  JsonObject,
  JsonValue,
} from './types.js'

export interface HarnessContextCompactionPlan {
  readonly checkpoint?: HarnessContextCheckpoint
}

export type HarnessContextCompactionMode = 'automatic' | 'manual' | 'provider_overflow'

export interface HarnessContextCompactionSettings {
  readonly focusInstruction?: string
  readonly cacheIdentity?: string
  readonly contextWindowTokens?: number
  readonly inputCapacityTokens?: number
  readonly autoCompactTriggerTokens?: number
  readonly automaticTokenCompaction?: boolean
  readonly maxOutputTokens?: number
  readonly compactionMaxOutputTokens?: number
  readonly reasoning?: HarnessTurnInput['reasoning']
  readonly finalOutput?: HarnessTurnInput['finalOutput']
}

export function resolveHarnessAnswerInputCapacityTokens(
  settings: Readonly<HarnessContextCompactionSettings>,
  config: Readonly<HarnessCoreConfig>,
): number {
  if (settings.inputCapacityTokens !== undefined) {
    return settings.inputCapacityTokens
  }
  const contextWindow = settings.contextWindowTokens
    ?? config.context.defaultContextWindowTokens
  const answerMaxOutputTokens = settings.maxOutputTokens
    ?? config.context.reservedOutputTokens
  return Math.max(1, contextWindow - answerMaxOutputTokens)
}

/** Summary batches count model-visible messages; durable checkpoints count every historical record. */
function compactionPlanningProjection(session: HarnessSessionSnapshot): Readonly<{
  session: HarnessSessionSnapshot
  sourcePrefixEnds?: readonly number[]
}> {
  if (session.messages.every(isModelVisibleMessage)) return { session }
  const rawEviction = readApplicableToolResultImageEviction(session)
  const visibleIndices: number[] = []
  const visiblePrefixCounts = [0]
  for (const [index, message] of session.messages.entries()) {
    if (isModelVisibleMessage(message)) visibleIndices.push(index)
    visiblePrefixCounts.push(visibleIndices.length)
  }
  const messages = Object.freeze(visibleIndices.map(index => session.messages[index]!))
  let projectedMetadata = session.metadata
  if (rawEviction !== undefined) {
    const visibleEvictedCount = visiblePrefixCounts[rawEviction.sourceMessageCount]!
    const nextMetaRecord: Record<string, JsonValue> = { ...(session.metadata ?? {}) }
    if (visibleEvictedCount > 0) {
      nextMetaRecord[HARNESS_TOOL_RESULT_IMAGE_EVICTION_METADATA_KEY] = Object.freeze({
        sourceMessageCount: visibleEvictedCount,
        ...(rawEviction.imageMessageIds ? {
          imageBindings: messages.slice(0, visibleEvictedCount).flatMap((message, index) => rawEviction.imageMessageIds!.has(message.id) ? [[index, message.id]] : []),
        } : { sourceMessageIds: Object.freeze(messages.slice(0, visibleEvictedCount).map(message => message.id)) }),
        updatedAt: rawEviction.updatedAt,
      })
    } else {
      delete nextMetaRecord[HARNESS_TOOL_RESULT_IMAGE_EVICTION_METADATA_KEY]
    }
    projectedMetadata = Object.freeze(nextMetaRecord)
  }
  return {
    session: Object.freeze({
      ...session,
      messages,
      ...(projectedMetadata === undefined ? {} : { metadata: projectedMetadata }),
      contextCheckpoints: Object.freeze(session.contextCheckpoints.map(checkpoint => {
        const sourceMessageCount = visiblePrefixCounts[checkpoint.sourceMessageCount]!
        return Object.freeze({ ...checkpoint, sourceMessageCount,
          sourceMessageIds: Object.freeze(messages.slice(0, sourceMessageCount).map(message => message.id)),
        })
      })),
    }),
    // A legal visible boundary includes the hidden records before the next visible message.
    sourcePrefixEnds: [...visibleIndices, session.messages.length],
  }
}

function projectRawSlice(
  session: HarnessSessionSnapshot,
  startIndex: number,
  endExclusive: number,
  config: Readonly<HarnessCoreConfig>,
): readonly HarnessModelMessage[] {
  const slice = session.messages.slice(startIndex, endExclusive)
  const eviction = readApplicableToolResultImageEviction(session)
  const evictedBeforeCount = Math.max(
    0,
    (eviction?.sourceMessageCount ?? 0) - startIndex,
  )
  return projectCheckpointMessages(
    slice,
    undefined,
    config,
    0,
    evictedBeforeCount,
    eviction?.imageMessageIds,
    session.metadata,
  )
}

function projectAnswerMessages(
  session: HarnessSessionSnapshot,
  coveredMessageCount: number,
  summary: HarnessContextCheckpoint['summary'],
  config: Readonly<HarnessCoreConfig>,
): readonly HarnessModelMessage[] {
  const eviction = readApplicableToolResultImageEviction(session)
  return projectCheckpointMessages(
    session.messages,
    {
      summary,
      sourceMessageCount: coveredMessageCount,
    },
    config,
    latestContextResetCheckpoint(session)?.sourceMessageCount ?? 0,
    eviction?.sourceMessageCount ?? 0,
    eviction?.imageMessageIds,
    session.metadata,
  )
}

function projectCompactionVisibleMessages(
  session: HarnessSessionSnapshot,
  coveredMessageCount: number,
  endMessageIndex: number,
  summary: HarnessContextCheckpoint['summary'] | undefined,
  config: Readonly<HarnessCoreConfig>,
): readonly HarnessModelMessage[] {
  const projectedTail = projectRawSlice(session, coveredMessageCount, endMessageIndex, config)
  return summary === undefined
    ? projectedTail
    : Object.freeze([projectCheckpointSummary(summary), ...projectedTail])
}

function selectTokenBoundedCompactionPrefix(input: Readonly<{
  session: HarnessSessionSnapshot
  messages: readonly HarnessMessage[]
  messageOffset: number
  retainRecentTokens: number
  retainRecentMessages: number
  config: Readonly<HarnessCoreConfig>
  planningInputTokenEstimator: HarnessInputTokenEstimator
}>): ReturnType<typeof selectCompactionSourcePrefix> {
  if (!Number.isSafeInteger(input.retainRecentTokens) || input.retainRecentTokens <= 0) {
    throw new RangeError('retainRecentTokens must be a positive safe integer.')
  }
  if (!Number.isSafeInteger(input.retainRecentMessages) || input.retainRecentMessages <= 0) {
    throw new RangeError('retainRecentMessages must be a positive safe integer.')
  }
  if (input.messages.length === 0) {
    return selectCompactionSourcePrefix(input.messages, 0)
  }

  const emptyProjectionTokens = estimateModelContextTokens(
    Object.freeze([]),
    Object.freeze([]),
    undefined,
    Object.freeze([]),
    input.config,
    input.planningInputTokenEstimator,
  )
  let retainedMessageCount = 0
  let retainedTokens = 0
  const groups = compactionMessageGroupRanges(input.messages)
  for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
    const [groupStart, groupEndExclusive] = groups[groupIndex]!
    const candidateRetainedCount = input.messages.length - groupStart
    if (retainedMessageCount > 0
        && candidateRetainedCount > input.retainRecentMessages) break

    const groupTokens = Math.max(1, estimateModelContextTokens(
      projectRawSlice(
        input.session,
        input.messageOffset + groupStart,
        input.messageOffset + groupEndExclusive,
        input.config,
      ),
      Object.freeze([]),
      undefined,
      Object.freeze([]),
      input.config,
      input.planningInputTokenEstimator,
    ) - emptyProjectionTokens)
    if (retainedMessageCount > 0
        && retainedTokens + groupTokens > input.retainRecentTokens) break
    retainedMessageCount = candidateRetainedCount
    retainedTokens += groupTokens
  }
  return selectCompactionSourcePrefix(input.messages, retainedMessageCount)
}

function isLegalCoveredPrefix(
  messages: readonly HarnessMessage[],
  coveredMessageCount: number,
): boolean {
  if (!Number.isSafeInteger(coveredMessageCount)
      || coveredMessageCount <= 0
      || coveredMessageCount > messages.length) {
    return false
  }
  return selectCompactionSourcePrefix(
    messages,
    messages.length - coveredMessageCount,
  ).sourceMessageCount === coveredMessageCount
}

function compactionFailure(
  estimatedBefore: number,
  estimatedAfter: number,
): HarnessContextWindowError {
  return new HarnessContextWindowError(
    'context_compaction_ineffective',
    `Context compaction did not reduce the estimated input (${estimatedBefore} to ${estimatedAfter} tokens).`,
  )
}

const additiveUsageFields = [
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'reasoningOutputTokens',
  'totalTokens',
] as const

function mergeCompactionMetadata(
  accumulated: JsonObject | undefined,
  next: JsonObject | undefined,
): JsonObject | undefined {
  if (next === undefined) return accumulated
  if (accumulated === undefined) return next
  const merged: Record<string, JsonValue> = { ...accumulated, ...next }
  for (const field of additiveUsageFields) {
    const priorValue = accumulated[field]
    const nextValue = next[field]
    if (typeof priorValue === 'number' && typeof nextValue === 'number') {
      merged[field] = priorValue + nextValue
    }
  }
  return Object.freeze(merged)
}

export async function planHarnessContextCompaction(input: Readonly<{
  session: HarnessSessionSnapshot
  settings: Readonly<HarnessContextCompactionSettings>
  mode?: HarnessContextCompactionMode
  /**
   * Planning estimate for this same session/settings projection when the
   * runtime already computed it to decide whether compaction may fail soft.
   */
  estimatedBefore?: number
  /** One-shot Host estimate used only for the automatic trigger decision. */
  automaticTriggerEstimate?: number
  context: readonly HarnessExternalContext[]
  definitions: readonly HarnessToolDefinition[]
  compactor: HarnessCompactor | null
  config: Readonly<HarnessCoreConfig>
  inputTokenEstimator: HarnessInputTokenEstimator
  planningInputTokenEstimator?: HarnessInputTokenEstimator
  signal: AbortSignal
  createId: (kind: 'compaction') => string
  now: () => number
}>): Promise<HarnessContextCompactionPlan> {
  const { config, inputTokenEstimator } = input
  if (input.estimatedBefore !== undefined
      && (!Number.isSafeInteger(input.estimatedBefore) || input.estimatedBefore < 0)) {
    throw new RangeError('estimatedBefore must be a non-negative safe integer.')
  }
  if (input.automaticTriggerEstimate !== undefined
      && (!Number.isSafeInteger(input.automaticTriggerEstimate)
        || input.automaticTriggerEstimate < 0)) {
    throw new RangeError('automaticTriggerEstimate must be a non-negative safe integer.')
  }
  const mode = input.mode ?? 'automatic'
  const answerInputCapacityTokens = resolveHarnessAnswerInputCapacityTokens(input.settings, config)
  const compactAt = input.settings.autoCompactTriggerTokens
    ?? Math.max(1, Math.floor(answerInputCapacityTokens * config.context.compactAtRatio))
  const knownTriggerEstimate = input.automaticTriggerEstimate ?? input.estimatedBefore
  if (mode === 'automatic' && (
    input.settings.automaticTokenCompaction === false
    || (knownTriggerEstimate !== undefined && knownTriggerEstimate < compactAt)
  )) return Object.freeze({})

  const eviction = mode === 'automatic' ? undefined : planToolResultImageEviction(input.session, input.session.updatedAt)
  const projection = compactionPlanningProjection(eviction ? { ...input.session, metadata: eviction } : input.session)
  const { session } = projection
  const planningInputTokenEstimator = input.planningInputTokenEstimator ?? inputTokenEstimator
  const estimatedBefore = input.estimatedBefore ?? estimateModelContextTokens(
    projectModelMessages(session, config),
    input.context,
    session.systemPrompt,
    input.definitions,
    config,
    planningInputTokenEstimator,
    input.settings.finalOutput,
  )
  const automaticTriggerEstimate = input.automaticTriggerEstimate ?? estimatedBefore
  if (mode === 'automatic' && automaticTriggerEstimate < compactAt) return Object.freeze({})

  const compactionMaxOutputTokens = input.settings.compactionMaxOutputTokens
    ?? config.context.compactionMaxOutputTokens
  const compactionInputCapacityTokens = input.settings.inputCapacityTokens
    ?? answerInputCapacityTokens
  const compactToTokens = Math.max(1, Math.floor(
    answerInputCapacityTokens * config.context.compactToRatio,
  ))
  const staticInputTokens = estimateModelContextTokens(
    Object.freeze([]),
    input.context,
    session.systemPrompt,
    input.definitions,
    config,
    planningInputTokenEstimator,
    input.settings.finalOutput,
  )
  const retainedMessageTokenBudget = Math.min(
    config.context.retainRecentTokens,
    Math.max(
      1,
      compactToTokens - staticInputTokens,
    ),
  )
  const latestCheckpoint = applicableCheckpoint(session)
  const previous = latestCheckpoint?.sourceProjection !== 'tool_results'
    ? latestCheckpoint : latestContextResetCheckpoint(session)
  let coveredMessageCount = previous?.sourceMessageCount ?? 0
  let carrySummary = previous?.summary.length ? previous.summary : undefined
  let estimatedAfter = estimatedBefore
  let summaryTargetTokens: number | undefined
  const planningCapacityExceeded = Math.max(
    estimatedBefore,
    automaticTriggerEstimate,
  ) > answerInputCapacityTokens
  const forceAggressiveCompaction = planningCapacityExceeded || mode === 'provider_overflow'
  const initiallyUncompacted = session.messages.slice(coveredMessageCount)
  if (mode === 'automatic'
      && input.settings.autoCompactTriggerTokens === undefined
      && !planningCapacityExceeded
      && initiallyUncompacted.length < config.context.minimumMessagesBeforeCompaction) {
    return Object.freeze({})
  }
  const initialCompressiblePrefix = mode === 'manual'
    ? selectCompactionSourcePrefix(initiallyUncompacted, 0)
    : selectTokenBoundedCompactionPrefix({
        session,
        messages: initiallyUncompacted,
        messageOffset: coveredMessageCount,
        retainRecentTokens: forceAggressiveCompaction ? 1 : retainedMessageTokenBudget,
        retainRecentMessages:
          forceAggressiveCompaction ? 1 : config.context.retainRecentMessages,
        config,
        planningInputTokenEstimator,
      })
  if (carrySummary === undefined
      && initialCompressiblePrefix.sourceMessageCount === 0) {
    return Object.freeze({})
  }
  const manualCoverageTarget = mode === 'manual'
    ? coveredMessageCount + initialCompressiblePrefix.sourceMessageCount
    : undefined
  if (!input.compactor) {
    if (mode !== 'automatic') {
      throw new HarnessContextWindowError(
        'context_compaction_unavailable',
        mode === 'provider_overflow'
          ? 'The provider rejected the model input as too large and no compactor is configured.'
          : 'Explicit context compaction requires a configured compactor.',
      )
    }
    return Object.freeze({})
  }

  let finalMetadata: HarnessContextCheckpoint['metadata']
  let compactionBatchCount = 0
  let recompressedExistingCheckpoint = false
  const manualGroupEnds = mode === 'manual'
    ? compactionMessageGroupRanges(initialCompressiblePrefix.sourceMessages).map(([, end]) => coveredMessageCount + end)
    : []
  let nextManualGroup = 0
  let nextGroupWindow: number | undefined
  while (true) {
    const offeredEnd = nextGroupWindow === undefined ? session.messages.length
      : manualGroupEnds[Math.min(manualGroupEnds.length, nextManualGroup + nextGroupWindow) - 1] ?? coveredMessageCount
    const uncompacted = session.messages.slice(coveredMessageCount, offeredEnd)
    const previousSummaryMessageCount = carrySummary === undefined ? 0 : 1
    const projectedCompactionMessages = projectCompactionVisibleMessages(
      session,
      coveredMessageCount,
      offeredEnd,
      carrySummary,
      config,
    )
    if (projectedCompactionMessages.length
        !== previousSummaryMessageCount + uncompacted.length) {
      throw new HarnessModelProtocolError(
        'invalid_compaction_projection',
        'Compaction source projection lost message alignment.',
      )
    }
    const selected = mode === 'manual'
      ? selectCompactionSourcePrefix(uncompacted, 0)
      : selectTokenBoundedCompactionPrefix({
          session,
          messages: uncompacted,
          messageOffset: coveredMessageCount,
          retainRecentTokens: forceAggressiveCompaction ? 1 : retainedMessageTokenBudget,
          retainRecentMessages:
            forceAggressiveCompaction ? 1 : config.context.retainRecentMessages,
          config,
          planningInputTokenEstimator,
        })
    if (selected.sourceMessageCount === 0) {
      if (carrySummary === undefined) return Object.freeze({})
      // Recompress an inherited carry at most once when no raw prefix can be
      // folded. A newly produced summary is already useful progress; repeatedly
      // shrinking it to satisfy a heuristic capacity would turn planning into
      // a hidden hard gate.
      if (compactionBatchCount > 0) break
    }

    const targetTokens = summaryTargetTokens ?? Math.max(
      1,
      compactToTokens - estimateModelContextTokens(
        projectRawSlice(session, coveredMessageCount + selected.sourceMessageCount, session.messages.length, config),
        input.context, session.systemPrompt, input.definitions, config, planningInputTokenEstimator, input.settings.finalOutput,
      ),
    )
    summaryTargetTokens = targetTokens
    const offeredRawMessages = selected.sourceMessages
    const carriedSummaryContentTokens = carrySummary === undefined
      ? undefined
      : estimateHarnessContentTokens(carrySummary, config, planningInputTokenEstimator)
    const sourceMessages = Object.freeze(projectedCompactionMessages.slice(
      0,
      previousSummaryMessageCount + selected.sourceMessageCount,
    ))
    const compact = (compactionSignal: AbortSignal) => input.compactor!.compact({
        sessionId: session.id,
        ...(input.settings.focusInstruction ? { focusInstruction: input.settings.focusInstruction } : {}),
        ...(input.settings.cacheIdentity === undefined
          ? {} : { cacheIdentity: input.settings.cacheIdentity }),
        turnId: `compaction:${input.createId('compaction')}`,
        ...(session.modelId === undefined ? {} : { modelId: session.modelId }),
        ...(session.systemPrompt === undefined
          ? {} : { systemPrompt: session.systemPrompt }),
        ...(session.systemPromptCachePrefixLength === undefined
          ? {} : { systemPromptCachePrefixLength: session.systemPromptCachePrefixLength }),
        inputCapacityTokens: compactionInputCapacityTokens,
        ...(compactionMaxOutputTokens === undefined
          ? {} : { maxOutputTokens: compactionMaxOutputTokens }),
        previousSummaryMessageCount,
        sourceMessageCount: selected.sourceMessageCount,
        tokenAccounting: Object.freeze({
          approximateCharactersPerToken: config.context.approximateCharactersPerToken,
          messageOverheadTokens: config.context.messageOverheadTokens,
          imageTokenEstimate: config.context.imageTokenEstimate,
        }),
        inputTokenEstimator,
        planningInputTokenEstimator,
        messages: sourceMessages,
        context: input.context,
        tools: input.definitions,
        ...(input.settings.reasoning === undefined ? {} : { reasoning: input.settings.reasoning }),
        targetTokens,
        signal: compactionSignal,
      })
    const compacted = input.compactor.managesModelLifecycle === true
      ? await compact(input.signal)
      : await runWithTimeout(
          'Context compaction',
          config.timeout.modelMs,
          input.signal,
          compact,
        )
    compactionBatchCount += 1
    const summary = cloneContent(compacted.summary, 'Compaction summary')
    if (!summary.some((part) => part.type === 'text' && part.text.trim().length > 0)) {
      throw new HarnessModelProtocolError(
        'empty_compaction_summary',
        'The compactor returned no non-empty text summary.',
      )
    }
    const summaryContentTokens = estimateHarnessContentTokens(
      summary,
      config,
      planningInputTokenEstimator,
    )
    const coveredInBatch = compacted.coveredSourceMessageCount
      ?? selected.sourceMessageCount
    const recompressedCarryOnly = coveredInBatch === 0
      && previousSummaryMessageCount === 1
    if (!recompressedCarryOnly
        && !isLegalCoveredPrefix(offeredRawMessages, coveredInBatch)) {
      throw new HarnessModelProtocolError(
        'invalid_compaction_coverage',
        'The compactor coverage must be a whole message/tool-group prefix, or zero while replacing an existing carried summary.',
      )
    }
    if (mode !== 'manual'
        && recompressedCarryOnly
        && (carriedSummaryContentTokens === undefined
          || summaryContentTokens >= carriedSummaryContentTokens)) {
      throw new HarnessContextWindowError(
        'context_compaction_ineffective',
        'Carry-only compaction must strictly reduce the existing summary.',
      )
    }
    if (mode === 'manual'
        && recompressedCarryOnly
        && offeredRawMessages.length > 0
        && (carriedSummaryContentTokens === undefined
          || summaryContentTokens >= carriedSummaryContentTokens)) {
      throw new HarnessContextWindowError(
        'context_compaction_ineffective',
        'Manual rolling compaction made no progress: it covered no new transcript messages and did not reduce the carried summary.',
      )
    }
    recompressedExistingCheckpoint ||= recompressedCarryOnly
    coveredMessageCount += coveredInBatch
    carrySummary = summary
    finalMetadata = mergeCompactionMetadata(
      finalMetadata,
      cloneMetadata(compacted.metadata, 'Compaction metadata'),
    )
    if (mode === 'manual' && manualCoverageTarget !== undefined && coveredMessageCount < manualCoverageTarget) {
      const startGroup = nextManualGroup
      while (nextManualGroup < manualGroupEnds.length && manualGroupEnds[nextManualGroup]! <= coveredMessageCount) nextManualGroup++
      const coveredGroups = nextManualGroup - startGroup
      if (compacted.reducedAfterProviderOverflow) nextGroupWindow = Math.max(1, coveredGroups)
      else if (nextGroupWindow !== undefined && coveredGroups === nextGroupWindow) nextGroupWindow += Math.max(1, Math.floor(coveredGroups / 2))
      continue
    }
    const projectedAfter = projectAnswerMessages(
      session,
      coveredMessageCount,
      summary,
      config,
    )
    estimatedAfter = estimateModelContextTokens(
      projectedAfter,
      input.context,
      session.systemPrompt,
      input.definitions,
      config,
      planningInputTokenEstimator,
      input.settings.finalOutput,
    )
    if (mode === 'manual'
        && manualCoverageTarget !== undefined
        && coveredMessageCount >= manualCoverageTarget) break
    if (mode !== 'manual'
        && (
          mode === 'provider_overflow' && coveredInBatch > 0
          || estimatedAfter < estimatedBefore && estimatedAfter <= answerInputCapacityTokens
        )) break
  }

  if (!carrySummary
      || (coveredMessageCount <= (previous?.sourceMessageCount ?? 0)
        && !recompressedExistingCheckpoint)) {
    throw new HarnessModelProtocolError(
        'invalid_compaction_coverage',
        'Context compaction completed without covering a new transcript message or replacing an existing checkpoint.',
      )
  }
  // Token savings are an automatic planning policy. Actual Provider overflow
  // requires a usable replacement even when
  // the token estimator reports growth; the next Provider request decides fit.
  if (mode === 'automatic' && estimatedAfter >= estimatedBefore) {
    throw compactionFailure(estimatedBefore, estimatedAfter)
  }
  const durableCoveredMessageCount = projection.sourcePrefixEnds
    ? projection.sourcePrefixEnds[coveredMessageCount]!
    : coveredMessageCount
  const checkpoint = Object.freeze({
    id: input.createId('compaction'),
    createdAt: input.now(),
    sourceMessageCount: durableCoveredMessageCount,
    sourceMessageIds: Object.freeze(input.session.messages
      .slice(0, durableCoveredMessageCount)
      .map((message) => message.id)),
    summary: carrySummary,
    estimatedTokensBefore: estimatedBefore,
    estimatedTokensAfter: estimatedAfter,
    metadata: Object.freeze({
      ...(finalMetadata ?? {}),
      compactionBatchCount,
      contextCompactionMode: mode,
      ...(mode === 'provider_overflow'
        ? {
            contextRecovery: Object.freeze({
              schemaVersion: 1,
              kind: 'model_context_overflow',
            }),
          }
        : {}),
    }),
  } satisfies HarnessContextCheckpoint)
  return Object.freeze({ checkpoint })
}
