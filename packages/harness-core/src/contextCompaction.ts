// SPDX-License-Identifier: MPL-2.0
import {
  checkpointUserParts,
  compactionMessageGroupRanges,
  retainedPartContent,
  type RetainedUserPart,
  userReferences,
  HARNESS_TOOL_RESULT_IMAGE_EVICTION_METADATA_KEY,
  isModelVisibleMessage,
  estimateHarnessContentTokens,
  estimateModelContextTokens,
  projectCheckpointSummary,
  projectCheckpointMessages,
  latestContextResetCheckpoint,
  projectModelMessages,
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
  retainedParts: readonly RetainedUserPart[],
  config: Readonly<HarnessCoreConfig>,
): readonly HarnessModelMessage[] {
  const eviction = readApplicableToolResultImageEviction(session)
  return projectCheckpointMessages(
    session.messages,
    {
      summary,
      metadata: referenceMetadata(retainedParts),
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
  retained: readonly RetainedUserPart[],
  config: Readonly<HarnessCoreConfig>,
): readonly HarnessModelMessage[] {
  const projectedTail = projectRawSlice(session, coveredMessageCount, endMessageIndex, config)
  return summary === undefined
    ? projectedTail
    : Object.freeze([projectCheckpointSummary(summary, retained), ...projectedTail])
}

function referenceMetadata(refs: readonly RetainedUserPart[]): JsonObject {
  const images: (readonly [string, number])[] = []
  const text = new Set<string>()
  for (const ref of refs) {
    if ('image' in ref) images.push(Object.freeze([ref.messageId, ref.partIndex]))
    else text.add(ref.messageId)
  }
  return {
    ...(images.length ? { retainedUserImagesV1: Object.freeze(images) } : {}),
    ...(text.size ? { retainedUserTextV1: Object.freeze([...text]) } : {}),
  }
}

/** Retain a complete live suffix plus selected user material from the covered
 * prefix. Never splice individual calls or results out of a tool exchange. */
function selectTokenBoundedCompactionPrefix(input: Readonly<{
  session: HarnessSessionSnapshot
  messages: readonly HarnessMessage[]
  previousParts: readonly RetainedUserPart[]
  messageOffset: number
  retainRecentTokens: number
  retainRecentMessages: number
  config: Readonly<HarnessCoreConfig>
  planningInputTokenEstimator: HarnessInputTokenEstimator
}>) {
  const { messages, config, planningInputTokenEstimator } = input
  const groups = compactionMessageGroupRanges(messages)
  const last = groups.at(-1)
  if (!last) return { prefix: selectCompactionSourcePrefix(messages, 0), retained: [] }
  const estimate = (parts: readonly HarnessModelMessage[]) => estimateModelContextTokens(
    parts, [], undefined, [], config, planningInputTokenEstimator,
  )
  const overhead = estimate([])
  const cost = (parts: readonly HarnessModelMessage[]) => Math.max(1, estimate(parts) - overhead)
  const project = (start: number, end: number) => projectRawSlice(
    input.session, input.messageOffset + start, input.messageOffset + end, config,
  )
  let start = last[0]
  let remaining = input.retainRecentTokens - cost(project(start, last[1]))
  let retainedCount = messages.length - start
  if (remaining <= 0 || retainedCount >= input.retainRecentMessages) {
    return { prefix: selectCompactionSourcePrefix(messages, retainedCount), retained: [] }
  }

  // This scan crosses visual tool groups without loading any of their payloads.
  // In the covered prefix only previously retained references remain eligible.
  const candidates = [...input.previousParts]
  for (let i = 0; i < start; i++) {
    const message = messages[i]!
    if (message.role !== 'user') continue
    for (const ref of userReferences(message, input.session.metadata)) candidates.push(ref)
  }
  const reserved = new Map<string, number>()
  const selected = new Set<RetainedUserPart>()
  function reserve(parts: readonly RetainedUserPart[]) {
    const id = parts[0]!.messageId
    const newMessage = !reserved.has(id)
    if (newMessage && retainedCount >= input.retainRecentMessages) return false
    const price = cost([{ role: 'user', content: parts.flatMap(retainedPartContent) }])
    if (price > remaining) return false
    remaining -= price
    if (newMessage) retainedCount++
    reserved.set(id, (reserved.get(id) ?? 0) + price)
    for (const part of parts) selected.add(part)
    return true
  }
  // Reserve images first, then whole user requests from newest to oldest.
  // A long upload description must not split a correction or hide an older
  // short requirement. Restore transcript order only after both passes.
  for (let i = candidates.length - 1; remaining > 0 && i >= 0; i--) {
    const ref = candidates[i]!
    if ('image' in ref && !reserve([ref])) break
  }
  for (let end = candidates.length; remaining > 0 && end > 0;) {
    let from = end - 1
    while (from > 0 && candidates[from - 1]!.messageId === candidates[end - 1]!.messageId) from--
    const text = candidates.slice(from, end).filter(ref => 'text' in ref)
    if (text.length) reserve(text)
    end = from
  }

  // Only this contiguous suffix stops at an older visual tool group. The
  // historical user references above are independent of that boundary.
  for (let i = groups.length - 2; i >= 0; i--) {
    const [from, to] = groups[i]!
    if (messages.length - from > input.retainRecentMessages) break
    // Moving a reserved user message into the live suffix replaces its
    // references. Charge only the difference, including the host's count limit.
    let added = to - from
    let credit = 0
    for (let j = from; j < to; j++) {
      const paid = reserved.get(messages[j]!.id)
      if (paid !== undefined) { added--; credit += paid }
    }
    if (retainedCount + added > input.retainRecentMessages) break
    const group = project(from, to)
    if (group.some(m => m.role === 'tool' && m.content.some(p => p.type === 'image'))) break
    const price = cost(group) - credit
    if (price > remaining) break
    remaining -= price
    retainedCount += added
    start = from
  }
  const prefix = selectCompactionSourcePrefix(messages, messages.length - start)
  const live = new Set(prefix.retainedMessages.map(message => message.id))
  return { prefix, retained: candidates.filter(ref => selected.has(ref) && !live.has(ref.messageId)) }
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
  /** Current host or request-based estimate of pressure on the input window. */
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

  const projection = compactionPlanningProjection(input.session)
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
  const planningCapacityExceeded = automaticTriggerEstimate > answerInputCapacityTokens
  const forceAggressiveCompaction = planningCapacityExceeded || mode === 'provider_overflow'
  const initiallyUncompacted = session.messages.slice(coveredMessageCount)
  if (mode === 'automatic'
      && input.settings.autoCompactTriggerTokens === undefined
      && !planningCapacityExceeded
      && initiallyUncompacted.length < config.context.minimumMessagesBeforeCompaction) {
    return Object.freeze({})
  }
  const previousParts = previous ? checkpointUserParts(
    session.messages, previous, latestContextResetCheckpoint(session)?.sourceMessageCount ?? 0, session.metadata,
  ) : []
  const { prefix: initialCompressiblePrefix, retained: retainedParts } = mode === 'manual'
    ? { prefix: selectCompactionSourcePrefix(initiallyUncompacted, 0), retained: [] }
    : selectTokenBoundedCompactionPrefix({
        session,
        messages: initiallyUncompacted,
        previousParts,
        messageOffset: coveredMessageCount,
        retainRecentTokens: forceAggressiveCompaction ? 1 : retainedMessageTokenBudget,
        retainRecentMessages: forceAggressiveCompaction ? 1 : config.context.retainRecentMessages,
        config,
        planningInputTokenEstimator,
      })
  let coveredParts: readonly RetainedUserPart[] = []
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
      compactionBatchCount === 0 ? previousParts : [],
      config,
    )
    if (projectedCompactionMessages.length
        !== previousSummaryMessageCount + uncompacted.length) {
      throw new HarnessModelProtocolError(
        'invalid_compaction_projection',
        'Compaction source projection lost message alignment.',
      )
    }
    // The suffix is fixed for this transaction even if a provider only
    // summarizes part of the offered prefix on an overflow retry.
    const selected = mode === 'manual'
      ? selectCompactionSourcePrefix(uncompacted, 0)
      : selectCompactionSourcePrefix(uncompacted, initialCompressiblePrefix.retainedMessages.length)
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
        [
          ...(retainedParts.length ? [projectCheckpointSummary([], retainedParts)] : []),
          ...projectRawSlice(session, coveredMessageCount + selected.sourceMessageCount, session.messages.length, config),
        ],
        input.context, session.systemPrompt, input.definitions, config, planningInputTokenEstimator, input.settings.finalOutput,
      ),
    )
    summaryTargetTokens = targetTokens
    const offeredRawMessages = selected.sourceMessages
    const carriedSummaryContentTokens = carrySummary === undefined ? undefined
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
    // A reduced first batch may replace just the carried summary. Its references
    // have already reached the compactor and must not repeat in later batches.
    const releasesReferences = compactionBatchCount === 1 && previousParts.length > 0
    if (recompressedCarryOnly && !releasesReferences
        && (mode !== 'manual' || offeredRawMessages.length > 0)
        && (carriedSummaryContentTokens === undefined || summaryContentTokens >= carriedSummaryContentTokens)) {
      throw new HarnessContextWindowError(
        'context_compaction_ineffective',
        mode === 'manual'
          ? 'Manual rolling compaction made no progress: it covered no new transcript messages and did not reduce the carried summary.'
          : 'Carry-only compaction must strictly reduce the existing summary.',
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
    if (retainedParts.length) {
      const remainingIds = new Set(session.messages.slice(coveredMessageCount).map(message => message.id))
      coveredParts = retainedParts.filter(ref => !remainingIds.has(ref.messageId))
    }
    const projectedAfter = projectAnswerMessages(
      session,
      coveredMessageCount,
      summary,
      coveredParts,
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
  const { retainedUserImagesV1: _imageRefs, retainedUserTextV1: _textRefs, ...compactorMetadata } = finalMetadata ?? {}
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
      ...compactorMetadata,
      ...referenceMetadata(coveredParts),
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
