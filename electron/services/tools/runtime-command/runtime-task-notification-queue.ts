// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'

export type RuntimeTaskNotificationPriority = 'now' | 'next' | 'later'

export type RuntimeTaskNotificationStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'need_help'
  | 'cancelled'

export type RuntimeTaskNotificationOrigin = 'agent' | 'user' | 'runtime' | 'system'

export interface RuntimeTaskNotificationInput {
  priority: RuntimeTaskNotificationPriority
  kind: string
  taskId?: string
  sessionId?: string
  workspacePath?: string | null
  origin?: RuntimeTaskNotificationOrigin
  autoResumeEligible?: boolean
  title?: string
  status?: RuntimeTaskNotificationStatus
  message?: string
  data?: Record<string, unknown>
  createdAt?: string
}

export interface RuntimeTaskNotification extends RuntimeTaskNotificationInput {
  id: string
  createdAt: string
}

export type RuntimeTaskNotificationListener = (notification: RuntimeTaskNotification) => void

export interface RuntimeTaskNotificationDrainFilter {
  sessionId?: string
  workspacePath?: string | null
  includeLater?: boolean
  limit?: number
  predicate?: (notification: RuntimeTaskNotification) => boolean
}

export interface RuntimeTaskNotificationClaim {
  notificationId: string
  sessionId: string
  workspacePath: string
}

export interface RuntimeTaskNotificationReservationInput {
  sessionId: string
  workspacePath: string
  notificationIds?: readonly string[]
  includeLater?: boolean
  limit?: number
  leaseDurationMs?: number
  signal?: AbortSignal
  predicate?: (notification: RuntimeTaskNotification) => boolean
}

/**
 * An in-process capability for one non-destructive notification reservation.
 * The exact frozen object returned by reserveRuntimeTaskNotifications must be
 * presented to acknowledge/release; copied or reconstructed leases are not
 * accepted.
 */
export interface RuntimeTaskNotificationReservationLease {
  readonly leaseId: string
  readonly sessionId: string
  readonly workspacePath: string
  readonly notificationIds: readonly string[]
  readonly notifications: readonly RuntimeTaskNotification[]
  readonly expiresAt: string
}

interface ActiveRuntimeTaskNotificationReservation {
  readonly lease: RuntimeTaskNotificationReservationLease
  readonly notificationIds: ReadonlySet<string>
  timer?: NodeJS.Timeout
  signal?: AbortSignal
  abortListener?: () => void
}

const notifications: RuntimeTaskNotification[] = []
const listeners = new Set<RuntimeTaskNotificationListener>()
const activeReservations = new Map<string, ActiveRuntimeTaskNotificationReservation>()
const reservationLeaseIdByNotificationId = new Map<string, string>()
const notificationEnqueuedAt = new WeakMap<RuntimeTaskNotification, number>()
let createRuntimeTaskNotificationUuid: () => string = randomUUID
let runtimeTaskNotificationNow: () => number = Date.now
const PRIORITY_ORDER: Record<RuntimeTaskNotificationPriority, number> = {
  now: 0,
  next: 1,
  later: 2,
}
const DEFAULT_DRAIN_LIMIT = 20
const DEFAULT_RESERVATION_LEASE_DURATION_MS = 30 * 60 * 1000
const MAX_ID_CREATION_ATTEMPTS = 16
const MAX_QUEUED_NOTIFICATIONS_PER_SESSION = 1_000
const NOTIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1_000
const MAX_RESERVATION_SNAPSHOT_DEPTH = 12
const MAX_RESERVATION_SNAPSHOT_NODES = 65_536
const MAX_RESERVATION_SNAPSHOT_OWN_KEYS = 4_096
const MAX_RESERVATION_SNAPSHOT_ARRAY_ITEMS = 4_096
const MAX_RESERVATION_SNAPSHOT_STRING_CHARACTERS = 16 * 1024 * 1024
const MAX_TEXT_LENGTH = 32_000
const MAX_MODEL_ARRAY_ITEMS = 1_000
const BACKGROUND_COMMAND_TERMINAL_NOTIFICATION_KINDS = new Set([
  'background_command_completed',
  'background_command_failed',
  'background_command_cancelled',
  'background_command_timed_out',
  'background_command_orphaned',
])
const MODEL_HIDDEN_DATA_KEYS = new Set([
  'taskid',
  'sessionid',
  'workspacepath',
  'logpath',
  'outputtail',
  'outputbytes',
  'outputlines',
  'maxoutputbytes',
  'lastoutputat',
  'pid',
  'executionid',
  'authority',
  'runtimeauthority',
  'executionauthority',
  'permissionauthority',
  'permission',
  'permissions',
  'approval',
  'approvalstate',
  'approvaltoken',
  'sandbox',
  'sandboxpolicy',
  'capabilitytoken',
])

function createUniqueRuntimeTaskId(
  prefix: string,
  isOccupied: (candidate: string) => boolean,
) {
  for (let attempt = 0; attempt < MAX_ID_CREATION_ATTEMPTS; attempt += 1) {
    const uuid = createRuntimeTaskNotificationUuid()
    if (typeof uuid !== 'string' || !uuid.trim()) continue
    const candidate = `${prefix}-${uuid}`
    if (!isOccupied(candidate)) return candidate
  }
  throw new Error(`Unable to allocate a unique ${prefix} id.`)
}

function createNotificationId() {
  return createUniqueRuntimeTaskId('runtime-task', (candidate) => (
    notifications.some((notification) => notification.id === candidate)
    || reservationLeaseIdByNotificationId.has(candidate)
  ))
}

function createReservationLeaseId() {
  return createUniqueRuntimeTaskId(
    'runtime-task-reservation',
    (candidate) => activeReservations.has(candidate),
  )
}

function normalizeOptionalString(value: string | null | undefined) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || undefined
}

function normalizeWorkspacePath(value: string | null | undefined) {
  return normalizeOptionalString(value)?.replace(/\\/g, '/').replace(/[\\/]+$/g, '').toLowerCase()
}

export function runtimeTaskNotificationClaimMatchesScope(
  claim: Pick<RuntimeTaskNotificationClaim, 'sessionId' | 'workspacePath'>,
  scope: { sessionId?: string | null; workspacePath?: string | null },
) {
  const claimSessionId = normalizeOptionalString(claim.sessionId)
  const scopeSessionId = normalizeOptionalString(scope.sessionId)
  const claimWorkspacePath = normalizeWorkspacePath(claim.workspacePath)
  const scopeWorkspacePath = normalizeWorkspacePath(scope.workspacePath)
  return Boolean(
    claimSessionId
    && scopeSessionId
    && claimSessionId === scopeSessionId
    && claimWorkspacePath
    && scopeWorkspacePath
    && claimWorkspacePath === scopeWorkspacePath,
  )
}

function truncateText(value: string, maxLength = MAX_TEXT_LENGTH) {
  return value.length > maxLength
    ? `${value.slice(0, maxLength)}...`
    : value
}

function escapeXml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function safeJsonStringify(value: unknown) {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return '"[unserializable]"'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeDataKeyForModel(value: string) {
  return value.toLowerCase().replace(/[_-]/g, '')
}

function isRuntimeTaskNotificationDataKeyHiddenFromModel(value: string) {
  const normalized = normalizeDataKeyForModel(value)
  return MODEL_HIDDEN_DATA_KEYS.has(normalized)
    || normalized.includes('authority')
    || normalized.startsWith('permission')
    || normalized.startsWith('approval')
    || normalized.startsWith('sandbox')
    || normalized.endsWith('token')
}

function sanitizeRuntimeTaskNotificationDataForModel(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return '[truncated]'
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_MODEL_ARRAY_ITEMS)
      .map((item) => sanitizeRuntimeTaskNotificationDataForModel(item, depth + 1))
  }
  if (!isRecord(value)) {
    return value
  }

  const entries = Object.entries(value)
    .filter(([key]) => !isRuntimeTaskNotificationDataKeyHiddenFromModel(key))
    .map(([key, item]) => [key, sanitizeRuntimeTaskNotificationDataForModel(item, depth + 1)] as const)
  return Object.fromEntries(entries)
}

function matchesDrainFilter(item: RuntimeTaskNotification, filter: RuntimeTaskNotificationDrainFilter) {
  const filterSessionId = normalizeOptionalString(filter.sessionId)
  const itemSessionId = normalizeOptionalString(item.sessionId)
  const filterWorkspacePath = normalizeWorkspacePath(filter.workspacePath)
  const itemWorkspacePath = normalizeWorkspacePath(item.workspacePath)

  if (!filterSessionId && !filterWorkspacePath) {
    return true
  }
  // Preserve global Host notifications for every scoped drain, but never let
  // one matching dimension bypass another dimension supplied by the caller.
  if (!itemSessionId && !itemWorkspacePath) return true
  if (filterSessionId && itemSessionId !== filterSessionId) return false
  if (filterWorkspacePath && itemWorkspacePath !== filterWorkspacePath) return false
  return true
}

function isDrainablePriority(item: RuntimeTaskNotification, includeLater?: boolean) {
  return item.priority === 'now' || item.priority === 'next' || includeLater === true
}

function sortNotifications(left: RuntimeTaskNotification, right: RuntimeTaskNotification) {
  const priorityDiff = PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority]
  if (priorityDiff !== 0) {
    return priorityDiff
  }
  return left.createdAt.localeCompare(right.createdAt)
}

interface ReservationSnapshotBudget {
  nodes: number
  stringCharacters: number
}

function snapshotReservationValue(
  value: unknown,
  budget: ReservationSnapshotBudget,
  depth = 0,
): unknown {
  budget.nodes += 1
  if (budget.nodes > MAX_RESERVATION_SNAPSHOT_NODES) {
    throw new RangeError('reservation snapshot node budget exceeded')
  }
  if (value === null || value === undefined || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    budget.stringCharacters += value.length
    if (budget.stringCharacters > MAX_RESERVATION_SNAPSHOT_STRING_CHARACTERS) {
      throw new RangeError('reservation snapshot string budget exceeded')
    }
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('reservation snapshot number is not finite')
    return value
  }
  if (typeof value !== 'object') {
    throw new TypeError('reservation snapshot contains a non-data value')
  }
  if (depth >= MAX_RESERVATION_SNAPSHOT_DEPTH) {
    throw new RangeError('reservation snapshot depth budget exceeded')
  }

  if (Array.isArray(value)) {
    if (value.length > MAX_RESERVATION_SNAPSHOT_ARRAY_ITEMS) {
      throw new RangeError('reservation snapshot array budget exceeded')
    }
    // Dense arrays with no symbol or custom properties have one own key per
    // item plus the built-in length key. Reject anything else instead of
    // silently omitting state from the immutable snapshot.
    if (Reflect.ownKeys(value).length !== value.length + 1) {
      throw new TypeError('reservation snapshot array shape is unsupported')
    }
    const snapshot: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        throw new TypeError('reservation snapshot arrays must be dense')
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      if (!descriptor?.enumerable || !('value' in descriptor)) {
        throw new TypeError('reservation snapshot array accessors are unsupported')
      }
      snapshot.push(snapshotReservationValue(descriptor.value, budget, depth + 1))
    }
    return Object.freeze(snapshot)
  }

  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('reservation snapshot object prototype is unsupported')
  }
  const keys = Reflect.ownKeys(value)
  if (
    keys.length > MAX_RESERVATION_SNAPSHOT_OWN_KEYS
    || keys.some((key) => typeof key !== 'string')
  ) {
    throw new RangeError('reservation snapshot object key budget exceeded')
  }
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const snapshot: Record<string, unknown> = prototype === null
    ? Object.create(null) as Record<string, unknown>
    : {}
  for (const key of keys as string[]) {
    budget.stringCharacters += key.length
    if (budget.stringCharacters > MAX_RESERVATION_SNAPSHOT_STRING_CHARACTERS) {
      throw new RangeError('reservation snapshot string budget exceeded')
    }
    const descriptor = descriptors[key]
    if (!descriptor?.enumerable || !('value' in descriptor)) {
      throw new TypeError('reservation snapshot object accessors are unsupported')
    }
    Object.defineProperty(snapshot, key, {
      value: snapshotReservationValue(descriptor.value, budget, depth + 1),
      enumerable: true,
      configurable: false,
      writable: false,
    })
  }
  return Object.freeze(snapshot)
}

function snapshotRuntimeTaskNotifications(
  candidates: readonly RuntimeTaskNotification[],
): readonly RuntimeTaskNotification[] {
  try {
    return Object.freeze(candidates.map((candidate) => {
      const budget: ReservationSnapshotBudget = { nodes: 0, stringCharacters: 0 }
      return snapshotReservationValue(candidate, budget) as RuntimeTaskNotification
    }))
  } catch {
    throw new TypeError('Runtime task notifications cannot be safely snapshotted for reservation.')
  }
}

function normalizeReservationLeaseDuration(value: number | undefined) {
  if (value === undefined) return DEFAULT_RESERVATION_LEASE_DURATION_MS
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError('leaseDurationMs must be a positive finite number.')
  }
  return Math.max(1, Math.trunc(value))
}

function releaseReservationById(leaseId: string) {
  const active = activeReservations.get(leaseId)
  if (!active) return false
  activeReservations.delete(leaseId)
  for (const notificationId of active.notificationIds) {
    if (reservationLeaseIdByNotificationId.get(notificationId) === leaseId) {
      reservationLeaseIdByNotificationId.delete(notificationId)
    }
  }
  if (active.timer) clearTimeout(active.timer)
  if (active.signal && active.abortListener) {
    active.signal.removeEventListener('abort', active.abortListener)
  }
  return true
}

function releaseExpiredReservations(now = Date.now()) {
  for (const [leaseId, active] of activeReservations) {
    const expiresAt = Date.parse(active.lease.expiresAt)
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      releaseReservationById(leaseId)
    }
  }
}

function isNotificationReserved(notificationId: string) {
  return reservationLeaseIdByNotificationId.has(notificationId)
}

function notificationSessionBucketKey(item: Pick<RuntimeTaskNotification, 'sessionId'>) {
  return normalizeOptionalString(item.sessionId) ?? '__unscoped__'
}

function pruneRuntimeTaskNotifications(now = runtimeTaskNotificationNow()) {
  releaseExpiredReservations(now)
  for (let index = notifications.length - 1; index >= 0; index -= 1) {
    const notification = notifications[index]!
    const enqueuedAt = notificationEnqueuedAt.get(notification) ?? now
    if (enqueuedAt + NOTIFICATION_TTL_MS <= now && !isNotificationReserved(notification.id)) {
      notifications.splice(index, 1)
    }
  }
  const countsBySession = new Map<string, number>()
  for (const item of notifications) {
    const bucket = notificationSessionBucketKey(item)
    countsBySession.set(bucket, (countsBySession.get(bucket) ?? 0) + 1)
  }
  for (let index = 0; index < notifications.length; index += 1) {
    const item = notifications[index]!
    if (isNotificationReserved(item.id)) continue
    const bucket = notificationSessionBucketKey(item)
    const count = countsBySession.get(bucket) ?? 0
    if (count <= MAX_QUEUED_NOTIFICATIONS_PER_SESSION) continue
    notifications.splice(index, 1)
    countsBySession.set(bucket, count - 1)
    index -= 1
  }
}

export function enqueueRuntimeTaskNotification(input: RuntimeTaskNotificationInput): RuntimeTaskNotification {
  const notification: RuntimeTaskNotification = Object.freeze({
    ...input,
    id: createNotificationId(),
    createdAt: input.createdAt ?? new Date().toISOString(),
    workspacePath: input.workspacePath ?? undefined,
  })
  notificationEnqueuedAt.set(notification, runtimeTaskNotificationNow())
  notifications.push(notification)
  pruneRuntimeTaskNotifications()
  for (const listener of listeners) {
    try {
      listener(notification)
    } catch {
      // Notification listeners are advisory; queue persistence is the source of truth.
    }
  }
  return notification
}

export function drainRuntimeTaskNotifications(filter: RuntimeTaskNotificationDrainFilter = {}): RuntimeTaskNotification[] {
  pruneRuntimeTaskNotifications()
  const limit = Math.max(1, Math.trunc(filter.limit ?? DEFAULT_DRAIN_LIMIT))
  const candidates = notifications
    .filter((item) => (
      !isNotificationReserved(item.id)
      && isDrainablePriority(item, filter.includeLater)
      && matchesDrainFilter(item, filter)
      && (filter.predicate === undefined || filter.predicate(item))
    ))
    .sort(sortNotifications)
    .slice(0, limit)
  const drainedIds = new Set(candidates.map((item) => item.id))
  for (let index = notifications.length - 1; index >= 0; index -= 1) {
    if (drainedIds.has(notifications[index]!.id)) {
      notifications.splice(index, 1)
    }
  }
  return candidates
}

export function claimRuntimeTaskNotification(
  claim: RuntimeTaskNotificationClaim,
): RuntimeTaskNotification | undefined {
  pruneRuntimeTaskNotifications()
  const notificationId = normalizeOptionalString(claim.notificationId)
  if (!notificationId) {
    return undefined
  }
  const index = notifications.findIndex((item) => (
    item.id === notificationId
    && !isNotificationReserved(item.id)
    && runtimeTaskNotificationClaimMatchesScope(claim, item)
  ))
  if (index < 0) {
    return undefined
  }
  return notifications.splice(index, 1)[0]
}

/**
 * Reserves the next scoped notifications without removing them. A reservation
 * excludes its items from every destructive legacy claim/drain until the same
 * lease acknowledges them, or until release, abort, or expiry makes them
 * available again.
 */
export function reserveRuntimeTaskNotifications(
  input: RuntimeTaskNotificationReservationInput,
): RuntimeTaskNotificationReservationLease | undefined {
  pruneRuntimeTaskNotifications()
  const sessionId = normalizeOptionalString(input.sessionId)
  const workspacePath = normalizeOptionalString(input.workspacePath)
  if (!sessionId || !workspacePath) {
    throw new TypeError('A notification reservation requires an exact sessionId and workspacePath scope.')
  }
  if (input.signal?.aborted) return undefined

  const leaseDurationMs = normalizeReservationLeaseDuration(input.leaseDurationMs)
  const limit = Math.max(1, Math.trunc(input.limit ?? DEFAULT_DRAIN_LIMIT))
  const candidates = notifications
    .filter((item) => (
      !isNotificationReserved(item.id)
      && isDrainablePriority(item, input.includeLater)
      && (input.notificationIds === undefined || input.notificationIds.includes(item.id))
      && matchesDrainFilter(item, { sessionId, workspacePath })
      && (input.predicate === undefined || input.predicate(item))
    ))
    .sort(sortNotifications)
    .slice(0, limit)
  if (candidates.length === 0) return undefined

  const reservationSnapshots = snapshotRuntimeTaskNotifications(candidates)
  const leaseId = createReservationLeaseId()
  const notificationIds = Object.freeze(candidates.map((item) => item.id))
  const lease: RuntimeTaskNotificationReservationLease = Object.freeze({
    leaseId,
    sessionId,
    workspacePath,
    notificationIds,
    notifications: reservationSnapshots,
    expiresAt: new Date(Date.now() + leaseDurationMs).toISOString(),
  })
  const active: ActiveRuntimeTaskNotificationReservation = {
    lease,
    notificationIds: new Set(notificationIds),
  }
  activeReservations.set(leaseId, active)
  for (const notificationId of notificationIds) {
    reservationLeaseIdByNotificationId.set(notificationId, leaseId)
  }

  const timer = setTimeout(() => {
    releaseReservationById(leaseId)
  }, leaseDurationMs)
  timer.unref?.()
  active.timer = timer
  if (input.signal) {
    const abortListener = () => {
      releaseReservationById(leaseId)
    }
    active.signal = input.signal
    active.abortListener = abortListener
    input.signal.addEventListener('abort', abortListener, { once: true })
    if (input.signal.aborted) {
      releaseReservationById(leaseId)
      return undefined
    }
  }
  return lease
}

/** Verifies that an exact reservation lease remains active without consuming it. */
export function isRuntimeTaskNotificationReservationActive(
  lease: RuntimeTaskNotificationReservationLease,
): boolean {
  releaseExpiredReservations()
  const active = activeReservations.get(lease.leaseId)
  return Boolean(active && active.lease === lease)
}

/** Deletes only the notifications held by this exact active lease object. */
export function acknowledgeRuntimeTaskNotificationReservation(
  lease: RuntimeTaskNotificationReservationLease,
): number | undefined {
  releaseExpiredReservations()
  const active = activeReservations.get(lease.leaseId)
  if (!active || active.lease !== lease) return undefined

  let acknowledged = 0
  for (let index = notifications.length - 1; index >= 0; index -= 1) {
    const notification = notifications[index]!
    if (
      active.notificationIds.has(notification.id)
      && reservationLeaseIdByNotificationId.get(notification.id) === lease.leaseId
    ) {
      notifications.splice(index, 1)
      acknowledged += 1
    }
  }
  releaseReservationById(lease.leaseId)
  return acknowledged
}

/** Releases a reservation without deleting any notification. */
export function releaseRuntimeTaskNotificationReservation(
  lease: RuntimeTaskNotificationReservationLease,
) {
  releaseExpiredReservations()
  const active = activeReservations.get(lease.leaseId)
  if (!active || active.lease !== lease) return false
  return releaseReservationById(lease.leaseId)
}

/**
 * Acknowledges only the terminal notification for one exact background task.
 * TaskOutput uses this after joining the manager's settled chain so a result
 * already observed by the model cannot trigger a duplicate maintenance turn.
 */
export function acknowledgeRuntimeTaskCompletionNotification(input: Readonly<{
  taskId: string
  sessionId: string
  workspacePath: string
}>) {
  releaseExpiredReservations()
  const taskId = normalizeOptionalString(input.taskId)
  if (!taskId) return 0
  let acknowledged = 0
  for (let index = notifications.length - 1; index >= 0; index -= 1) {
    const notification = notifications[index]!
    if (
      !isNotificationReserved(notification.id)
      &&
      notification.taskId === taskId
      && BACKGROUND_COMMAND_TERMINAL_NOTIFICATION_KINDS.has(notification.kind)
      && runtimeTaskNotificationClaimMatchesScope(input, notification)
    ) {
      notifications.splice(index, 1)
      acknowledged += 1
    }
  }
  return acknowledged
}

export function listRuntimeTaskNotifications(filter: RuntimeTaskNotificationDrainFilter = {}): RuntimeTaskNotification[] {
  pruneRuntimeTaskNotifications()
  const limit = typeof filter.limit === 'number'
    ? Math.max(1, Math.trunc(filter.limit))
    : notifications.length
  return notifications
    .filter((item) => matchesDrainFilter(item, filter))
    .sort(sortNotifications)
    .slice(0, limit)
}

/** A successful terminal read closes only this command's unreserved notifications. */
export function acknowledgeRuntimeCommandTaskNotifications(input: Readonly<{
  sessionId?: string
  workspacePath?: string
  taskId: string
}>): number {
  if (!input.sessionId || !input.workspacePath) return 0
  let acknowledged = 0
  for (let index = notifications.length - 1; index >= 0; index -= 1) {
    const item = notifications[index]!
    if (item.taskId !== input.taskId || isNotificationReserved(item.id)
        || !runtimeTaskNotificationClaimMatchesScope({
          sessionId: input.sessionId, workspacePath: input.workspacePath,
        }, item)) continue
    notifications.splice(index, 1)
    acknowledged += 1
  }
  return acknowledged
}

export function resetRuntimeTaskNotificationsForTests() {
  for (const leaseId of [...activeReservations.keys()]) {
    releaseReservationById(leaseId)
  }
  notifications.splice(0, notifications.length)
  createRuntimeTaskNotificationUuid = randomUUID
  runtimeTaskNotificationNow = Date.now
}

export function shutdownRuntimeTaskNotifications() {
  for (const leaseId of [...activeReservations.keys()]) releaseReservationById(leaseId)
  notifications.splice(0, notifications.length)
  listeners.clear()
}

export const __runtimeTaskNotificationQueueTestHooks = Object.freeze({
  setRandomUuidFactory(factory: () => string) {
    createRuntimeTaskNotificationUuid = factory
  },
  setNowFactory(factory: () => number) {
    runtimeTaskNotificationNow = factory
  },
})

export function subscribeRuntimeTaskNotifications(listener: RuntimeTaskNotificationListener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function formatRuntimeTaskNotificationsForSystemPrompt(items: readonly RuntimeTaskNotification[]) {
  if (items.length === 0) {
    return ''
  }

  const blocks = items.map((item) => {
    const safeData = item.data ? sanitizeRuntimeTaskNotificationDataForModel(item.data) : undefined
    const attrs = [
      `priority="${escapeXml(item.priority)}"`,
      `kind="${escapeXml(item.kind)}"`,
      item.status ? `status="${escapeXml(item.status)}"` : '',
      item.origin ? `origin="${escapeXml(item.origin)}"` : '',
      typeof item.autoResumeEligible === 'boolean'
        ? `auto_resume_eligible="${item.autoResumeEligible ? 'true' : 'false'}"`
        : '',
      `created_at="${escapeXml(item.createdAt)}"`,
    ].filter(Boolean).join(' ')
    return [
      `<task_notification ${attrs}>`,
      item.title ? `  <title>${escapeXml(truncateText(item.title))}</title>` : '',
      item.message ? `  <message>${escapeXml(truncateText(item.message))}</message>` : '',
      safeData ? `  <data_json>${escapeXml(safeJsonStringify(safeData))}</data_json>` : '',
      '</task_notification>',
    ].filter(Boolean).join('\n')
  })

  return [
    '<runtime_task_notifications>',
    [
      'These runtime/background task events arrived before this chat turn.',
      'Use them as current execution state; acknowledge completed or blocked work, and do not ask the user to repeat information already present here.',
      'Keep Chat concise: do not mention opaque task ids, notification ids, session ids, log paths, raw output tails, byte counts, or line counts unless the user explicitly asks for debug evidence.',
      'If evidenceRef is present, treat it as the safe evidence handle for the event; do not invent status, exitCode, duration, logPath, or output not present in the notification.',
      'For kind="background_command_completed", close the command loop as completed and do not suggest rerunning the same command.',
      'For kind="background_command_failed" or kind="background_command_timed_out", summarize the failure or timeout and do not retry the same command unchanged; retry only after changed args, timeout budget, or non-interactive conditions.',
      'For status="cancelled", close the loop in one brief sentence. For timeout-protection events, describe them as timeout protection rather than a user mistake.',
      'For priority="now" with status="blocked" or status="need_help", do not offer to poll the task; explain the concrete blocker and ask only for the minimal decision that is actually needed, such as aborting or rerunning non-interactively.',
    ].join(' '),
    ...blocks,
    '</runtime_task_notifications>',
  ].join('\n')
}
