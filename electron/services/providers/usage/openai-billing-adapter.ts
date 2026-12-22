// SPDX-License-Identifier: MPL-2.0
import type { ProviderQuotaReading } from '@shared/providers/providerQuota'
import { fetchProviderQuotaJson, ProviderQuotaError } from './provider-quota-adapters'

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderQuotaError('invalid_response')
  return value as Record<string, unknown>
}

// Sum the decimals reported by the API without introducing floating-point rounding.
function decimal(value: unknown): { units: bigint; scale: number } {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ProviderQuotaError('invalid_response')
  const [mantissa, exponent = '0'] = String(value).split('e')
  const fraction = mantissa.split('.')[1]?.length ?? 0
  const scale = fraction - Number(exponent)
  const units = BigInt(mantissa.replace('.', ''))
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale }
}
function addAmount(current: ReturnType<typeof decimal>, next: ReturnType<typeof decimal>) {
  const scale = Math.max(current.scale, next.scale)
  return { units: current.units * 10n ** BigInt(scale - current.scale) + next.units * 10n ** BigInt(scale - next.scale), scale }
}

function formatDecimal({ units, scale }: { units: bigint; scale: number }): string {
  if (!scale) return String(units)
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, '0')
  return `${units < 0n ? '-' : ''}${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/u, '')
}

/** Official Costs API: UTC month-to-date charges, never a remaining credit balance.
 * https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs
 */
export async function readOpenAICosts(transport: typeof fetch, settings: { adminKey: string; projectId?: string; apiKeyId?: string }, now: number, signal?: AbortSignal): Promise<ProviderQuotaReading> {
  const date = new Date(now)
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000
  const end = Math.floor(now / 1000)
  const amounts = new Map<string, { units: bigint; scale: number }>()
  const listAmounts = new Map<string, ReturnType<typeof decimal> | null>()
  const pages = new Set<string>()
  const buckets = new Set<number>()
  let page: string | undefined
  if (end > start) do {
    signal?.throwIfAborted()
    const url = new URL('https://api.openai.com/v1/organization/costs')
    url.searchParams.set('start_time', String(start)); url.searchParams.set('end_time', String(end))
    url.searchParams.set('bucket_width', '1d'); url.searchParams.set('limit', '31')
    if (settings.projectId) url.searchParams.append('project_ids', settings.projectId)
    if (settings.apiKeyId) url.searchParams.append('api_key_ids', settings.apiKeyId)
    if (page) url.searchParams.set('page', page)
    let payload: unknown
    try { payload = await fetchProviderQuotaJson(url.href, transport, { Authorization: `Bearer ${settings.adminKey}` }, signal) }
    catch (error) {
      if (error instanceof ProviderQuotaError && (error.reason === 'sign_in_required' || error.reason === 'forbidden')) {
        throw new ProviderQuotaError('openai_billing_authorization', 'authorization_required')
      }
      throw error
    }
    const response = record(payload)
    if (response.object !== 'page' || !Array.isArray(response.data) || typeof response.has_more !== 'boolean') throw new ProviderQuotaError('invalid_response')
    for (const entry of response.data) {
      const bucket = record(entry)
      if (bucket.object !== 'bucket' || !Number.isSafeInteger(bucket.start_time) || !Number.isSafeInteger(bucket.end_time)
        || Number(bucket.start_time) < start || Number(bucket.start_time) > end || Number(bucket.end_time) <= Number(bucket.start_time)
        || buckets.has(Number(bucket.start_time)) || !Array.isArray(bucket.results)) throw new ProviderQuotaError('invalid_response')
      buckets.add(Number(bucket.start_time))
      for (const item of bucket.results) {
        const result = record(item), amount = record(result.amount)
        if (result.object !== 'organization.costs.result' || typeof amount.currency !== 'string' || !/^[a-z]{3}$/iu.test(amount.currency)) throw new ProviderQuotaError('invalid_response')
        const currency = amount.currency.toUpperCase(), next = decimal(amount.value)
        // The API already bills each token_type separately. Sum each actual amount once.
        amounts.set(currency, addAmount(amounts.get(currency) ?? decimal(0), next))
        // Never present a partial list price as a month total (older buckets omit it).
        const previous = listAmounts.get(currency)
        if (previous === null) continue
        const list = result.list_amount
        const price = list && typeof list === 'object' && !Array.isArray(list) ? list as Record<string, unknown> : undefined
        listAmounts.set(currency, typeof price?.currency === 'string' && price.currency.toUpperCase() === currency
          && typeof price.value === 'number' && Number.isFinite(price.value)
          ? addAmount(previous ?? decimal(0), decimal(price.value)) : null)
      }
    }
    if (!response.has_more) break
    if (typeof response.next_page !== 'string' || !response.next_page || pages.has(response.next_page)) throw new ProviderQuotaError('invalid_response')
    pages.add(response.next_page); page = response.next_page
  } while (true)
  return { balances: [], windows: [], costs: {
    startTime: start * 1000, endTime: end * 1000,
    scope: settings.apiKeyId ? 'api_key' : settings.projectId ? 'project' : 'organization',
    ...(settings.projectId ? { projectId: settings.projectId } : {}), ...(settings.apiKeyId ? { apiKeyId: settings.apiKeyId } : {}),
    amounts: [...amounts].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => {
      const list = listAmounts.get(currency)
      return { currency, amount: formatDecimal(amount), ...(list && { listAmount: formatDecimal(list) }) }
    }),
  } }
}
