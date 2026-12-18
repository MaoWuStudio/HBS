// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeHarnessToolResult,
  RuntimeHarnessToolResultStatus,
} from '@shared/runtime/runtimeHarnessToolResult'
import type {
  RuntimeRecoveryGuardAction,
  RuntimeRecoveryGuardRepeatPolicy,
} from '@shared/runtime/recovery/runtimeRecoveryGuard'

export type RuntimeRecoveryGuardDecision = 'allow' | 'deny'

export interface RuntimeRecoveryGuardAttempt {
  key: string
  action: RuntimeRecoveryGuardAction
  status?: RuntimeHarnessToolResultStatus
  atMs?: number
}

export interface RuntimeRecoveryGuardLimits {
  maxAttemptsPerAction?: number
  maxAttemptsPerKey?: number
  maxTotalAttempts?: number
}

export interface RuntimeRecoveryGuardInput {
  key: string
  action: RuntimeRecoveryGuardAction
  result?: Pick<RuntimeHarnessToolResult, 'status' | 'retryable' | 'userActionRequired'>
  attempts?: RuntimeRecoveryGuardAttempt[]
  limits?: RuntimeRecoveryGuardLimits
  repeatPolicy?: RuntimeRecoveryGuardRepeatPolicy
}

export interface RuntimeRecoveryGuardResult {
  decision: RuntimeRecoveryGuardDecision
  reason:
    | 'allowed'
    | 'terminal_status'
    | 'non_retryable_status'
    | 'user_action_required'
    | 'attempt_limit_reached'
    | 'total_limit_reached'
  attemptsForAction: number
  attemptsForKey: number
  nextAllowedActions: RuntimeRecoveryGuardAction[]
}

const DEFAULT_LIMITS: Required<Pick<
  RuntimeRecoveryGuardLimits,
  'maxAttemptsPerAction' | 'maxAttemptsPerKey'
>> = {
  maxAttemptsPerAction: 2,
  maxAttemptsPerKey: 4,
}

const TERMINAL_STATUSES = new Set<RuntimeHarnessToolResultStatus>([
  'denied',
  'partial',
])

const STATUS_NEXT_ACTIONS: Record<RuntimeHarnessToolResultStatus, RuntimeRecoveryGuardAction[]> = {
  success: ['compact', 'stop'],
  denied: ['ask_user', 'compact', 'stop'],
  failed: ['retry', 'fallback', 'compact', 'stop'],
  stale: ['reobserve', 'compact', 'stop'],
  unavailable: ['reload_mount', 'fallback', 'ask_user', 'compact', 'stop'],
  needs_user: ['ask_user', 'compact', 'stop'],
  needs_observation: ['reobserve', 'compact', 'stop'],
  interrupted: ['resume', 'ask_user', 'compact', 'stop'],
  partial: ['ask_user', 'compact', 'stop'],
}

const READ_SUCCESS_NEXT_ACTIONS: RuntimeRecoveryGuardAction[] = ['reobserve', 'compact', 'stop']

export function createRuntimeRecoveryGuardKey(input: {
  scope: string
  targetRef?: string | null
  action?: string | null
  idempotencyKey?: string | null
}): string {
  return [
    input.scope,
    input.targetRef || '<none>',
    input.action || '<none>',
    input.idempotencyKey || '<none>',
  ].join(':')
}

export function evaluateRuntimeRecoveryGuard(input: RuntimeRecoveryGuardInput): RuntimeRecoveryGuardResult {
  const limits = { ...DEFAULT_LIMITS, ...(input.limits ?? {}) }
  const attempts = input.attempts ?? []
  const attemptsForKey = attempts.filter((attempt) => attempt.key === input.key).length
  const attemptsForAction = attempts.filter((attempt) => attempt.key === input.key && attempt.action === input.action).length
  const repeatPolicy = input.repeatPolicy ?? 'side_effecting'
  const nextAllowedActions = nextActionsForStatus(input.result?.status, repeatPolicy)

  if (
    limits.maxTotalAttempts !== undefined
    && attempts.length >= limits.maxTotalAttempts
  ) {
    return deny('total_limit_reached', attemptsForAction, attemptsForKey, nextAllowedActions)
  }
  if (attemptsForKey >= limits.maxAttemptsPerKey || attemptsForAction >= limits.maxAttemptsPerAction) {
    return deny('attempt_limit_reached', attemptsForAction, attemptsForKey, nextAllowedActions)
  }
  if (input.result && isTerminalForRepeatPolicy(input.result.status, repeatPolicy) && !nextAllowedActions.includes(input.action)) {
    return deny('terminal_status', attemptsForAction, attemptsForKey, nextAllowedActions)
  }
  if (input.result?.userActionRequired && !nextAllowedActions.includes(input.action)) {
    return deny('user_action_required', attemptsForAction, attemptsForKey, nextAllowedActions)
  }
  if (input.action === 'retry' && input.result && !input.result.retryable) {
    return deny('non_retryable_status', attemptsForAction, attemptsForKey, nextAllowedActions)
  }
  if (nextAllowedActions.length > 0 && !nextAllowedActions.includes(input.action)) {
    return deny('non_retryable_status', attemptsForAction, attemptsForKey, nextAllowedActions)
  }

  return {
    decision: 'allow',
    reason: 'allowed',
    attemptsForAction,
    attemptsForKey,
    nextAllowedActions,
  }
}

export function recordRuntimeRecoveryAttempt(input: {
  key: string
  action: RuntimeRecoveryGuardAction
  status?: RuntimeHarnessToolResultStatus
  atMs?: number
}): RuntimeRecoveryGuardAttempt {
  return {
    key: input.key,
    action: input.action,
    status: input.status,
    atMs: input.atMs ?? Date.now(),
  }
}

function nextActionsForStatus(
  status: RuntimeHarnessToolResultStatus | undefined,
  repeatPolicy: RuntimeRecoveryGuardRepeatPolicy,
): RuntimeRecoveryGuardAction[] {
  if (!status) return ['retry', 'reobserve', 'fallback', 'compact', 'stop']
  if (status === 'success' && repeatPolicy === 'idempotent_read') {
    return READ_SUCCESS_NEXT_ACTIONS
  }
  return STATUS_NEXT_ACTIONS[status]
}

function isTerminalForRepeatPolicy(
  status: RuntimeHarnessToolResultStatus,
  repeatPolicy: RuntimeRecoveryGuardRepeatPolicy,
): boolean {
  return TERMINAL_STATUSES.has(status) || (status === 'success' && repeatPolicy !== 'idempotent_read')
}

function deny(
  reason: RuntimeRecoveryGuardResult['reason'],
  attemptsForAction: number,
  attemptsForKey: number,
  nextAllowedActions: RuntimeRecoveryGuardAction[],
): RuntimeRecoveryGuardResult {
  return {
    decision: 'deny',
    reason,
    attemptsForAction,
    attemptsForKey,
    nextAllowedActions,
  }
}
