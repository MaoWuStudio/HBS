// SPDX-License-Identifier: MPL-2.0
import {
  sanitizeRuntimeLongTaskHarnessLines,
  sanitizeRuntimeLongTaskHarnessSafeResumeContext,
  type RuntimeLongTaskHarnessSafeResumeContext,
} from '@shared/runtime/long-tasks/runtimeLongTaskHarnessResumeContext'
import {
  sanitizeRuntimeLongTaskFinalAnswerContract,
  sanitizeRuntimeLongTaskFinalAnswerLines,
  type RuntimeLongTaskFinalAnswerContract,
} from '@shared/runtime/long-tasks/runtimeLongTaskFinalAnswerContract'
import {
  sanitizeRuntimeLongTaskHarnessReadbackCard,
  sanitizeRuntimeLongTaskHarnessReadbackLines,
  type RuntimeLongTaskHarnessReadbackCard,
} from '@shared/runtime/long-tasks/runtimeLongTaskHarnessReadback'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateContract,
  sanitizeRuntimeLongTaskFinalAnswerHardGateContractLines,
  type RuntimeLongTaskFinalAnswerHardGateContract,
} from '@shared/runtime/long-tasks/runtimeLongTaskFinalAnswerHardGateContract'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateReadiness,
  sanitizeRuntimeLongTaskFinalAnswerHardGateReadinessLines,
  type RuntimeLongTaskFinalAnswerHardGateReadiness,
} from '@shared/runtime/long-tasks/runtimeLongTaskFinalAnswerHardGateReadiness'
import {
  sanitizeRuntimeLongTaskSoftPolicy,
  sanitizeRuntimeLongTaskSoftPolicyLines,
  type RuntimeLongTaskSoftPolicy,
} from '@shared/runtime/long-tasks/runtimeLongTaskSoftPolicy'
import {
  sanitizeRuntimeLongTaskToolReconciliation,
  sanitizeRuntimeLongTaskToolReconciliationLines,
  type RuntimeLongTaskToolReconciliation,
} from '@shared/runtime/long-tasks/runtimeLongTaskToolReconciliation'
import {
  sanitizeRuntimeLongTaskDecisionSnapshot,
  sanitizeRuntimeLongTaskDecisionSnapshotLines,
  type RuntimeLongTaskDecisionSnapshot,
} from '@shared/runtime/long-tasks/runtimeLongTaskDecisionSnapshot'
import {
  sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirement,
  sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirementLines,
  type RuntimeLongTaskFinalAnswerDeclarationRequirement,
} from '@shared/runtime/long-tasks/runtimeLongTaskFinalAnswerDeclarationRequirement'

export const CONTEXT_COMPACTION_LEDGER_KEY = 'contextCompactionLedger'
export const CONTEXT_COMPACTION_ASSEMBLY_LIMIT = 6
export const CONTEXT_COMPACTION_PASSIVE_SEGMENT_LIMIT = 1

export type ContextCompactionTrigger =
  | 'manual_user'
  | 'manual_agent'
  | 'auto_budget'
  | 'phase_boundary'
  | 'session_archive'
  | 'document_distillation'

export type ContextCompactionScope =
  | 'message_range'
  | 'turn_range'
  | 'session'
  | 'session_subtree'
  | 'plan_step'
  | 'context_node'
  | 'document_chunk'

export type ContextCompactionChannel =
  | 'active_compaction'
  | 'passive_runtime_compaction'
  | 'archive_compaction'
  | 'distillation_compaction'

export type ContextCompactionActor = 'user' | 'agent' | 'system'

export type ContextCompactionSourceKind =
  | 'message'
  | 'tool_call'
  | 'runtime_event'
  | 'file'
  | 'plan_step'
  | 'context_node'
  | 'session'
  | 'document_chunk'

export type ContextCompactionQualityStatus =
  | 'unchecked'
  | 'schema_validated'
  | 'verified'
  | 'rejected'
  | 'superseded'

export interface ContextCompactionSourceRef {
  kind: ContextCompactionSourceKind
  id?: string
  path?: string
  startLine?: number
  endLine?: number
}

export interface ContextCompactionRange {
  startMessageId?: string
  endMessageId?: string
  startTimestamp?: number
  endTimestamp?: number
}

/**
 * Host-authored evidence describing which part of the requested source the
 * summary model actually observed. Provider-overflow retries may remove an
 * oldest prefix, but that prefix must be retained verbatim by the checkpoint.
 */
export interface ContextCompactionSummaryCoverage {
  sourceMessageCount: number
  summarizedStartIndex: number
  summarizedEndIndexExclusive: number
  summarizedMessageCount: number
  droppedPrefixMessageCount: number
  /**
   * Source rows inside the summarized range whose image payload was not fully
   * observable by the summary route. These rows remain exact beside the
   * synopsis and are never eligible for a retained-content override.
   */
  exactRetainedMessageIndexes?: number[]
}

export interface ContextCompactionMessageRef {
  messageId: string
  historySequence: number
}

/**
 * Sequence-anchored replacement authority. A checkpoint is rehydrated from
 * stable retained-message references plus the raw suffix after
 * `prefixEndSequence`; `messages` never becomes recovery authority.
 */
export interface ContextCompactionReplacementCheckpoint {
  kind: 'history-replacement'
  sourceHistoryRevision: number
  prefixEndSequence: number
  prefixEndMessageId: string
  rawHistoryPrefixMessageCount: number
  retainedTailMessageCount: number
  projectionKey: string
  retainedMessageRefs?: ContextCompactionMessageRef[]
  /** Exact retained stable rows that the summary model did not observe. */
  unsummarizedPrefixRefs?: ContextCompactionMessageRef[]
  /** Exact retained stable rows whose image payload was not fully observable. */
  exactRetainedMessageRefs?: ContextCompactionMessageRef[]
  /** Provider-visible content for a retained user that was truncated at the 20k boundary. */
  retainedMessageContentOverrides?: Array<ContextCompactionMessageRef & { content: string }>
  parentSegmentId?: string
}

export interface ContextCompactionEntity {
  name: string
  kind: string
  summary: string
}

export interface ContextCompactionStructuredSummary {
  taskGoal?: string
  currentState?: string
  decisions?: string[]
  completed?: string[]
  openTasks?: string[]
  evidence?: string[]
  risks?: string[]
  constraints?: string[]
  continuityAnchors?: string[]
  handoffNotes?: string[]
  nextActions?: string[]
  files?: string[]
  activeFiles?: string[]
  runtimeTodos?: string[]
  qualityGates?: string[]
  workflowRuns?: string[]
  recoveryPolicies?: string[]
  capabilityDelta?: string[]
  longTaskHarness?: string[]
  safeResumeContext?: RuntimeLongTaskHarnessSafeResumeContext
  finalAnswerContract?: string[]
  safeFinalAnswerContract?: RuntimeLongTaskFinalAnswerContract
  longTaskReadback?: string[]
  safeLongTaskReadback?: RuntimeLongTaskHarnessReadbackCard
  hardGateContract?: string[]
  safeHardGateContract?: RuntimeLongTaskFinalAnswerHardGateContract
  hardGateReadiness?: string[]
  safeHardGateReadiness?: RuntimeLongTaskFinalAnswerHardGateReadiness
  longTaskSoftPolicy?: string[]
  safeLongTaskSoftPolicy?: RuntimeLongTaskSoftPolicy
  toolReconciliation?: string[]
  safeToolReconciliation?: RuntimeLongTaskToolReconciliation
  decisionSnapshot?: string[]
  safeDecisionSnapshot?: RuntimeLongTaskDecisionSnapshot
  declarationRequirement?: string[]
  safeDeclarationRequirement?: RuntimeLongTaskFinalAnswerDeclarationRequirement
  restoreActions?: string[]
  entities?: ContextCompactionEntity[]
}

export interface ContextCompactionTokenStats {
  sourceTokens?: number
  summaryTokens?: number
  /** Estimated full Provider-visible history before replacement. */
  inputTokensBefore?: number
  /** Estimated full Provider-visible history after replacement. */
  inputTokensAfter?: number
}

export interface ContextCompactionQuality {
  status: ContextCompactionQualityStatus
  checkedBy?: ContextCompactionActor
  notes?: string
}

export interface ContextCompactionSegment {
  version: 1
  id: string
  sessionId: string
  parentSessionId?: string
  rootSessionId?: string
  channel: ContextCompactionChannel
  trigger: ContextCompactionTrigger
  scope: ContextCompactionScope
  createdAt: string
  createdBy: ContextCompactionActor
  sourceRefs: ContextCompactionSourceRef[]
  range?: ContextCompactionRange
  summaryCoverage?: ContextCompactionSummaryCoverage
  summary: string
  structured?: ContextCompactionStructuredSummary
  replacementCheckpoint?: ContextCompactionReplacementCheckpoint
  tokenStats?: ContextCompactionTokenStats
  quality?: ContextCompactionQuality
  supersedesSegmentIds?: string[]
}

/**
 * Model-generated compaction summaries do not need a second, synthetic
 * "schema validated" authority tier. Only an explicit rejection or
 * supersession disables a durable replacement.
 */
export function isContextCompactionReplacementUsable(
  segment: ContextCompactionSegment,
): boolean {
  return segment.quality?.status !== 'rejected'
    && segment.quality?.status !== 'superseded'
}

export type ContextAttachmentTargetKind =
  | 'session'
  | 'session_thread'
  | 'plan'
  | 'plan_step'
  | 'context_node'
  | 'document_chunk'

export type ContextAttachmentRelation =
  | 'summarizes'
  | 'supports'
  | 'handoff'
  | 'archive'
  | 'supersedes'
  | 'distills'

export type ContextAttachmentVisibility = 'default' | 'collapsed' | 'hidden_until_recalled'
export type ContextAttachmentPriority = 'low' | 'normal' | 'high'

export interface ContextAttachmentEdge {
  version: 1
  id: string
  segmentId: string
  sessionId: string
  targetKind: ContextAttachmentTargetKind
  targetId: string
  relation: ContextAttachmentRelation
  visibility: ContextAttachmentVisibility
  priority: ContextAttachmentPriority
}

export interface ContextCompactionLedgerSnapshot {
  version: 1
  updatedAt: number
  segments: ContextCompactionSegment[]
  attachmentEdges: ContextAttachmentEdge[]
}

export interface ContextCompactionAssemblyInput {
  currentSessionId: string
  rootSessionId?: string
  parentSessionId?: string
  currentPlanStepId?: string
  pinnedSegmentIds?: string[]
  activeContextNodeIds?: string[]
  activeDocumentChunkIds?: string[]
  includeArchive?: boolean
  maxSegments?: number
  maxPassiveRuntimeSegments?: number
  segments: ContextCompactionSegment[]
  attachmentEdges?: ContextAttachmentEdge[]
}

export interface ContextCompactionRankedSegment {
  segment: ContextCompactionSegment
  score: number
  reasons: string[]
}

const triggerSet = new Set<ContextCompactionTrigger>([
  'manual_user',
  'manual_agent',
  'auto_budget',
  'phase_boundary',
  'session_archive',
  'document_distillation',
])

const scopeSet = new Set<ContextCompactionScope>([
  'message_range',
  'turn_range',
  'session',
  'session_subtree',
  'plan_step',
  'context_node',
  'document_chunk',
])

const channelSet = new Set<ContextCompactionChannel>([
  'active_compaction',
  'passive_runtime_compaction',
  'archive_compaction',
  'distillation_compaction',
])

const actorSet = new Set<ContextCompactionActor>(['user', 'agent', 'system'])
const sourceKindSet = new Set<ContextCompactionSourceKind>([
  'message',
  'tool_call',
  'runtime_event',
  'file',
  'plan_step',
  'context_node',
  'session',
  'document_chunk',
])

const qualityStatusSet = new Set<ContextCompactionQualityStatus>([
  'unchecked',
  'schema_validated',
  'verified',
  'rejected',
  'superseded',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function optionalNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const items = value
    .map((item) => optionalString(item))
    .filter((item): item is string => !!item)
  return items.length > 0 ? items : undefined
}

function optionalEnum<T extends string>(value: unknown, values: Set<T>): T | undefined {
  return typeof value === 'string' && values.has(value as T) ? value as T : undefined
}

function parseSourceRef(raw: unknown): ContextCompactionSourceRef | null {
  if (!isRecord(raw)) {
    return null
  }
  const kind = optionalEnum(raw.kind, sourceKindSet)
  if (!kind) {
    return null
  }

  const id = optionalString(raw.id)
  const path = optionalString(raw.path)
  if (!id && !path) {
    return null
  }

  return {
    kind,
    ...(id ? { id } : {}),
    ...(path ? { path } : {}),
    ...(optionalNumber(raw.startLine) !== undefined ? { startLine: optionalNumber(raw.startLine) } : {}),
    ...(optionalNumber(raw.endLine) !== undefined ? { endLine: optionalNumber(raw.endLine) } : {}),
  }
}

function parseRange(raw: unknown): ContextCompactionRange | undefined {
  if (!isRecord(raw)) {
    return undefined
  }

  const range: ContextCompactionRange = {
    ...(optionalString(raw.startMessageId) ? { startMessageId: optionalString(raw.startMessageId) } : {}),
    ...(optionalString(raw.endMessageId) ? { endMessageId: optionalString(raw.endMessageId) } : {}),
    ...(optionalNumber(raw.startTimestamp) !== undefined ? { startTimestamp: optionalNumber(raw.startTimestamp) } : {}),
    ...(optionalNumber(raw.endTimestamp) !== undefined ? { endTimestamp: optionalNumber(raw.endTimestamp) } : {}),
  }

  return Object.keys(range).length > 0 ? range : undefined
}

function parseSummaryCoverage(raw: unknown): ContextCompactionSummaryCoverage | undefined {
  if (!isRecord(raw)) return undefined
  const sourceMessageCount = optionalNonNegativeInteger(raw.sourceMessageCount)
  const summarizedStartIndex = optionalNonNegativeInteger(raw.summarizedStartIndex)
  const summarizedEndIndexExclusive = optionalNonNegativeInteger(raw.summarizedEndIndexExclusive)
  const summarizedMessageCount = optionalNonNegativeInteger(raw.summarizedMessageCount)
  const droppedPrefixMessageCount = optionalNonNegativeInteger(raw.droppedPrefixMessageCount)
  if (
    sourceMessageCount === undefined
    || summarizedStartIndex === undefined
    || summarizedEndIndexExclusive === undefined
    || summarizedMessageCount === undefined
    || droppedPrefixMessageCount === undefined
    || summarizedStartIndex !== droppedPrefixMessageCount
    || summarizedEndIndexExclusive !== sourceMessageCount
    || summarizedMessageCount !== summarizedEndIndexExclusive - summarizedStartIndex
    || summarizedMessageCount <= 0
  ) {
    return undefined
  }
  let exactRetainedMessageIndexes: number[] | undefined
  if (raw.exactRetainedMessageIndexes !== undefined) {
    if (!Array.isArray(raw.exactRetainedMessageIndexes)) return undefined
    const values = raw.exactRetainedMessageIndexes.map(optionalNonNegativeInteger)
    if (values.some((value) => value === undefined)) return undefined
    exactRetainedMessageIndexes = values as number[]
    if (
      new Set(exactRetainedMessageIndexes).size !== exactRetainedMessageIndexes.length
      || exactRetainedMessageIndexes.some((value, index) => (
        value < summarizedStartIndex
        || value >= summarizedEndIndexExclusive
        || (index > 0 && value <= exactRetainedMessageIndexes![index - 1]!)
      ))
    ) return undefined
  }
  return {
    sourceMessageCount,
    summarizedStartIndex,
    summarizedEndIndexExclusive,
    summarizedMessageCount,
    droppedPrefixMessageCount,
    ...(exactRetainedMessageIndexes?.length ? { exactRetainedMessageIndexes } : {}),
  }
}

function parseContextCompactionMessageRef(raw: unknown): ContextCompactionMessageRef | undefined {
  if (!isRecord(raw)) return undefined
  const messageId = nonEmptyString(raw.messageId)
  const historySequence = optionalNonNegativeInteger(raw.historySequence)
  return messageId && historySequence !== undefined
    ? { messageId, historySequence }
    : undefined
}

function parseHistoryReplacement(
  raw: Record<string, unknown>,
): ContextCompactionReplacementCheckpoint | undefined {
  const sourceHistoryRevision = optionalNonNegativeInteger(raw.sourceHistoryRevision)
  const prefixEndSequence = optionalNonNegativeInteger(raw.prefixEndSequence)
  const prefixEndMessageId = nonEmptyString(raw.prefixEndMessageId)
  const rawHistoryPrefixMessageCount = optionalNonNegativeInteger(raw.rawHistoryPrefixMessageCount)
  const retainedTailMessageCount = optionalNonNegativeInteger(raw.retainedTailMessageCount)
  const projectionKey = nonEmptyString(raw.projectionKey)
  let retainedMessageRefs: ContextCompactionMessageRef[] | undefined
  if (raw.retainedMessageRefs !== undefined) {
    if (!Array.isArray(raw.retainedMessageRefs)) return undefined
    const values = raw.retainedMessageRefs.map(parseContextCompactionMessageRef)
    if (values.some((value) => value === undefined)) return undefined
    retainedMessageRefs = values as ContextCompactionMessageRef[]
    const messageIds = new Set<string>()
    const historySequences = new Set<number>()
    for (const [index, ref] of retainedMessageRefs.entries()) {
      if (
        (prefixEndSequence !== undefined && ref.historySequence > prefixEndSequence)
        || (
          prefixEndSequence !== undefined
          && prefixEndMessageId
          && (
            (ref.historySequence === prefixEndSequence && ref.messageId !== prefixEndMessageId)
            || (ref.messageId === prefixEndMessageId && ref.historySequence !== prefixEndSequence)
          )
        )
        || messageIds.has(ref.messageId)
        || historySequences.has(ref.historySequence)
        || (index > 0 && ref.historySequence <= retainedMessageRefs[index - 1]!.historySequence)
      ) {
        return undefined
      }
      messageIds.add(ref.messageId)
      historySequences.add(ref.historySequence)
    }
  }
  let unsummarizedPrefixRefs: ContextCompactionMessageRef[] | undefined
  if (raw.unsummarizedPrefixRefs !== undefined) {
    if (!Array.isArray(raw.unsummarizedPrefixRefs)) return undefined
    const values = raw.unsummarizedPrefixRefs.map(parseContextCompactionMessageRef)
    if (values.some((value) => value === undefined)) return undefined
    unsummarizedPrefixRefs = values as ContextCompactionMessageRef[]
    const retainedKeys = new Set((retainedMessageRefs ?? []).map((ref) => (
      `${ref.historySequence}\u001f${ref.messageId}`
    )))
    if (
      new Set(unsummarizedPrefixRefs.map((ref) => `${ref.historySequence}\u001f${ref.messageId}`)).size
        !== unsummarizedPrefixRefs.length
      || unsummarizedPrefixRefs.some((ref, index) => (
        !retainedKeys.has(`${ref.historySequence}\u001f${ref.messageId}`)
        || (index > 0 && ref.historySequence <= unsummarizedPrefixRefs![index - 1]!.historySequence)
      ))
    ) return undefined
  }
  let exactRetainedMessageRefs: ContextCompactionMessageRef[] | undefined
  if (raw.exactRetainedMessageRefs !== undefined) {
    if (!Array.isArray(raw.exactRetainedMessageRefs)) return undefined
    const values = raw.exactRetainedMessageRefs.map(parseContextCompactionMessageRef)
    if (values.some((value) => value === undefined)) return undefined
    exactRetainedMessageRefs = values as ContextCompactionMessageRef[]
    const retainedKeys = new Set((retainedMessageRefs ?? []).map((ref) => (
      `${ref.historySequence}\u001f${ref.messageId}`
    )))
    const unsummarizedKeys = new Set((unsummarizedPrefixRefs ?? []).map((ref) => (
      `${ref.historySequence}\u001f${ref.messageId}`
    )))
    if (
      new Set(exactRetainedMessageRefs.map((ref) => `${ref.historySequence}\u001f${ref.messageId}`)).size
        !== exactRetainedMessageRefs.length
      || exactRetainedMessageRefs.some((ref, index) => {
        const key = `${ref.historySequence}\u001f${ref.messageId}`
        return !retainedKeys.has(key)
          || unsummarizedKeys.has(key)
          || (index > 0 && ref.historySequence <= exactRetainedMessageRefs![index - 1]!.historySequence)
      })
    ) return undefined
  }
  let retainedMessageContentOverrides: Array<ContextCompactionMessageRef & { content: string }> | undefined
  if (raw.retainedMessageContentOverrides !== undefined) {
    if (!Array.isArray(raw.retainedMessageContentOverrides)) return undefined
    const retainedKeys = new Set((retainedMessageRefs ?? []).map((ref) => (
      `${ref.historySequence}\u001f${ref.messageId}`
    )))
    const exactRetainedKeys = new Set([
      ...(unsummarizedPrefixRefs ?? []),
      ...(exactRetainedMessageRefs ?? []),
    ].map((ref) => `${ref.historySequence}\u001f${ref.messageId}`))
    const seenKeys = new Set<string>()
    retainedMessageContentOverrides = []
    for (const value of raw.retainedMessageContentOverrides) {
      if (!isRecord(value) || typeof value.content !== 'string' || !value.content.trim()) {
        return undefined
      }
      const ref = parseContextCompactionMessageRef(value)
      if (!ref) return undefined
      const key = `${ref.historySequence}\u001f${ref.messageId}`
      if (!retainedKeys.has(key) || exactRetainedKeys.has(key) || seenKeys.has(key)) return undefined
      seenKeys.add(key)
      retainedMessageContentOverrides.push({ ...ref, content: value.content })
    }
  }
  if (
    sourceHistoryRevision === undefined
    || prefixEndSequence === undefined
    || !prefixEndMessageId
    || rawHistoryPrefixMessageCount === undefined
    || rawHistoryPrefixMessageCount === 0
    || (retainedMessageRefs?.length ?? 0) > rawHistoryPrefixMessageCount
    || retainedTailMessageCount === undefined
    || !projectionKey
  ) {
    return undefined
  }
  return {
    kind: 'history-replacement',
    sourceHistoryRevision,
    prefixEndSequence,
    prefixEndMessageId,
    rawHistoryPrefixMessageCount,
    retainedTailMessageCount,
    projectionKey,
    ...(retainedMessageRefs?.length ? { retainedMessageRefs } : {}),
    ...(unsummarizedPrefixRefs?.length ? { unsummarizedPrefixRefs } : {}),
    ...(exactRetainedMessageRefs?.length ? { exactRetainedMessageRefs } : {}),
    ...(retainedMessageContentOverrides?.length ? { retainedMessageContentOverrides } : {}),
    ...(optionalString(raw.parentSegmentId) ? { parentSegmentId: optionalString(raw.parentSegmentId) } : {}),
  }
}

function parseReplacementCheckpoint(raw: unknown): ContextCompactionReplacementCheckpoint | undefined {
  if (!isRecord(raw)) return undefined
  return raw.kind === 'history-replacement' ? parseHistoryReplacement(raw) : undefined
}

function parseStructured(raw: unknown): ContextCompactionStructuredSummary | undefined {
  if (!isRecord(raw)) {
    return undefined
  }

  const entities = Array.isArray(raw.entities)
    ? raw.entities
      .filter(isRecord)
      .map((item) => {
        const name = nonEmptyString(item.name)
        const kind = nonEmptyString(item.kind)
        const summary = nonEmptyString(item.summary)
        return name && kind && summary ? { name, kind, summary } : null
      })
      .filter((item): item is ContextCompactionEntity => !!item)
    : undefined
  const longTaskHarness = sanitizeRuntimeLongTaskHarnessLines(raw.longTaskHarness)
  const safeResumeContext = sanitizeRuntimeLongTaskHarnessSafeResumeContext(raw.safeResumeContext)
  const finalAnswerContract = sanitizeRuntimeLongTaskFinalAnswerLines(raw.finalAnswerContract)
  const safeFinalAnswerContract = sanitizeRuntimeLongTaskFinalAnswerContract(raw.safeFinalAnswerContract)
  const longTaskReadback = sanitizeRuntimeLongTaskHarnessReadbackLines(raw.longTaskReadback)
  const safeLongTaskReadback = sanitizeRuntimeLongTaskHarnessReadbackCard(raw.safeLongTaskReadback)
  const hardGateContract = sanitizeRuntimeLongTaskFinalAnswerHardGateContractLines(raw.hardGateContract)
  const safeHardGateContract = sanitizeRuntimeLongTaskFinalAnswerHardGateContract(raw.safeHardGateContract)
  const hardGateReadiness = sanitizeRuntimeLongTaskFinalAnswerHardGateReadinessLines(raw.hardGateReadiness)
  const safeHardGateReadiness = sanitizeRuntimeLongTaskFinalAnswerHardGateReadiness(raw.safeHardGateReadiness)
  const longTaskSoftPolicy = sanitizeRuntimeLongTaskSoftPolicyLines(raw.longTaskSoftPolicy)
  const safeLongTaskSoftPolicy = sanitizeRuntimeLongTaskSoftPolicy(raw.safeLongTaskSoftPolicy)
  const toolReconciliation = sanitizeRuntimeLongTaskToolReconciliationLines(raw.toolReconciliation)
  const safeToolReconciliation = sanitizeRuntimeLongTaskToolReconciliation(raw.safeToolReconciliation)
  const decisionSnapshot = sanitizeRuntimeLongTaskDecisionSnapshotLines(raw.decisionSnapshot)
  const safeDecisionSnapshot = sanitizeRuntimeLongTaskDecisionSnapshot(raw.safeDecisionSnapshot)
  const declarationRequirement = sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirementLines(
    raw.declarationRequirement,
  )
  const safeDeclarationRequirement = sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirement(
    raw.safeDeclarationRequirement,
  )

  const structured: ContextCompactionStructuredSummary = {
    ...(optionalString(raw.taskGoal) ? { taskGoal: optionalString(raw.taskGoal) } : {}),
    ...(optionalString(raw.currentState) ? { currentState: optionalString(raw.currentState) } : {}),
    ...(stringList(raw.decisions) ? { decisions: stringList(raw.decisions) } : {}),
    ...(stringList(raw.completed) ? { completed: stringList(raw.completed) } : {}),
    ...(stringList(raw.openTasks) ? { openTasks: stringList(raw.openTasks) } : {}),
    ...(stringList(raw.evidence) ? { evidence: stringList(raw.evidence) } : {}),
    ...(stringList(raw.risks) ? { risks: stringList(raw.risks) } : {}),
    ...(stringList(raw.constraints) ? { constraints: stringList(raw.constraints) } : {}),
    ...(stringList(raw.continuityAnchors) ? { continuityAnchors: stringList(raw.continuityAnchors) } : {}),
    ...(stringList(raw.handoffNotes) ? { handoffNotes: stringList(raw.handoffNotes) } : {}),
    ...(stringList(raw.nextActions) ? { nextActions: stringList(raw.nextActions) } : {}),
    ...(stringList(raw.files) ? { files: stringList(raw.files) } : {}),
    ...(stringList(raw.activeFiles) ? { activeFiles: stringList(raw.activeFiles) } : {}),
    ...(stringList(raw.runtimeTodos) ? { runtimeTodos: stringList(raw.runtimeTodos) } : {}),
    ...(stringList(raw.qualityGates) ? { qualityGates: stringList(raw.qualityGates) } : {}),
    ...(stringList(raw.workflowRuns) ? { workflowRuns: stringList(raw.workflowRuns) } : {}),
    ...(stringList(raw.recoveryPolicies) ? { recoveryPolicies: stringList(raw.recoveryPolicies) } : {}),
    ...(stringList(raw.capabilityDelta) ? { capabilityDelta: stringList(raw.capabilityDelta) } : {}),
    ...(longTaskHarness.length ? { longTaskHarness } : {}),
    ...(safeResumeContext ? { safeResumeContext } : {}),
    ...(finalAnswerContract.length ? { finalAnswerContract } : {}),
    ...(safeFinalAnswerContract ? { safeFinalAnswerContract } : {}),
    ...(longTaskReadback.length ? { longTaskReadback } : {}),
    ...(safeLongTaskReadback ? { safeLongTaskReadback } : {}),
    ...(hardGateContract.length ? { hardGateContract } : {}),
    ...(safeHardGateContract ? { safeHardGateContract } : {}),
    ...(hardGateReadiness.length ? { hardGateReadiness } : {}),
    ...(safeHardGateReadiness ? { safeHardGateReadiness } : {}),
    ...(longTaskSoftPolicy.length ? { longTaskSoftPolicy } : {}),
    ...(safeLongTaskSoftPolicy ? { safeLongTaskSoftPolicy } : {}),
    ...(toolReconciliation.length ? { toolReconciliation } : {}),
    ...(safeToolReconciliation ? { safeToolReconciliation } : {}),
    ...(decisionSnapshot.length ? { decisionSnapshot } : {}),
    ...(safeDecisionSnapshot ? { safeDecisionSnapshot } : {}),
    ...(declarationRequirement.length ? { declarationRequirement } : {}),
    ...(safeDeclarationRequirement ? { safeDeclarationRequirement } : {}),
    ...(stringList(raw.restoreActions) ? { restoreActions: stringList(raw.restoreActions) } : {}),
    ...(entities && entities.length > 0 ? { entities } : {}),
  }

  return Object.keys(structured).length > 0 ? structured : undefined
}

function parseTokenStats(raw: unknown): ContextCompactionTokenStats | undefined {
  if (!isRecord(raw)) {
    return undefined
  }

  const stats: ContextCompactionTokenStats = {
    ...(optionalNumber(raw.sourceTokens) !== undefined ? { sourceTokens: optionalNumber(raw.sourceTokens) } : {}),
    ...(optionalNumber(raw.summaryTokens) !== undefined ? { summaryTokens: optionalNumber(raw.summaryTokens) } : {}),
    ...(optionalNumber(raw.inputTokensBefore) !== undefined ? { inputTokensBefore: optionalNumber(raw.inputTokensBefore) } : {}),
    ...(optionalNumber(raw.inputTokensAfter) !== undefined ? { inputTokensAfter: optionalNumber(raw.inputTokensAfter) } : {}),
  }

  return Object.keys(stats).length > 0 ? stats : undefined
}

function parseQuality(raw: unknown): ContextCompactionQuality | undefined {
  if (!isRecord(raw)) {
    return undefined
  }
  const status = optionalEnum(raw.status, qualityStatusSet)
  if (!status) {
    return undefined
  }
  const checkedBy = optionalEnum(raw.checkedBy, actorSet)
  const notes = optionalString(raw.notes)
  return {
    status,
    ...(checkedBy ? { checkedBy } : {}),
    ...(notes ? { notes } : {}),
  }
}

export function parseContextCompactionSegment(raw: unknown): ContextCompactionSegment | null {
  if (!isRecord(raw)) {
    return null
  }

  const version = raw.version
  const id = nonEmptyString(raw.id)
  const sessionId = nonEmptyString(raw.sessionId)
  const channel = optionalEnum(raw.channel, channelSet)
  const trigger = optionalEnum(raw.trigger, triggerSet)
  const scope = optionalEnum(raw.scope, scopeSet)
  const createdAt = nonEmptyString(raw.createdAt)
  const createdBy = optionalEnum(raw.createdBy, actorSet)
  const summary = nonEmptyString(raw.summary)

  if (version !== 1 || !id || !sessionId || !channel || !trigger || !scope || !createdAt || !createdBy || !summary) {
    return null
  }

  const sourceRefs = Array.isArray(raw.sourceRefs)
    ? raw.sourceRefs.map(parseSourceRef).filter((item): item is ContextCompactionSourceRef => !!item)
    : []

  const replacementCheckpoint = parseReplacementCheckpoint(raw.replacementCheckpoint)
  const summaryCoverage = parseSummaryCoverage(raw.summaryCoverage)
  if (raw.summaryCoverage !== undefined && !summaryCoverage) return null
  const parentSessionId = optionalString(raw.parentSessionId)
  const rootSessionId = optionalString(raw.rootSessionId)
  const range = parseRange(raw.range)
  const structured = parseStructured(raw.structured)
  const tokenStats = parseTokenStats(raw.tokenStats)
  const quality = parseQuality(raw.quality)
  const supersedesSegmentIds = stringList(raw.supersedesSegmentIds)
  return {
    version: 1,
    id,
    sessionId,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(rootSessionId ? { rootSessionId } : {}),
    channel,
    trigger,
    scope,
    createdAt,
    createdBy,
    sourceRefs,
    ...(range ? { range } : {}),
    ...(summaryCoverage ? { summaryCoverage } : {}),
    summary,
    ...(structured ? { structured } : {}),
    ...(replacementCheckpoint ? { replacementCheckpoint } : {}),
    ...(tokenStats ? { tokenStats } : {}),
    ...(quality ? { quality } : {}),
    ...(supersedesSegmentIds ? { supersedesSegmentIds } : {}),
  }
}

export function parseContextAttachmentEdge(raw: unknown): ContextAttachmentEdge | null {
  if (!isRecord(raw)) {
    return null
  }

  const version = raw.version
  const id = nonEmptyString(raw.id)
  const segmentId = nonEmptyString(raw.segmentId)
  const sessionId = nonEmptyString(raw.sessionId)
  const targetKind = optionalEnum(raw.targetKind, new Set<ContextAttachmentTargetKind>([
    'session',
    'session_thread',
    'plan',
    'plan_step',
    'context_node',
    'document_chunk',
  ]))
  const targetId = nonEmptyString(raw.targetId)
  const relation = optionalEnum(raw.relation, new Set<ContextAttachmentRelation>([
    'summarizes',
    'supports',
    'handoff',
    'archive',
    'supersedes',
    'distills',
  ]))
  const visibility = optionalEnum(raw.visibility, new Set<ContextAttachmentVisibility>([
    'default',
    'collapsed',
    'hidden_until_recalled',
  ]))
  const priority = optionalEnum(raw.priority, new Set<ContextAttachmentPriority>([
    'low',
    'normal',
    'high',
  ]))

  if (version !== 1 || !id || !segmentId || !sessionId || !targetKind || !targetId || !relation || !visibility || !priority) {
    return null
  }

  return {
    version: 1,
    id,
    segmentId,
    sessionId,
    targetKind,
    targetId,
    relation,
    visibility,
    priority,
  }
}

export function parseContextCompactionLedgerSnapshot(raw: unknown): ContextCompactionLedgerSnapshot | null {
  if (!isRecord(raw) || raw.version !== 1 || typeof raw.updatedAt !== 'number') {
    return null
  }

  return {
    version: 1,
    updatedAt: raw.updatedAt,
    segments: Array.isArray(raw.segments)
      ? raw.segments.map(parseContextCompactionSegment).filter((item): item is ContextCompactionSegment => !!item)
      : [],
    attachmentEdges: Array.isArray(raw.attachmentEdges)
      ? raw.attachmentEdges.map(parseContextAttachmentEdge).filter((item): item is ContextAttachmentEdge => !!item)
      : [],
  }
}

function firstSourceRef(segment: ContextCompactionSegment, kind: ContextCompactionSourceKind): ContextCompactionSourceRef | undefined {
  return segment.sourceRefs.find((ref) => ref.kind === kind)
}

function sourceTargetId(ref: ContextCompactionSourceRef | undefined): string | undefined {
  return ref?.id ?? ref?.path
}

export function createDefaultContextAttachmentEdge(segment: ContextCompactionSegment): ContextAttachmentEdge {
  const planStepTarget = sourceTargetId(firstSourceRef(segment, 'plan_step'))
  const contextNodeTarget = sourceTargetId(firstSourceRef(segment, 'context_node'))
  const documentChunkTarget = sourceTargetId(firstSourceRef(segment, 'document_chunk'))

  let targetKind: ContextAttachmentTargetKind = 'session_thread'
  let targetId = segment.sessionId
  let relation: ContextAttachmentRelation = 'summarizes'
  let visibility: ContextAttachmentVisibility = 'collapsed'
  let priority: ContextAttachmentPriority = 'normal'

  if (segment.channel === 'active_compaction') {
    if (planStepTarget) {
      targetKind = 'plan_step'
      targetId = planStepTarget
    } else if (contextNodeTarget) {
      targetKind = 'context_node'
      targetId = contextNodeTarget
    } else if (documentChunkTarget) {
      targetKind = 'document_chunk'
      targetId = documentChunkTarget
    }
    visibility = 'default'
    priority = 'high'
  } else if (segment.channel === 'archive_compaction') {
    targetKind = 'session'
    targetId = segment.sessionId
    relation = 'archive'
    visibility = 'hidden_until_recalled'
    priority = 'low'
  } else if (segment.channel === 'distillation_compaction') {
    if (documentChunkTarget) {
      targetKind = 'document_chunk'
      targetId = documentChunkTarget
    } else if (contextNodeTarget) {
      targetKind = 'context_node'
      targetId = contextNodeTarget
    }
    relation = 'distills'
    visibility = 'collapsed'
    priority = 'normal'
  }

  return {
    version: 1,
    id: `edge:${segment.id}:${targetKind}:${targetId}:${relation}`,
    segmentId: segment.id,
    sessionId: segment.sessionId,
    targetKind,
    targetId,
    relation,
    visibility,
    priority,
  }
}

function isRejectedOrStale(segment: ContextCompactionSegment): boolean {
  return segment.quality?.status === 'rejected' || segment.quality?.status === 'superseded'
}

function createdAtMs(segment: ContextCompactionSegment): number {
  const parsed = Date.parse(segment.createdAt)
  return Number.isFinite(parsed) ? parsed : 0
}

function edgeMatchesActiveFocus(edge: ContextAttachmentEdge, input: ContextCompactionAssemblyInput): boolean {
  if (edge.targetKind === 'plan_step') {
    return !!input.currentPlanStepId && edge.targetId === input.currentPlanStepId
  }
  if (edge.targetKind === 'context_node') {
    return !!input.activeContextNodeIds?.includes(edge.targetId)
  }
  if (edge.targetKind === 'document_chunk') {
    return !!input.activeDocumentChunkIds?.includes(edge.targetId)
  }
  if (edge.targetKind === 'session' || edge.targetKind === 'session_thread') {
    return edge.targetId === input.currentSessionId
  }
  return false
}

function scoreSegment(
  segment: ContextCompactionSegment,
  input: ContextCompactionAssemblyInput,
  edges: ContextAttachmentEdge[],
): ContextCompactionRankedSegment | null {
  if (isRejectedOrStale(segment)) {
    return null
  }

  const pinned = input.pinnedSegmentIds?.includes(segment.id) ?? false
  const sameSession = segment.sessionId === input.currentSessionId
  const childOfCurrent = segment.parentSessionId === input.currentSessionId
  const sameRoot = !!input.rootSessionId && segment.rootSessionId === input.rootSessionId
  const matchingEdges = edges.filter((edge) => edge.segmentId === segment.id && edgeMatchesActiveFocus(edge, input))

  if (!pinned && !sameSession && !childOfCurrent && !sameRoot && matchingEdges.length === 0) {
    return null
  }

  let score = 0
  const reasons: string[] = []

  if (pinned) {
    score += 100
    reasons.push('pinned')
  }
  if (sameSession) {
    score += 24
    reasons.push('same_session')
  } else if (childOfCurrent) {
    score += 22
    reasons.push('child_session')
  } else if (sameRoot) {
    score += 8
    reasons.push('same_root')
  }

  if (matchingEdges.length > 0) {
    score += 36
    reasons.push('active_attachment')
  }

  if (segment.channel === 'active_compaction') {
    score += 30
    reasons.push('active_compaction')
  } else if (segment.channel === 'passive_runtime_compaction') {
    if (!sameSession && !pinned) {
      return null
    }
    score += 28
    reasons.push('runtime_safety')
  } else if (segment.channel === 'distillation_compaction') {
    if (matchingEdges.length === 0 && !pinned && !input.includeArchive) {
      return null
    }
    score += matchingEdges.length > 0 ? 30 : 10
    reasons.push('distillation')
  } else if (segment.channel === 'archive_compaction') {
    if (!input.includeArchive && !pinned) {
      return null
    }
    score += input.includeArchive ? 10 : 4
    reasons.push('archive')
  }

  if (segment.quality?.status === 'verified') {
    score += 8
    reasons.push('verified')
  }

  return {
    segment,
    score,
    reasons,
  }
}

export function rankContextCompactionSegmentsForAssembly(input: ContextCompactionAssemblyInput): ContextCompactionRankedSegment[] {
  const edges = input.attachmentEdges ?? []
  return input.segments
    .map((segment) => scoreSegment(segment, input, edges))
    .filter((item): item is ContextCompactionRankedSegment => !!item)
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score
      }
      return createdAtMs(right.segment) - createdAtMs(left.segment)
    })
}

export function selectContextCompactionSegmentsForAssembly(input: ContextCompactionAssemblyInput): ContextCompactionSegment[] {
  const maxSegments = Math.max(1, input.maxSegments ?? CONTEXT_COMPACTION_ASSEMBLY_LIMIT)
  const maxPassive = Math.max(0, input.maxPassiveRuntimeSegments ?? CONTEXT_COMPACTION_PASSIVE_SEGMENT_LIMIT)
  const selected: ContextCompactionSegment[] = []
  let passiveCount = 0

  for (const ranked of rankContextCompactionSegmentsForAssembly(input)) {
    if (ranked.segment.channel === 'passive_runtime_compaction') {
      if (passiveCount >= maxPassive) {
        continue
      }
      passiveCount += 1
    }
    selected.push(ranked.segment)
    if (selected.length >= maxSegments) {
      break
    }
  }

  return selected
}
