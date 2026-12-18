// SPDX-License-Identifier: MPL-2.0
import type { ProviderQuotaBalance, ProviderQuotaReading, ProviderQuotaReason, ProviderQuotaStatus, ProviderQuotaWindow } from '@shared/providers/providerQuota'

export class ProviderQuotaError extends Error {
  constructor(readonly reason: ProviderQuotaReason, readonly status: ProviderQuotaStatus = 'unavailable', readonly retryAfterMs?: number) { super(reason) }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderQuotaError('invalid_response')
  return value as Record<string, unknown>
}
function optionalRecord(value: unknown): Record<string, unknown> | undefined { return value == null ? undefined : record(value) }
function decimal(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return typeof value === 'string' && /^-?\d+(?:\.\d+)?$/u.test(value) ? value : undefined
}
function percent(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined }
function epoch(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : undefined }
function iso(value: unknown): number | undefined { const time = typeof value === 'string' ? Date.parse(value) : NaN; return Number.isFinite(time) ? time : undefined }
function cents(value: unknown): string | undefined {
  const amount = optionalRecord(value)?.val
  if (typeof amount === 'number' && !Number.isSafeInteger(amount)) throw new ProviderQuotaError('invalid_response')
  // proto3 represents a known zero Cent as {}, not as an absent Cent.
  const raw = amount === undefined && value != null ? '0' : decimal(amount)
  if (raw === undefined || !/^-?\d+$/u.test(raw)) return undefined
  const n = BigInt(raw), absolute = n < 0n ? -n : n
  return `${n < 0n ? '-' : ''}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`
}
function requireMeasurement(reading: ProviderQuotaReading): ProviderQuotaReading {
  if (!reading.balances.length && !reading.windows.length && reading.unlimitedCredits !== true && reading.spendControlReached !== true) throw new ProviderQuotaError('not_reported')
  return reading
}

export function rateLimitDelay(headers: Headers, now = Date.now()): number | undefined {
  const retry = headers.get('retry-after')?.trim(), milliseconds = headers.get('retry-after-ms')?.trim()
  const seconds = retry ? Number(retry) : NaN
  const delay = Number.isFinite(seconds) ? seconds * 1000 : retry ? Date.parse(retry) - now : NaN
  const delays = [delay, milliseconds ? Number(milliseconds) : NaN].filter(value => Number.isFinite(value) && value >= 0)
  for (const resource of ['requests', 'tokens']) {
    if (headers.get(`x-ratelimit-remaining-${resource}`) !== '0') continue
    const reset = headers.get(`x-ratelimit-reset-${resource}`) ?? ''
    const parts = [...reset.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/gu)]
    if (!parts.length || parts.map(part => part[0]).join('') !== reset) continue
    const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }
    delays.push(parts.reduce((sum, part) => sum + Number(part[1]) * units[part[2]], 0))
  }
  const valid = delays.filter(value => Number.isFinite(value) && Number.isFinite(new Date(now + value).getTime()))
  return valid.length ? Math.max(...valid) : undefined
}

/** Read-only transport; errors carry categories, never upstream bodies or credentials. */
export async function fetchProviderQuotaJson(url: string, transport: typeof fetch, headers?: HeadersInit, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted()
  let response: Response
  try { response = await transport(url, { headers, redirect: 'error', signal }) }
  catch { signal?.throwIfAborted(); throw new ProviderQuotaError('network') }
  signal?.throwIfAborted()
  if (!response.ok) {
    if (response.status === 401) throw new ProviderQuotaError('sign_in_required', 'sign_in_required')
    if (response.status === 403) throw new ProviderQuotaError('forbidden', 'authorization_required')
    if (response.status === 429) {
      throw new ProviderQuotaError('rate_limited', 'unavailable', rateLimitDelay(response.headers))
    }
    throw new ProviderQuotaError('upstream')
  }
  try {
    const value: unknown = await response.json()
    signal?.throwIfAborted()
    return value
  } catch { signal?.throwIfAborted(); throw new ProviderQuotaError('invalid_response') }
}

export async function readDeepSeekQuota(transport: typeof fetch, apiKey: string, signal?: AbortSignal): Promise<ProviderQuotaReading> {
  const payload = record(await fetchProviderQuotaJson('https://api.deepseek.com/user/balance', transport, { Authorization: `Bearer ${apiKey}` }, signal))
  if (!Array.isArray(payload.balance_infos)) throw new ProviderQuotaError('invalid_response')
  const balances = payload.balance_infos.map((entry): ProviderQuotaBalance => {
    const row = record(entry), amount = decimal(row.total_balance)
    if (typeof row.currency !== 'string' || !row.currency || amount === undefined) throw new ProviderQuotaError('invalid_response')
    return { id: row.currency, currency: row.currency, amount, granted: decimal(row.granted_balance), paid: decimal(row.topped_up_balance) }
  })
  // DeepSeek can return the same currency balances in a different order on each read.
  balances.sort((left, right) => left.id.localeCompare(right.id))
  return requireMeasurement({ balances, windows: [] })
}

export async function readCodexQuota(transport: typeof fetch, signal?: AbortSignal): Promise<ProviderQuotaReading> {
  const payload = record(await fetchProviderQuotaJson('https://chatgpt.com/backend-api/wham/usage', transport, undefined, signal))
  const windows: ProviderQuotaWindow[] = []
  const append = (value: unknown, id: string, label?: string) => {
    const rate = optionalRecord(value)
    for (const key of ['primary_window', 'secondary_window']) {
      const window = optionalRecord(rate?.[key]), usedPercent = percent(window?.used_percent)
      if (window && usedPercent !== undefined) windows.push({ id: `${id}:${key}`, usedPercent, durationSeconds: percent(window.limit_window_seconds), resetsAt: epoch(window.reset_at), ...(label ? { label } : {}) })
    }
  }
  append(payload.rate_limit, 'codex')
  append(payload.code_review_rate_limit, 'code_review')
  if (Array.isArray(payload.additional_rate_limits)) for (const item of payload.additional_rate_limits) {
    const rate = record(item)
    const id = typeof rate.metered_feature === 'string' ? rate.metered_feature : typeof rate.limit_name === 'string' ? rate.limit_name : `additional-${windows.length}`
    append(rate.rate_limit, id, typeof rate.limit_name === 'string' ? rate.limit_name : id)
  }
  const credits = optionalRecord(payload.credits), amount = decimal(credits?.balance)
  const spendControl = optionalRecord(payload.spend_control)
  const individualLimit = optionalRecord(spendControl?.individual_limit)
  if (individualLimit) {
    const remainingPercent = percent(individualLimit.remaining_percent)
    const usedPercent = percent(individualLimit.used_percent)
      ?? (remainingPercent === undefined ? undefined : Math.max(0, 100 - remainingPercent))
    if (usedPercent !== undefined) {
      windows.push({ id: 'codex:spend_control', usedPercent, resetsAt: epoch(individualLimit.reset_at) })
    }
  }
  const spendControlReached = typeof spendControl?.reached === 'boolean' ? spendControl.reached : undefined
  return requireMeasurement({
    windows,
    balances: amount === undefined ? [] : [{ id: 'extra_credits', amount, unit: 'credits' }],
    ...(typeof payload.plan_type === 'string' ? { plan: payload.plan_type } : {}),
    ...(credits?.unlimited === true ? { unlimitedCredits: true } : {}),
    ...(spendControlReached === undefined ? {} : { spendControlReached }),
  })
}

export async function readGrokQuota(transport: typeof fetch, userId?: string, signal?: AbortSignal): Promise<ProviderQuotaReading> {
  const payload = record(await fetchProviderQuotaJson('https://cli-chat-proxy.grok.com/v1/billing?format=credits', transport, {
    'X-XAI-Token-Auth': 'xai-grok-cli', ...(userId ? { 'x-userid': userId } : {}),
  }, signal))
  const config = record(payload.config), period = optionalRecord(config.currentPeriod)
  let usedPercent = percent(config.creditUsagePercent)
  if (usedPercent === undefined) {
    const limit = cents(config.monthlyLimit), used = cents(config.used)
    if (limit !== undefined && used !== undefined && Number(limit) > 0) usedPercent = Number(used) / Number(limit) * 100
  }
  const start = iso(period?.start ?? config.billingPeriodStart), end = iso(period?.end ?? config.billingPeriodEnd)
  const durationSeconds = period?.type === 'USAGE_PERIOD_TYPE_WEEKLY' ? 604800 : start !== undefined && end !== undefined ? (end - start) / 1000 : undefined
  const amount = cents(config.prepaidBalance)
  return requireMeasurement({ balances: amount === undefined ? [] : [{ id: 'purchased_credits', currency: 'USD', amount }], windows: usedPercent === undefined ? [] : [{ id: 'subscription', usedPercent, durationSeconds, resetsAt: end, ...(period?.type === 'USAGE_PERIOD_TYPE_MONTHLY' ? { label: 'monthly' } : {}) }] })
}
