// SPDX-License-Identifier: MPL-2.0
import type { RuntimeIssueExplanation } from '@shared/runtime/runtimeIssueExplanation'

export const RUNTIME_CONTINUATION_DECISION_SCHEMA_VERSION = '2026-06-08.runtime-continuation.v0' as const

export type RuntimeContinuationDecisionKind =
  | 'continue_now'
  | 'compact_and_continue'
  | 'pause_for_user'
  | 'wait_background'
  | 'resume_from_checkpoint'
  | 'stop'

export type RuntimeContinuationReason =
  | 'tool_use_followup'
  | 'tool_budget_exhausted'
  | 'context_budget_pressure'
  | 'output_truncated'
  | 'background_pending'
  | 'background_needs_attention'
  | 'tool_pairing_repaired'
  | 'provider_error'
  | 'user_interrupt'
  | 'recovery_guard_denied'
  | 'checkpoint_recoverable'

export interface RuntimeContinuationBudgetSummary {
  toolTurnLimit?: number
  toolTurnsUsed?: number
  contextBudgetTokens?: number
  estimatedInputTokens?: number
  estimatedRetainedTokens?: number
  outputBytes?: number
  outputLimitBytes?: number
  status: 'within_budget' | 'near_limit' | 'exhausted'
}

export interface RuntimeContinuationPendingSummary {
  pendingToolCallRefs: string[]
  syntheticResultRefs: string[]
  backgroundTaskRefs: string[]
  compactionSegmentRefs: string[]
  checkpointRefs: string[]
  nextSteps: string[]
}

export interface RuntimeContinuationSafetySummary {
  requiresUserDecision: boolean
  canAutoResume: boolean
  staleCheckRequired: boolean
}

export interface RuntimeContinuationDecision {
  schemaVersion: typeof RUNTIME_CONTINUATION_DECISION_SCHEMA_VERSION
  id: string
  source: 'runtime-continuation-decision'
  createdAt: string
  decision: RuntimeContinuationDecisionKind
  reason: RuntimeContinuationReason
  modelInstruction: string
  userSummary: string
  budget?: RuntimeContinuationBudgetSummary
  pending: RuntimeContinuationPendingSummary
  safety: RuntimeContinuationSafetySummary
  issueExplanation?: RuntimeIssueExplanation
  debugRefs: string[]
}

export interface CreateRuntimeContinuationDecisionInput {
  reason: RuntimeContinuationReason
  decision?: RuntimeContinuationDecisionKind
  now?: Date | number | string
  issueExplanation?: RuntimeIssueExplanation
  budget?: Partial<Omit<RuntimeContinuationBudgetSummary, 'status'>> & {
    status?: RuntimeContinuationBudgetSummary['status']
  }
  pending?: Partial<RuntimeContinuationPendingSummary>
  debugRefs?: readonly unknown[]
}

const SAFE_REF_PATTERN = /^[a-z][a-z0-9._-]{0,96}:[a-z0-9][a-z0-9._:-]{0,180}$/i
const RAW_LEAK_PATTERN = /(token|bearer|secret|password|stdout|stderr|raw|payload|https?:\/\/|[A-Za-z]:\\|\\\\|\/[^/\s]+\/)/i

function normalizeTimestamp(value: Date | number | string | undefined): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
  }
  return new Date().toISOString()
}

function normalizeRef(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const ref = value.trim()
  if (!SAFE_REF_PATTERN.test(ref)) return undefined
  if (RAW_LEAK_PATTERN.test(ref)) return undefined
  return ref
}

function normalizeRefs(values: readonly unknown[] | undefined, max = 8): string[] {
  const result: string[] = []
  for (const value of values ?? []) {
    const ref = normalizeRef(value)
    if (!ref || result.includes(ref)) continue
    result.push(ref)
    if (result.length >= max) break
  }
  return result
}

function normalizeNumber(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : undefined
}

function hashText(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function defaultDecisionForReason(reason: RuntimeContinuationReason): RuntimeContinuationDecisionKind {
  switch (reason) {
    case 'tool_use_followup':
    case 'output_truncated':
    case 'tool_pairing_repaired':
      return 'continue_now'
    case 'context_budget_pressure':
      return 'compact_and_continue'
    case 'background_pending':
      return 'wait_background'
    case 'checkpoint_recoverable':
      return 'resume_from_checkpoint'
    case 'user_interrupt':
    case 'recovery_guard_denied':
      return 'stop'
    case 'tool_budget_exhausted':
    case 'background_needs_attention':
    case 'provider_error':
    default:
      return 'pause_for_user'
  }
}

function defaultBudgetStatus(
  reason: RuntimeContinuationReason,
  budget: CreateRuntimeContinuationDecisionInput['budget'] | undefined,
): RuntimeContinuationBudgetSummary['status'] | undefined {
  if (budget?.status) return budget.status
  if (reason === 'tool_budget_exhausted') return 'exhausted'
  if (reason === 'context_budget_pressure') return 'near_limit'
  if (reason === 'output_truncated') return 'exhausted'
  if (budget && Object.keys(budget).length > 0) return 'within_budget'
  return undefined
}

function normalizeBudget(
  reason: RuntimeContinuationReason,
  budget: CreateRuntimeContinuationDecisionInput['budget'] | undefined,
): RuntimeContinuationBudgetSummary | undefined {
  const status = defaultBudgetStatus(reason, budget)
  if (!status) return undefined
  return {
    status,
    ...(normalizeNumber(budget?.toolTurnLimit) !== undefined ? { toolTurnLimit: normalizeNumber(budget?.toolTurnLimit) } : {}),
    ...(normalizeNumber(budget?.toolTurnsUsed) !== undefined ? { toolTurnsUsed: normalizeNumber(budget?.toolTurnsUsed) } : {}),
    ...(normalizeNumber(budget?.contextBudgetTokens) !== undefined ? { contextBudgetTokens: normalizeNumber(budget?.contextBudgetTokens) } : {}),
    ...(normalizeNumber(budget?.estimatedInputTokens) !== undefined ? { estimatedInputTokens: normalizeNumber(budget?.estimatedInputTokens) } : {}),
    ...(normalizeNumber(budget?.estimatedRetainedTokens) !== undefined ? { estimatedRetainedTokens: normalizeNumber(budget?.estimatedRetainedTokens) } : {}),
    ...(normalizeNumber(budget?.outputBytes) !== undefined ? { outputBytes: normalizeNumber(budget?.outputBytes) } : {}),
    ...(normalizeNumber(budget?.outputLimitBytes) !== undefined ? { outputLimitBytes: normalizeNumber(budget?.outputLimitBytes) } : {}),
  }
}

function normalizeNextSteps(values: readonly unknown[] | undefined, fallback: string[]): string[] {
  const result: string[] = []
  for (const value of values ?? fallback) {
    if (typeof value !== 'string') continue
    const normalized = value.replace(/\s+/g, ' ').trim()
    if (!normalized || RAW_LEAK_PATTERN.test(normalized)) continue
    if (!result.includes(normalized)) result.push(normalized.slice(0, 180))
    if (result.length >= 5) break
  }
  return result
}

function defaultNextSteps(reason: RuntimeContinuationReason): string[] {
  switch (reason) {
    case 'tool_budget_exhausted':
      return ['Pause this loop and let a new turn continue from the latest tool results.']
    case 'background_pending':
      return ['Wait for the background task notification before continuing.']
    case 'background_needs_attention':
      return ['Ask the user whether to inspect, stop, or extend the background task.']
    case 'context_budget_pressure':
      return ['Compact the conversation context before continuing.']
    case 'output_truncated':
      return ['Continue with a narrower follow-up and inspect only needed output.']
    case 'tool_pairing_repaired':
      return ['Continue from the synthetic tool results without repeating unsafe actions.']
    case 'provider_error':
      return ['Pause and retry only after the provider or user recovers the session.']
    case 'user_interrupt':
      return ['Stop the current loop and wait for a new user instruction.']
    case 'recovery_guard_denied':
      return ['Stop retrying this action and explain the recovery guard decision.']
    case 'checkpoint_recoverable':
      return ['Resume from the checkpoint only if the current user request still matches.']
    case 'tool_use_followup':
    default:
      return ['Continue from the latest paired tool results.']
  }
}

function normalizePending(
  reason: RuntimeContinuationReason,
  pending: CreateRuntimeContinuationDecisionInput['pending'] | undefined,
): RuntimeContinuationPendingSummary {
  return {
    pendingToolCallRefs: normalizeRefs(pending?.pendingToolCallRefs),
    syntheticResultRefs: normalizeRefs(pending?.syntheticResultRefs),
    backgroundTaskRefs: normalizeRefs(pending?.backgroundTaskRefs),
    compactionSegmentRefs: normalizeRefs(pending?.compactionSegmentRefs),
    checkpointRefs: normalizeRefs(pending?.checkpointRefs),
    nextSteps: normalizeNextSteps(pending?.nextSteps, defaultNextSteps(reason)),
  }
}

function safetyForReason(reason: RuntimeContinuationReason): RuntimeContinuationSafetySummary {
  switch (reason) {
    case 'background_needs_attention':
      return { requiresUserDecision: true, canAutoResume: false, staleCheckRequired: false }
    case 'background_pending':
      return { requiresUserDecision: false, canAutoResume: true, staleCheckRequired: false }
    case 'context_budget_pressure':
    case 'output_truncated':
    case 'tool_pairing_repaired':
    case 'tool_use_followup':
      return { requiresUserDecision: false, canAutoResume: true, staleCheckRequired: reason !== 'context_budget_pressure' }
    case 'checkpoint_recoverable':
      return { requiresUserDecision: false, canAutoResume: true, staleCheckRequired: true }
    case 'tool_budget_exhausted':
    case 'provider_error':
    case 'user_interrupt':
    case 'recovery_guard_denied':
    default:
      return { requiresUserDecision: false, canAutoResume: false, staleCheckRequired: false }
  }
}

function textForDecision(reason: RuntimeContinuationReason, decision: RuntimeContinuationDecisionKind): {
  modelInstruction: string
  userSummary: string
} {
  switch (decision) {
    case 'continue_now':
      return {
        modelInstruction: 'Continue from the latest paired tool results. Do not repeat side-effecting tool calls unless new state requires it.',
        userSummary: 'The runtime can continue from the latest tool results.',
      }
    case 'compact_and_continue':
      return {
        modelInstruction: 'Compact older context into a safe summary, preserve recent raw messages, then continue from the compacted state.',
        userSummary: 'The runtime should compact older context before continuing.',
      }
    case 'wait_background':
      return {
        modelInstruction: 'Wait for the background task result or attention notification before deciding the next tool call.',
        userSummary: 'A background task is still running, so the runtime should wait.',
      }
    case 'resume_from_checkpoint':
      return {
        modelInstruction: 'Resume from the checkpoint only as continuity state. Do not repeat destructive actions from the checkpoint without fresh evidence.',
        userSummary: 'The runtime can resume from a saved checkpoint if the current request still matches.',
      }
    case 'stop':
      return {
        modelInstruction: 'Stop this loop and explain the stopping reason. Do not claim the task is complete unless completion evidence exists.',
        userSummary: reason === 'user_interrupt'
          ? 'The user interrupted the run, so the runtime should stop.'
          : 'The recovery guard stopped this loop.',
      }
    case 'pause_for_user':
    default:
      return {
        modelInstruction: 'Pause this loop and explain what is needed before continuing. Do not claim completion or silently retry.',
        userSummary: reason === 'tool_budget_exhausted'
          ? 'The tool-call budget for this turn was exhausted, so the runtime paused instead of guessing.'
          : 'The runtime paused and needs attention before continuing.',
      }
  }
}

export function createRuntimeContinuationDecision(
  input: CreateRuntimeContinuationDecisionInput,
): RuntimeContinuationDecision {
  const decision = input.decision ?? defaultDecisionForReason(input.reason)
  const createdAt = normalizeTimestamp(input.now)
  const budget = normalizeBudget(input.reason, input.budget)
  const pending = normalizePending(input.reason, input.pending)
  const safety = safetyForReason(input.reason)
  const text = textForDecision(input.reason, decision)
  const debugRefs = normalizeRefs(input.debugRefs)
  const idSeed = JSON.stringify({
    createdAt,
    decision,
    reason: input.reason,
    budget,
    pending,
    debugRefs,
    issueKey: input.issueExplanation?.issueKey,
  })

  return {
    schemaVersion: RUNTIME_CONTINUATION_DECISION_SCHEMA_VERSION,
    id: `runtime-continuation:${hashText(idSeed)}`,
    source: 'runtime-continuation-decision',
    createdAt,
    decision,
    reason: input.reason,
    modelInstruction: text.modelInstruction,
    userSummary: text.userSummary,
    ...(budget ? { budget } : {}),
    pending,
    safety,
    ...(input.issueExplanation ? { issueExplanation: input.issueExplanation } : {}),
    debugRefs,
  }
}
