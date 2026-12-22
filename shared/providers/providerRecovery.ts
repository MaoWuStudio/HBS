// SPDX-License-Identifier: MPL-2.0
/** Transient IPC envelope. One Core sampling can make several wire requests
 * (credential changes, parameter correction or a native continuation). */
export interface ProviderRequestProgress {
  readonly requestId: string
  readonly turnSequence: number
  readonly attempt: number
  readonly wire: number
  readonly thinkingTitle?: string
  readonly status: 'sent' | 'connected' | 'responding' | 'completed' | 'failed' | 'cancelled'
}

export function isProviderRequestProgress(value: unknown): value is ProviderRequestProgress {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  return typeof raw.requestId === 'string' && Boolean(raw.requestId.trim())
    && Number.isSafeInteger(raw.turnSequence) && Number(raw.turnSequence) > 0
    && Number.isSafeInteger(raw.attempt) && Number(raw.attempt) > 0
    && Number.isSafeInteger(raw.wire) && Number(raw.wire) >= 0
    && typeof raw.status === 'string'
    && (raw.thinkingTitle === undefined || (raw.status === 'responding'
      && typeof raw.thinkingTitle === 'string' && Boolean(raw.thinkingTitle.trim())))
    && ['sent', 'connected', 'responding', 'completed', 'failed', 'cancelled'].includes(raw.status)
    && (Number(raw.wire) > 0 || (raw.status !== 'sent' && raw.status !== 'connected'))
}

export function advancesProviderRequest(previous: ProviderRequestProgress | undefined, next: ProviderRequestProgress) {
  if (!previous) return true
  if (previous.requestId !== next.requestId || previous.turnSequence !== next.turnSequence
    || previous.attempt !== next.attempt || next.wire < previous.wire) return false
  if (previous.status === 'completed' || previous.status === 'failed' || previous.status === 'cancelled') return false
  if (next.wire > previous.wire) return true
  if (next.status === 'sent') return false
  if (next.status === 'connected') return previous.status === 'sent'
  if (next.status === 'responding' && previous.status === 'responding') return next.thinkingTitle !== previous.thinkingTitle
  return next.status !== previous.status
}

/** Current request recovery state. It is presentation data, never model content. */
export interface ProviderRecoveryState {
  readonly status: 'waiting' | 'retrying' | 'sent' | 'connected'
  readonly turnSequence?: number
  readonly attempt: number
  readonly retryAt?: number
  readonly code?: string
  readonly message?: string
}

export function projectRequestRecovery(
  { status, attempt, turnSequence }: ProviderRequestProgress,
  current?: unknown,
): ProviderRecoveryState | null {
  if (status !== 'sent' && status !== 'connected') return null
  const active = normalizeProviderRecoveryState(current)
  if (!active || active.attempt !== attempt || (active.turnSequence !== undefined && active.turnSequence !== turnSequence)) {
    return null
  }
  return { status, attempt, turnSequence }
}

export function normalizeProviderRecoveryState(value: unknown): ProviderRecoveryState | null | undefined {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if ((raw.status !== 'waiting' && raw.status !== 'retrying' && raw.status !== 'sent' && raw.status !== 'connected')
      || typeof raw.attempt !== 'number' || !Number.isSafeInteger(raw.attempt) || raw.attempt < 1) return undefined
  if (raw.retryAt !== undefined && (typeof raw.retryAt !== 'number' || !Number.isFinite(raw.retryAt) || raw.retryAt < 0)) return undefined
  return { status: raw.status, attempt: raw.attempt,
    ...(typeof raw.turnSequence === 'number' && Number.isSafeInteger(raw.turnSequence) && raw.turnSequence > 0 ? { turnSequence: raw.turnSequence } : {}),
    ...(typeof raw.retryAt === 'number' ? { retryAt: raw.retryAt } : {}),
    ...(typeof raw.code === 'string' ? { code: raw.code } : {}),
    ...(typeof raw.message === 'string' ? { message: raw.message } : {}),
  }
}
