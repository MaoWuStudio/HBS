// SPDX-License-Identifier: MPL-2.0
import {
  createCheckpointStaleRecoveryPolicy,
  formatRuntimeRecoveryPolicyForModel,
  parseRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '../recoveryPolicy'
import {
  sanitizeRuntimeLongTaskHarnessActionHints,
  type RuntimeLongTaskHarnessActionHints,
} from './runtimeLongTaskHarnessActionHints'
import {
  sanitizeRuntimeLongTaskFinalAnswerSoftGuard,
  type RuntimeLongTaskFinalAnswerSoftGuard,
} from './runtimeLongTaskFinalAnswerSoftGuard'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun,
  type RuntimeLongTaskFinalAnswerHardGateDryRun,
} from './runtimeLongTaskFinalAnswerHardGateDryRun'
import {
  isRuntimeLongTaskCompletionClaimMismatchDetection,
  sanitizeRuntimeLongTaskCompletionClaimDetection,
  type RuntimeLongTaskCompletionClaimDetection,
} from './runtimeLongTaskCompletionClaimDetector'
import {
  sanitizeRuntimeLongTaskDecisionSnapshot,
  sanitizeRuntimeLongTaskDecisionSnapshotLines,
  type RuntimeLongTaskDecisionSnapshot,
} from './runtimeLongTaskDecisionSnapshot'
import {
  sanitizeRuntimeLongTaskToolReconciliation,
  sanitizeRuntimeLongTaskToolReconciliationLines,
  type RuntimeLongTaskToolReconciliation,
} from './runtimeLongTaskToolReconciliation'
import {
  sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirement,
  type RuntimeLongTaskFinalAnswerDeclarationRequirement,
} from './runtimeLongTaskFinalAnswerDeclarationRequirement'
import {
  sanitizeRuntimeLongTaskAuthorityEvidenceSource,
  type RuntimeLongTaskAuthorityEvidenceSource,
} from '../runtimeLongTaskAuthorityEvidenceSource'

const TOOL_RECONCILIATION_RECOVERY_GUIDANCE = 'Resolve tool/todo/quality reconciliation requirements before claiming completion; if they remain unresolved, state blocked or unverified instead of completed.'
const DECISION_SNAPSHOT_RECOVERY_GUIDANCE = 'Address unresolved decision snapshot requirements before claiming completion; if they remain unresolved, state blocked or unverified instead of completed.'

export const RUNTIME_TURN_CHECKPOINT_METADATA_KEY = 'runtimeTurnCheckpoint'
export const RUNTIME_TURN_CHECKPOINT_VERSION = 1
export const RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION = 1

export type RuntimeTurnCheckpointStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'superseded'

export interface RuntimeTurnCheckpointSnapshot {
  version: typeof RUNTIME_TURN_CHECKPOINT_VERSION
  id: string
  sessionId: string
  status: RuntimeTurnCheckpointStatus
  createdAt: string
  updatedAt: string
  workspacePath?: string
  backendType?: string
  apiProvider?: string
  model?: string
  historyMessageCount: number
  retainedMessageCount: number
  estimatedInputTokens: number
  estimatedRetainedTokens: number
  compactionSegmentIds: string[]
  supersedesCheckpointIds?: string[]
  supersededByCheckpointId?: string
  recoverySourceCheckpointId?: string
  recoveryPromptInjectedAt?: string
  currentUserPreview?: string
  responsePreview?: string
  errorMessage?: string
  reason?: string
  recoveryPolicy?: RuntimeRecoveryPolicy
  longTaskHarness?: RuntimeLongTaskHarnessActionHints
  longTaskFinalAnswerGuard?: RuntimeLongTaskFinalAnswerSoftGuard
  longTaskFinalAnswerHardGateDryRun?: RuntimeLongTaskFinalAnswerHardGateDryRun
  longTaskFinalAnswerCompletionClaimDetection?: RuntimeLongTaskCompletionClaimDetection
  longTaskToolReconciliation?: RuntimeLongTaskToolReconciliation
  longTaskDecisionSnapshot?: RuntimeLongTaskDecisionSnapshot
  longTaskFinalAnswerDeclarationRequirement?: RuntimeLongTaskFinalAnswerDeclarationRequirement
  longTaskAuthorityEvidenceSource?: RuntimeLongTaskAuthorityEvidenceSource
}

export type RuntimeTurnCheckpointHistoryEvent =
  | 'snapshot'
  | 'tombstone'

export interface RuntimeTurnCheckpointHistoryEntry {
  version: typeof RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION
  id: string
  sessionId: string
  checkpointId: string
  event: RuntimeTurnCheckpointHistoryEvent
  status: RuntimeTurnCheckpointStatus
  recordedAt: string
  checkpoint: RuntimeTurnCheckpointSnapshot
  supersededByCheckpointId?: string
  reason?: string
}

export interface RuntimeTurnCheckpointHistoryLedger {
  version: typeof RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION
  sessionId: string
  updatedAt: string
  entries: RuntimeTurnCheckpointHistoryEntry[]
}

export interface CreateRuntimeTurnCheckpointInput {
  id?: string
  sessionId: string
  createdAt?: Date | number | string
  workspacePath?: string | null
  backendType?: string | null
  apiProvider?: string | null
  model?: string | null
  historyMessageCount: number
  retainedMessageCount: number
  estimatedInputTokens: number
  estimatedRetainedTokens: number
  compactionSegmentIds?: string[]
  supersedesCheckpointIds?: string[]
  recoverySourceCheckpointId?: string
  recoveryPromptInjectedAt?: Date | number | string
  currentUserContent?: string
  longTaskHarness?: RuntimeLongTaskHarnessActionHints | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeInteger(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : undefined
}

function normalizeTimestamp(value: Date | number | string | undefined): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
  }
  return new Date().toISOString()
}

function normalizeStatus(value: unknown): RuntimeTurnCheckpointStatus | undefined {
  return value === 'running'
    || value === 'completed'
    || value === 'failed'
    || value === 'cancelled'
    || value === 'superseded'
    ? value
    : undefined
}

function normalizeHistoryEvent(value: unknown): RuntimeTurnCheckpointHistoryEvent | undefined {
  return value === 'snapshot' || value === 'tombstone' ? value : undefined
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value
    .map((item) => normalizeString(item))
    .filter((item): item is string => Boolean(item)))]
}

function preview(value: string | undefined, max = 500): string | undefined {
  const normalized = value?.replace(/\s+/g, ' ').trim()
  if (!normalized) return undefined
  return normalized.length > max ? `${normalized.slice(0, max - 3)}...` : normalized
}

function createCheckpointId(sessionId: string, createdAt: string) {
  return `runtime-turn-${sessionId.replace(/[^a-z0-9_-]+/giu, '-').slice(0, 48)}-${Date.parse(createdAt).toString(36)}`
}

function createHistoryEntryId(input: {
  sessionId: string
  checkpointId: string
  event: RuntimeTurnCheckpointHistoryEvent
  status: RuntimeTurnCheckpointStatus
  recordedAt: string
}) {
  const safeSessionId = input.sessionId.replace(/[^a-z0-9_-]+/giu, '-').slice(0, 32) || 'session'
  return [
    'runtime-turn-history',
    safeSessionId,
    input.checkpointId.replace(/[^a-z0-9_-]+/giu, '-').slice(0, 48),
    input.event,
    input.status,
    Date.parse(input.recordedAt).toString(36),
  ].join('-')
}

export function createRuntimeTurnCheckpoint(
  input: CreateRuntimeTurnCheckpointInput,
): RuntimeTurnCheckpointSnapshot {
  const createdAt = normalizeTimestamp(input.createdAt)
  return {
    version: RUNTIME_TURN_CHECKPOINT_VERSION,
    id: normalizeString(input.id) ?? createCheckpointId(input.sessionId, createdAt),
    sessionId: input.sessionId,
    status: 'running',
    createdAt,
    updatedAt: createdAt,
    ...(normalizeString(input.workspacePath) ? { workspacePath: normalizeString(input.workspacePath) } : {}),
    ...(normalizeString(input.backendType) ? { backendType: normalizeString(input.backendType) } : {}),
    ...(normalizeString(input.apiProvider) ? { apiProvider: normalizeString(input.apiProvider) } : {}),
    ...(normalizeString(input.model) ? { model: normalizeString(input.model) } : {}),
    historyMessageCount: Math.max(0, Math.round(input.historyMessageCount)),
    retainedMessageCount: Math.max(0, Math.round(input.retainedMessageCount)),
    estimatedInputTokens: Math.max(0, Math.round(input.estimatedInputTokens)),
    estimatedRetainedTokens: Math.max(0, Math.round(input.estimatedRetainedTokens)),
    compactionSegmentIds: normalizeStringList(input.compactionSegmentIds),
    ...(normalizeStringList(input.supersedesCheckpointIds).length
      ? { supersedesCheckpointIds: normalizeStringList(input.supersedesCheckpointIds) }
      : {}),
    ...(normalizeString(input.recoverySourceCheckpointId)
      ? { recoverySourceCheckpointId: normalizeString(input.recoverySourceCheckpointId) }
      : {}),
    ...(input.recoveryPromptInjectedAt !== undefined
      ? { recoveryPromptInjectedAt: normalizeTimestamp(input.recoveryPromptInjectedAt) }
      : {}),
    ...(preview(input.currentUserContent) ? { currentUserPreview: preview(input.currentUserContent) } : {}),
    ...(sanitizeRuntimeLongTaskHarnessActionHints(input.longTaskHarness)
      ? { longTaskHarness: sanitizeRuntimeLongTaskHarnessActionHints(input.longTaskHarness)! }
      : {}),
  }
}

export function updateRuntimeTurnCheckpointStatus(
  checkpoint: RuntimeTurnCheckpointSnapshot,
  status: RuntimeTurnCheckpointStatus,
  options: {
    updatedAt?: Date | number | string
    responseText?: string
    errorMessage?: string
    reason?: string
    recoveryPolicy?: RuntimeRecoveryPolicy
    longTaskHarness?: RuntimeLongTaskHarnessActionHints | null
    longTaskFinalAnswerGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null
    longTaskFinalAnswerHardGateDryRun?: RuntimeLongTaskFinalAnswerHardGateDryRun | null
    longTaskFinalAnswerCompletionClaimDetection?: RuntimeLongTaskCompletionClaimDetection | null
    longTaskToolReconciliation?: RuntimeLongTaskToolReconciliation | null
    longTaskDecisionSnapshot?: RuntimeLongTaskDecisionSnapshot | null
    longTaskFinalAnswerDeclarationRequirement?: RuntimeLongTaskFinalAnswerDeclarationRequirement | null
    longTaskAuthorityEvidenceSource?: RuntimeLongTaskAuthorityEvidenceSource | null
  } = {},
): RuntimeTurnCheckpointSnapshot {
  const longTaskHarness = sanitizeRuntimeLongTaskHarnessActionHints(options.longTaskHarness)
  const longTaskFinalAnswerGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(options.longTaskFinalAnswerGuard)
  const longTaskFinalAnswerHardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(
    options.longTaskFinalAnswerHardGateDryRun,
    { softGuard: longTaskFinalAnswerGuard },
  )
  const sanitizedLongTaskFinalAnswerCompletionClaimDetection = longTaskFinalAnswerGuard || longTaskFinalAnswerHardGateDryRun
    ? sanitizeRuntimeLongTaskCompletionClaimDetection(
      options.longTaskFinalAnswerCompletionClaimDetection,
      {
        softGuard: longTaskFinalAnswerGuard,
        hardGateDryRun: longTaskFinalAnswerHardGateDryRun,
      },
    )
    : undefined
  const longTaskFinalAnswerCompletionClaimDetection = isRuntimeLongTaskCompletionClaimMismatchDetection(
    sanitizedLongTaskFinalAnswerCompletionClaimDetection,
  )
    ? sanitizedLongTaskFinalAnswerCompletionClaimDetection
    : undefined
  const longTaskToolReconciliation = sanitizeRuntimeLongTaskToolReconciliation(
    options.longTaskToolReconciliation,
  )
  const longTaskDecisionSnapshot = sanitizeRuntimeLongTaskDecisionSnapshot(
    options.longTaskDecisionSnapshot,
    {
      finalAnswerSoftGuard: longTaskFinalAnswerGuard,
      hardGateDryRun: longTaskFinalAnswerHardGateDryRun,
      completionClaimDetection: longTaskFinalAnswerCompletionClaimDetection,
      toolReconciliation: longTaskToolReconciliation,
    },
  )
  const longTaskFinalAnswerDeclarationRequirement = sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirement(
    options.longTaskFinalAnswerDeclarationRequirement,
  )
  const longTaskAuthorityEvidenceSource = sanitizeRuntimeLongTaskAuthorityEvidenceSource(
    options.longTaskAuthorityEvidenceSource,
  )
  return {
    ...checkpoint,
    status,
    updatedAt: normalizeTimestamp(options.updatedAt),
    ...(preview(options.responseText) ? { responsePreview: preview(options.responseText) } : {}),
    ...(preview(options.errorMessage) ? { errorMessage: preview(options.errorMessage) } : {}),
    ...(preview(options.reason, 240) ? { reason: preview(options.reason, 240) } : {}),
    ...(parseRuntimeRecoveryPolicy(options.recoveryPolicy) ? { recoveryPolicy: options.recoveryPolicy } : {}),
    ...(longTaskHarness ? { longTaskHarness } : {}),
    ...(longTaskFinalAnswerGuard ? { longTaskFinalAnswerGuard } : {}),
    ...(longTaskFinalAnswerHardGateDryRun ? { longTaskFinalAnswerHardGateDryRun } : {}),
    ...(longTaskFinalAnswerCompletionClaimDetection ? { longTaskFinalAnswerCompletionClaimDetection } : {}),
    ...(longTaskToolReconciliation ? { longTaskToolReconciliation } : {}),
    ...(longTaskDecisionSnapshot ? { longTaskDecisionSnapshot } : {}),
    ...(longTaskFinalAnswerDeclarationRequirement ? { longTaskFinalAnswerDeclarationRequirement } : {}),
    ...(longTaskAuthorityEvidenceSource ? { longTaskAuthorityEvidenceSource } : {}),
  }
}

export function updateRuntimeTurnCheckpointLongTaskHarness(
  checkpoint: RuntimeTurnCheckpointSnapshot,
  longTaskHarness: RuntimeLongTaskHarnessActionHints | null | undefined,
  options: {
    updatedAt?: Date | number | string
  } = {},
): RuntimeTurnCheckpointSnapshot {
  const safeLongTaskHarness = sanitizeRuntimeLongTaskHarnessActionHints(longTaskHarness)
  return {
    ...checkpoint,
    updatedAt: normalizeTimestamp(options.updatedAt),
    ...(safeLongTaskHarness ? { longTaskHarness: safeLongTaskHarness } : {}),
  }
}

export function parseRuntimeTurnCheckpoint(raw: unknown): RuntimeTurnCheckpointSnapshot | null {
  if (!isRecord(raw) || raw.version !== RUNTIME_TURN_CHECKPOINT_VERSION) {
    return null
  }
  const id = normalizeString(raw.id)
  const sessionId = normalizeString(raw.sessionId)
  const status = normalizeStatus(raw.status)
  const createdAt = normalizeString(raw.createdAt)
  const updatedAt = normalizeString(raw.updatedAt)
  const historyMessageCount = normalizeInteger(raw.historyMessageCount)
  const retainedMessageCount = normalizeInteger(raw.retainedMessageCount)
  const estimatedInputTokens = normalizeInteger(raw.estimatedInputTokens)
  const estimatedRetainedTokens = normalizeInteger(raw.estimatedRetainedTokens)
  if (
    !id
    || !sessionId
    || !status
    || !createdAt
    || !updatedAt
    || historyMessageCount === undefined
    || retainedMessageCount === undefined
    || estimatedInputTokens === undefined
    || estimatedRetainedTokens === undefined
  ) {
    return null
  }
  const longTaskFinalAnswerGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(raw.longTaskFinalAnswerGuard)
  const longTaskFinalAnswerHardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(
    raw.longTaskFinalAnswerHardGateDryRun,
    { softGuard: longTaskFinalAnswerGuard },
  )
  const sanitizedLongTaskFinalAnswerCompletionClaimDetection = longTaskFinalAnswerGuard || longTaskFinalAnswerHardGateDryRun
    ? sanitizeRuntimeLongTaskCompletionClaimDetection(
      raw.longTaskFinalAnswerCompletionClaimDetection,
      {
        softGuard: longTaskFinalAnswerGuard,
        hardGateDryRun: longTaskFinalAnswerHardGateDryRun,
      },
    )
    : undefined
  const longTaskFinalAnswerCompletionClaimDetection = isRuntimeLongTaskCompletionClaimMismatchDetection(
    sanitizedLongTaskFinalAnswerCompletionClaimDetection,
  )
    ? sanitizedLongTaskFinalAnswerCompletionClaimDetection
    : undefined
  const longTaskToolReconciliation = sanitizeRuntimeLongTaskToolReconciliation(raw.longTaskToolReconciliation)
  const longTaskDecisionSnapshot = sanitizeRuntimeLongTaskDecisionSnapshot(
    raw.longTaskDecisionSnapshot,
    {
      finalAnswerSoftGuard: longTaskFinalAnswerGuard,
      hardGateDryRun: longTaskFinalAnswerHardGateDryRun,
      completionClaimDetection: longTaskFinalAnswerCompletionClaimDetection,
      toolReconciliation: longTaskToolReconciliation,
    },
  )
  const longTaskFinalAnswerDeclarationRequirement = sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirement(
    raw.longTaskFinalAnswerDeclarationRequirement,
  )
  const longTaskAuthorityEvidenceSource = sanitizeRuntimeLongTaskAuthorityEvidenceSource(
    raw.longTaskAuthorityEvidenceSource,
  )
  return {
    version: RUNTIME_TURN_CHECKPOINT_VERSION,
    id,
    sessionId,
    status,
    createdAt,
    updatedAt,
    ...(normalizeString(raw.workspacePath) ? { workspacePath: normalizeString(raw.workspacePath) } : {}),
    ...(normalizeString(raw.backendType) ? { backendType: normalizeString(raw.backendType) } : {}),
    ...(normalizeString(raw.apiProvider) ? { apiProvider: normalizeString(raw.apiProvider) } : {}),
    ...(normalizeString(raw.model) ? { model: normalizeString(raw.model) } : {}),
    historyMessageCount,
    retainedMessageCount,
    estimatedInputTokens,
    estimatedRetainedTokens,
    compactionSegmentIds: normalizeStringList(raw.compactionSegmentIds),
    ...(normalizeStringList(raw.supersedesCheckpointIds).length
      ? { supersedesCheckpointIds: normalizeStringList(raw.supersedesCheckpointIds) }
      : {}),
    ...(normalizeString(raw.supersededByCheckpointId)
      ? { supersededByCheckpointId: normalizeString(raw.supersededByCheckpointId) }
      : {}),
    ...(normalizeString(raw.recoverySourceCheckpointId)
      ? { recoverySourceCheckpointId: normalizeString(raw.recoverySourceCheckpointId) }
      : {}),
    ...(normalizeString(raw.recoveryPromptInjectedAt)
      ? { recoveryPromptInjectedAt: normalizeString(raw.recoveryPromptInjectedAt) }
      : {}),
    ...(normalizeString(raw.currentUserPreview) ? { currentUserPreview: normalizeString(raw.currentUserPreview) } : {}),
    ...(normalizeString(raw.responsePreview) ? { responsePreview: normalizeString(raw.responsePreview) } : {}),
    ...(normalizeString(raw.errorMessage) ? { errorMessage: normalizeString(raw.errorMessage) } : {}),
    ...(normalizeString(raw.reason) ? { reason: normalizeString(raw.reason) } : {}),
    ...(parseRuntimeRecoveryPolicy(raw.recoveryPolicy) ? { recoveryPolicy: parseRuntimeRecoveryPolicy(raw.recoveryPolicy)! } : {}),
    ...(sanitizeRuntimeLongTaskHarnessActionHints(raw.longTaskHarness)
      ? { longTaskHarness: sanitizeRuntimeLongTaskHarnessActionHints(raw.longTaskHarness)! }
      : {}),
    ...(longTaskFinalAnswerGuard ? { longTaskFinalAnswerGuard } : {}),
    ...(longTaskFinalAnswerHardGateDryRun ? { longTaskFinalAnswerHardGateDryRun } : {}),
    ...(longTaskFinalAnswerCompletionClaimDetection ? { longTaskFinalAnswerCompletionClaimDetection } : {}),
    ...(longTaskToolReconciliation ? { longTaskToolReconciliation } : {}),
    ...(longTaskDecisionSnapshot ? { longTaskDecisionSnapshot } : {}),
    ...(longTaskFinalAnswerDeclarationRequirement ? { longTaskFinalAnswerDeclarationRequirement } : {}),
    ...(longTaskAuthorityEvidenceSource ? { longTaskAuthorityEvidenceSource } : {}),
  }
}

export function createRuntimeTurnCheckpointHistoryEntry(input: {
  checkpoint: RuntimeTurnCheckpointSnapshot
  event?: RuntimeTurnCheckpointHistoryEvent
  recordedAt?: Date | number | string
  supersededByCheckpointId?: string
  reason?: string
}): RuntimeTurnCheckpointHistoryEntry {
  const checkpoint = parseRuntimeTurnCheckpoint(input.checkpoint)
  if (!checkpoint) {
    throw new Error('Invalid runtime turn checkpoint history checkpoint')
  }
  const event = input.event ?? 'snapshot'
  const recordedAt = normalizeTimestamp(input.recordedAt)
  return {
    version: RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION,
    id: createHistoryEntryId({
      sessionId: checkpoint.sessionId,
      checkpointId: checkpoint.id,
      event,
      status: checkpoint.status,
      recordedAt,
    }),
    sessionId: checkpoint.sessionId,
    checkpointId: checkpoint.id,
    event,
    status: checkpoint.status,
    recordedAt,
    checkpoint,
    ...(normalizeString(input.supersededByCheckpointId)
      ? { supersededByCheckpointId: normalizeString(input.supersededByCheckpointId) }
      : {}),
    ...(preview(input.reason, 240) ? { reason: preview(input.reason, 240) } : {}),
  }
}

export function parseRuntimeTurnCheckpointHistoryEntry(raw: unknown): RuntimeTurnCheckpointHistoryEntry | null {
  if (!isRecord(raw) || raw.version !== RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION) {
    return null
  }
  const id = normalizeString(raw.id)
  const sessionId = normalizeString(raw.sessionId)
  const checkpointId = normalizeString(raw.checkpointId)
  const event = normalizeHistoryEvent(raw.event)
  const status = normalizeStatus(raw.status)
  const recordedAt = normalizeString(raw.recordedAt)
  const checkpoint = parseRuntimeTurnCheckpoint(raw.checkpoint)
  if (!id || !sessionId || !checkpointId || !event || !status || !recordedAt || !checkpoint) {
    return null
  }
  return {
    version: RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION,
    id,
    sessionId,
    checkpointId,
    event,
    status,
    recordedAt,
    checkpoint,
    ...(normalizeString(raw.supersededByCheckpointId)
      ? { supersededByCheckpointId: normalizeString(raw.supersededByCheckpointId) }
      : {}),
    ...(normalizeString(raw.reason) ? { reason: normalizeString(raw.reason) } : {}),
  }
}

export function parseRuntimeTurnCheckpointHistoryLedger(raw: unknown): RuntimeTurnCheckpointHistoryLedger | null {
  if (!isRecord(raw) || raw.version !== RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION) {
    return null
  }
  const sessionId = normalizeString(raw.sessionId)
  const updatedAt = normalizeString(raw.updatedAt)
  if (!sessionId || !updatedAt) {
    return null
  }
  return {
    version: RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION,
    sessionId,
    updatedAt,
    entries: Array.isArray(raw.entries)
      ? raw.entries
        .map(parseRuntimeTurnCheckpointHistoryEntry)
        .filter((entry): entry is RuntimeTurnCheckpointHistoryEntry => Boolean(entry))
      : [],
  }
}

export function isRuntimeTurnCheckpointRecoverable(
  checkpoint: RuntimeTurnCheckpointSnapshot | null | undefined,
): checkpoint is RuntimeTurnCheckpointSnapshot {
  return checkpoint?.status === 'running'
    || checkpoint?.status === 'failed'
    || checkpoint?.status === 'cancelled'
}

export function markRuntimeTurnCheckpointSuperseded(
  checkpoint: RuntimeTurnCheckpointSnapshot,
  options: {
    supersededByCheckpointId?: string
    updatedAt?: Date | number | string
    reason?: string
  } = {},
): RuntimeTurnCheckpointSnapshot {
  return {
    ...checkpoint,
    status: 'superseded',
    updatedAt: normalizeTimestamp(options.updatedAt),
    ...(normalizeString(options.supersededByCheckpointId)
      ? { supersededByCheckpointId: normalizeString(options.supersededByCheckpointId) }
      : {}),
    ...(preview(options.reason, 240) ? { reason: preview(options.reason, 240) } : {}),
    recoveryPolicy: createCheckpointStaleRecoveryPolicy({
      sessionId: checkpoint.sessionId,
      checkpointId: checkpoint.id,
      status: checkpoint.status,
      supersededByCheckpointId: options.supersededByCheckpointId,
      reason: options.reason ?? 'A newer runtime turn superseded this checkpoint.',
    }),
  }
}

export function formatRuntimeTurnCheckpointRecoveryPrompt(
  checkpoint: RuntimeTurnCheckpointSnapshot | null | undefined,
  options: {
    now?: Date | number | string
  } = {},
): string | undefined {
  if (!isRuntimeTurnCheckpointRecoverable(checkpoint)) {
    return undefined
  }

  const lines = [
    '[HongBaoShu Runtime Checkpoint Recovery]',
    `Previous runtime turn checkpoint: ${checkpoint.id}`,
    `Previous status: ${checkpoint.status}`,
    checkpoint.workspacePath ? `Workspace: ${checkpoint.workspacePath}` : null,
    `Last updated: ${checkpoint.updatedAt}`,
    `History messages: ${checkpoint.historyMessageCount}; retained messages: ${checkpoint.retainedMessageCount}; estimated retained tokens: ${checkpoint.estimatedRetainedTokens}`,
    checkpoint.compactionSegmentIds.length
      ? `Related compaction segments: ${checkpoint.compactionSegmentIds.join(', ')}`
      : null,
    checkpoint.currentUserPreview ? `Previous user request: ${checkpoint.currentUserPreview}` : null,
    checkpoint.responsePreview ? `Previous partial response: ${checkpoint.responsePreview}` : null,
    checkpoint.errorMessage ? `Previous error: ${checkpoint.errorMessage}` : null,
    checkpoint.reason ? `Previous reason: ${checkpoint.reason}` : null,
    checkpoint.recoveryPolicy ? formatRuntimeRecoveryPolicyForModel(checkpoint.recoveryPolicy) : null,
    checkpoint.longTaskHarness?.lastSafeActionRef
      ? `Last safe action ref: ${checkpoint.longTaskHarness.lastSafeActionRef}`
      : null,
    checkpoint.longTaskHarness?.sideEffectRefs.length
      ? `Do-not-repeat side-effect refs: ${checkpoint.longTaskHarness.sideEffectRefs.join(', ')}`
      : null,
    ...toolReconciliationRecoveryLines(checkpoint),
    ...decisionSnapshotRecoveryLines(checkpoint),
    ...unresolvedLongTaskRecoveryGuidanceLines(checkpoint),
    `Recovery prompt injected at: ${normalizeTimestamp(options.now)}`,
    '',
    'Use this only as continuity state. If the current user request changes direction, follow the current request.',
    'Do not repeat destructive writes, deletes, command execution, network calls, or approvals merely because they appeared in the checkpoint.',
    'If continuing the prior work, resume from the latest safe point and explain only user-relevant recovery details.',
  ].filter((line): line is string => Boolean(line))

  return lines.join('\n')
}

function decisionSnapshotRecoveryLines(checkpoint: RuntimeTurnCheckpointSnapshot) {
  const decisionSnapshotLines = sanitizeRuntimeLongTaskDecisionSnapshotLines(
    checkpoint.longTaskDecisionSnapshot?.safeSummaryLines,
  )
  return decisionSnapshotLines.length
    ? [
        'Decision snapshot:',
        ...decisionSnapshotLines,
      ]
    : []
}

function toolReconciliationRecoveryLines(checkpoint: RuntimeTurnCheckpointSnapshot) {
  const reconciliationLines = sanitizeRuntimeLongTaskToolReconciliationLines(
    checkpoint.longTaskToolReconciliation?.safeSummaryLines,
  )
  return reconciliationLines.length
    ? [
        'Tool reconciliation:',
        ...reconciliationLines,
      ]
    : []
}

function unresolvedLongTaskRecoveryGuidanceLines(checkpoint: RuntimeTurnCheckpointSnapshot) {
  const reconciliation = sanitizeRuntimeLongTaskToolReconciliation(checkpoint.longTaskToolReconciliation)
  const decisionSnapshot = sanitizeRuntimeLongTaskDecisionSnapshot(checkpoint.longTaskDecisionSnapshot, {
    toolReconciliation: reconciliation,
  })
  const lines = [
    reconciliation && !['no_context', 'aligned'].includes(reconciliation.reconciliationState)
      ? TOOL_RECONCILIATION_RECOVERY_GUIDANCE
      : null,
    decisionSnapshot && (
      ['resume_required', 'verify_required', 'review_required', 'blocked', 'mismatch'].includes(decisionSnapshot.decisionState)
      || decisionSnapshot.hasCompletionClaimMismatch
      || decisionSnapshot.hasReconciliationMismatch
      || decisionSnapshot.requirements.length > 0
    )
      ? DECISION_SNAPSHOT_RECOVERY_GUIDANCE
      : null,
  ].filter((line): line is string => Boolean(line))
  return lines.length
    ? [
        'Long-task unresolved guidance:',
        ...lines,
      ]
    : []
}
