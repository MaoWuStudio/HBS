// SPDX-License-Identifier: MPL-2.0
import type { RuntimeEvent } from '../events/runtimeEventLedger'

export const RUNTIME_RECOVERY_READBACK_SCHEMA_VERSION = '2026-06-01.runtime-recovery-readback.v0' as const

export const RUNTIME_RECOVERY_READBACK_STATUSES = [
  'recovered',
  'denied',
  'stale',
  'needs_user',
  'needs_observation',
  'interrupted',
  'partial',
] as const

export type RuntimeRecoveryReadbackStatus = typeof RUNTIME_RECOVERY_READBACK_STATUSES[number]

export const RUNTIME_RECOVERY_READBACK_ACTIONS = [
  'request_main_recovery',
  'request_post_recovery_readback',
  'reobserve',
  'ask_user',
  'stop',
] as const

export type RuntimeRecoveryReadbackAction = typeof RUNTIME_RECOVERY_READBACK_ACTIONS[number]

export const RUNTIME_RECOVERY_CARD_REQUEST_ACTIONS = [
  'request_main_recovery',
  'request_post_recovery_readback',
] as const

export type RuntimeRecoveryCardRequestAction = typeof RUNTIME_RECOVERY_CARD_REQUEST_ACTIONS[number]

export interface RuntimeRecoveryDirtyTreeHint {
  status: 'rollback_failed'
  reasonCode: 'main_tree_rollback_failed'
  dirtyFileRefs: string[]
  failedRollbackRefs: string[]
  evidenceRefs: string[]
  readOnly: true
  requiresManualReconciliation: true
}

export interface RuntimeRecoveryReadbackItem {
  schemaVersion: typeof RUNTIME_RECOVERY_READBACK_SCHEMA_VERSION
  id: string
  eventId: string
  timestamp: string
  sessionId?: string
  turnId?: string
  scopeId?: string
  type: RuntimeEvent['type']
  source: RuntimeEvent['attribution']['source']
  status: RuntimeRecoveryReadbackStatus
  executed: boolean
  retryable: boolean
  userActionRequired: boolean
  suggestedActions: RuntimeRecoveryReadbackAction[]
  requestActions: RuntimeRecoveryCardRequestAction[]
  summary: string
  actionIntentRef?: string
  hostToolIntentRef?: string
  policyDecisionRef?: string
  toolResultRef?: string
  recoveryPolicyRef?: string
  messageId: string
  traceId?: string
  traceEventId?: string
  dirtyTree?: RuntimeRecoveryDirtyTreeHint
}

export interface RuntimeRecoveryReadbackResult {
  schemaVersion: typeof RUNTIME_RECOVERY_READBACK_SCHEMA_VERSION
  items: RuntimeRecoveryReadbackItem[]
  total: number
  statusCounts: Record<RuntimeRecoveryReadbackStatus, number>
  actionCounts: Record<RuntimeRecoveryReadbackAction, number>
}

export function buildRuntimeRecoveryReadback(
  events: readonly RuntimeEvent[],
  options: {
    limit?: number
  } = {},
): RuntimeRecoveryReadbackResult {
  const baseItems = events
    .map(runtimeEventToRecoveryReadbackItem)
    .filter((item): item is RuntimeRecoveryReadbackItem => Boolean(item))
  const allItems = sortRuntimeRecoveryReadbackItems(baseItems)
  const limit = normalizeRuntimeRecoveryReadbackLimit(options.limit)
  const items = allItems.slice(0, limit)

  return {
    schemaVersion: RUNTIME_RECOVERY_READBACK_SCHEMA_VERSION,
    items,
    total: allItems.length,
    statusCounts: countRuntimeRecoveryStatuses(allItems),
    actionCounts: countRuntimeRecoveryActions(allItems),
  }
}

export function runtimeEventToRecoveryReadbackItem(event: RuntimeEvent): RuntimeRecoveryReadbackItem | null {
  const status = resolveRecoveryReadbackStatus(event)
  if (!status) return null
  const dirtyTree = createRuntimeRecoveryDirtyTreeHint(event, status)
  const requestActions = getRuntimeRecoveryCardRequestActionsForEvent(event)
  const suggestedActions = suggestedRecoveryReadbackActions(status, event, requestActions)
  const executed = event.facts.executed === true
  const retryable = status === 'partial' || status === 'interrupted' || status === 'recovered' || executed
    ? false
    : event.facts.retryable === true
  return withoutUndefined({
    schemaVersion: RUNTIME_RECOVERY_READBACK_SCHEMA_VERSION,
    id: `runtime-recovery:${safeIdPart(event.id)}`,
    eventId: event.id,
    timestamp: event.timestamp,
    sessionId: event.sessionId,
    turnId: event.turnId,
    scopeId: event.scopeId,
    type: event.type,
    source: event.attribution.source,
    status,
    executed,
    retryable,
    userActionRequired: event.facts.userActionRequired === true || status === 'needs_user' || status === 'partial' || status === 'interrupted',
    suggestedActions,
    requestActions,
    summary: summarizeRecoveryReadbackItem(status, event),
    actionIntentRef: event.actionIntentRef,
    hostToolIntentRef: event.hostToolIntentRef,
    policyDecisionRef: event.policyDecisionRef,
    toolResultRef: event.toolResultRef,
    recoveryPolicyRef: event.recoveryPolicyRef,
    messageId: event.lineage.messageId,
    traceId: event.lineage.traceId,
    traceEventId: event.lineage.traceEventId,
    dirtyTree,
  })
}

export function isRuntimeRecoveryReadbackStatus(value: unknown): value is RuntimeRecoveryReadbackStatus {
  return typeof value === 'string'
    && (RUNTIME_RECOVERY_READBACK_STATUSES as readonly string[]).includes(value)
}

export function isRuntimeRecoveryCardRequestAction(value: unknown): value is RuntimeRecoveryCardRequestAction {
  return typeof value === 'string'
    && (RUNTIME_RECOVERY_CARD_REQUEST_ACTIONS as readonly string[]).includes(value)
}

export function getRuntimeRecoveryCardRequestActionsForEvent(event: RuntimeEvent): RuntimeRecoveryCardRequestAction[] {
  if (isSourcePatchRollbackFailedEvent(event, 'partial')) {
    return ['request_main_recovery']
  }
  if (isSourcePatchRollbackRecoveredEvent(event) || isSourcePatchPostRecoveryStillDirtyEvent(event)) {
    return ['request_post_recovery_readback']
  }
  return []
}

function normalizeRecoveryReadbackStatus(value: unknown): RuntimeRecoveryReadbackStatus | null {
  return isRuntimeRecoveryReadbackStatus(value) ? value : null
}

function resolveRecoveryReadbackStatus(event: RuntimeEvent): RuntimeRecoveryReadbackStatus | null {
  if (isSourcePatchRollbackRecoveredEvent(event) || isSourcePatchPostRecoveryCleanEvent(event)) {
    return 'recovered'
  }
  return normalizeRecoveryReadbackStatus(event.facts.status)
}

function suggestedRecoveryReadbackActions(
  status: RuntimeRecoveryReadbackStatus,
  event: RuntimeEvent,
  requestActions: readonly RuntimeRecoveryCardRequestAction[],
): RuntimeRecoveryReadbackAction[] {
  if (requestActions.length > 0) {
    return [...requestActions, ...(status === 'needs_observation' ? ['reobserve' as const] : []), 'ask_user', 'stop']
  }
  switch (status) {
    case 'recovered':
      return ['stop']
    case 'stale':
    case 'needs_observation':
      return ['reobserve', 'stop']
    case 'needs_user':
      return ['ask_user', 'stop']
    case 'denied':
      return ['stop']
    case 'partial':
    case 'interrupted':
      return ['ask_user', 'stop']
  }
}

function summarizeRecoveryReadbackItem(status: RuntimeRecoveryReadbackStatus, event: RuntimeEvent): string {
  const target = event.hostToolIntentRef ?? event.toolResultRef ?? event.type
  if (isSourcePatchRollbackFailedEvent(event, status)) {
    return `${target} has unresolved main-tree rollback failures; inspect dirty file refs before resuming.`
  }
  if (isSourcePatchRollbackRecoveredEvent(event)) {
    return `${target} recorded main-tree rollback recovery; request post-recovery DevTarget readback before resuming writes.`
  }
  if (isSourcePatchPostRecoveryCleanEvent(event)) {
    return `${target} has post-recovery DevTarget readback evidence; recovered refs can be treated as reconciled.`
  }
  if (isSourcePatchPostRecoveryStillDirtyEvent(event)) {
    return `${target} still needs post-recovery DevTarget readback because invalidated patch refs remain visible.`
  }
  switch (status) {
    case 'recovered':
      return `${target} has recovered evidence.`
    case 'stale':
      return `${target} needs a fresh observation before any write resumes.`
    case 'needs_user':
      return `${target} needs a human decision before the next action.`
    case 'needs_observation':
      return `${target} needs observation before the next action.`
    case 'denied':
      return `${target} was denied; do not disguise it as a generic failure.`
    case 'partial':
      return `${target} may have partial side effects; do not auto retry.`
    case 'interrupted':
      return `${target} was interrupted; reconcile state before resuming.`
  }
}

function createRuntimeRecoveryDirtyTreeHint(
  event: RuntimeEvent,
  status: RuntimeRecoveryReadbackStatus,
): RuntimeRecoveryDirtyTreeHint | undefined {
  if (!isSourcePatchRollbackFailedEvent(event, status)) return undefined
  const dirtyFileRefs = uniqueRuntimeRecoveryRefs(event.objectRefs
    .filter((ref) => ref.label === 'dirty-main-tree-file')
    .map((ref) => ref.id))
  const failedRollbackRefs = uniqueRuntimeRecoveryRefs(event.objectRefs
    .filter((ref) => ref.label === 'failed-rollback-file')
    .map((ref) => ref.id))
  const evidenceRefs = uniqueRuntimeRecoveryRefs(event.evidenceRefs
    .filter((ref) => ref.source === 'source-patch-main-tree-write' || ref.label?.startsWith('main-tree-'))
    .map((ref) => ref.id))
  return {
    status: 'rollback_failed',
    reasonCode: 'main_tree_rollback_failed',
    dirtyFileRefs,
    failedRollbackRefs,
    evidenceRefs,
    readOnly: true,
    requiresManualReconciliation: true,
  }
}

function isSourcePatchRollbackFailedEvent(
  event: RuntimeEvent,
  status: RuntimeRecoveryReadbackStatus,
): boolean {
  return status === 'partial'
    && (
      event.facts.reasonCode === 'main_tree_rollback_failed'
      || event.facts.sourceStatus === 'rollback_failed'
      || event.recoveryPolicyRef === 'recovery-policy:source_patch_main_tree_rollback_failed'
    )
}

function isSourcePatchRollbackRecoveredEvent(event: RuntimeEvent): boolean {
  return event.facts.reasonCode === 'main_tree_rollback_recovered'
    || event.facts.sourceStatus === 'main_tree_rollback_recovered'
    || event.facts.sourceStatus === 'rollback_recovered'
}

function isSourcePatchPostRecoveryCleanEvent(event: RuntimeEvent): boolean {
  return event.facts.reasonCode === 'post_recovery_devtarget_clean'
    || event.facts.reasonCode === 'post_recovery_main_tree_observations_recorded'
    || event.facts.sourceStatus === 'post_recovery_devtarget_clean'
}

function isSourcePatchPostRecoveryStillDirtyEvent(event: RuntimeEvent): boolean {
  return event.facts.reasonCode === 'post_recovery_observation_still_present'
}

function uniqueRuntimeRecoveryRefs(values: Array<string | undefined>): string[] {
  const refs = new Set<string>()
  for (const value of values) {
    const ref = normalizeRuntimeRecoverySourcePatchRef(value)
    if (ref) refs.add(ref)
  }
  return [...refs]
}

function normalizeRuntimeRecoverySourcePatchRef(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return /^source-patch-[a-z0-9-]+-sha256:[a-f0-9]{16,64}$/i.test(trimmed)
    ? trimmed
    : null
}

function sortRuntimeRecoveryReadbackItems(items: RuntimeRecoveryReadbackItem[]): RuntimeRecoveryReadbackItem[] {
  return items.sort((left, right) => {
    const rightTime = Date.parse(right.timestamp)
    const leftTime = Date.parse(left.timestamp)
    const safeRight = Number.isFinite(rightTime) ? rightTime : 0
    const safeLeft = Number.isFinite(leftTime) ? leftTime : 0
    if (safeRight !== safeLeft) return safeRight - safeLeft
    if (left.eventId < right.eventId) return -1
    if (left.eventId > right.eventId) return 1
    return 0
  })
}

function countRuntimeRecoveryStatuses(items: readonly RuntimeRecoveryReadbackItem[]): Record<RuntimeRecoveryReadbackStatus, number> {
  const counts = Object.fromEntries(RUNTIME_RECOVERY_READBACK_STATUSES.map((status) => [status, 0])) as Record<RuntimeRecoveryReadbackStatus, number>
  for (const item of items) {
    counts[item.status] += 1
  }
  return counts
}

function countRuntimeRecoveryActions(items: readonly RuntimeRecoveryReadbackItem[]): Record<RuntimeRecoveryReadbackAction, number> {
  const counts = Object.fromEntries(RUNTIME_RECOVERY_READBACK_ACTIONS.map((action) => [action, 0])) as Record<RuntimeRecoveryReadbackAction, number>
  for (const item of items) {
    for (const action of item.suggestedActions) {
      counts[action] += 1
    }
  }
  return counts
}

function normalizeRuntimeRecoveryReadbackLimit(value: unknown): number {
  return Math.max(1, Math.min(100, typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : 24))
}

function safeIdPart(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_.:-]+/g, '-').slice(0, 160) || 'unknown'
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) {
      delete value[key]
    }
  }
  return value
}
