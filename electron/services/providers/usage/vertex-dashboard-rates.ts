// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { readGoogleVertexEndpoint, readGoogleVertexServiceAccount, resolveProviderCredentialRouteBaseUrl } from '@shared/providers/googleVertex'
import { getProviderApiKeyEntries, loadConfig } from '../../config/config-store'
import { mintGoogleVertexAuthHeaders } from '../auth/google-vertex-auth'
import { resolveProviderHostFetch } from '../protocol/host-fetch'
import { rateLimitDelay } from './provider-quota-adapters'
import { DashboardRateError, type DashboardBinding, type DashboardObservationSet } from './dashboard-rate-types'
import type { DashboardModelRates } from '@shared/providers/providerRateLimits'

function credential(keyId: string) {
  const channel = loadConfig(['providers']).providers['google-vertex']
  if (!channel) return
  const keys = getProviderApiKeyEntries(channel)
  const key = keys.find(item => item.id === keyId && item.enabled !== false)
  if (!key?.apiKey) return
  const baseUrl = resolveProviderCredentialRouteBaseUrl({ provider: 'google-vertex', channelBaseUrl: channel.baseUrl, credential: key, credentialCount: keys.length })
  const endpoint = readGoogleVertexEndpoint(baseUrl)
  // Cloud Monitoring authorization belongs to the principal as well as the monitored project.
  const owner = key.apiKey.trim().startsWith('{') ? readGoogleVertexServiceAccount(key.apiKey).client_email : key.apiKey
  const organizationId = createHash('sha256').update(owner).digest('hex')
  return { key, baseUrl, binding: { connectionId: keyId, organizationId, projectId: endpoint.projectId } }
}
export function vertexDashboardBinding(keyId: string, fingerprint: string) {
  const current = credential(keyId)
  if (current && fingerprintProviderEndpoint(current.baseUrl) === fingerprint) return current.binding
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
/** Latest available aligned one-minute samples, from the single monitored project
 * across locations. Standard PayGo has no fixed per-project RPM/TPM denominator. */
export async function readVertexTimeSeries(projectId: string, headers: Readonly<Record<string, string>>, signal: AbortSignal, transport: typeof fetch, now = Date.now()): Promise<DashboardObservationSet> {
  const models = new Map<string, DashboardModelRates>()
  const end = Math.floor(now / 60_000) * 60_000
  await Promise.all((['tpm', 'rpm'] as const).map(async key => {
    const metric = key === 'tpm' ? 'token_count' : 'model_invocation_count'
    const url = new URL('https://monitoring.googleapis.com/v3/projects/' + encodeURIComponent(projectId) + '/timeSeries')
    url.search = new URLSearchParams({
      filter: `project = ${JSON.stringify(projectId)} AND resource.type = "aiplatform.googleapis.com/PublisherModel" AND resource.labels.publisher = "google" AND metric.type = "aiplatform.googleapis.com/publisher/online_serving/${metric}"` + (key === 'tpm' ? ' AND metric.labels.type = "input"' : ''),
      'interval.startTime': new Date(end - 30 * 60_000).toISOString(), 'interval.endTime': new Date(end).toISOString(),
      'aggregation.alignmentPeriod': '60s', 'aggregation.perSeriesAligner': 'ALIGN_SUM',
      'aggregation.crossSeriesReducer': 'REDUCE_SUM', 'aggregation.groupByFields': 'resource.labels.model_user_id',
    }).toString()
    const seen = new Set<string>()
    for (;;) {
      const reply = await transport(url.href, { headers, signal, redirect: 'error' })
      if (!reply.ok) {
        if (reply.status === 429) throw new DashboardRateError('rate_limited', rateLimitDelay(reply.headers))
        throw new DashboardRateError(reply.status === 401 || reply.status === 403 ? 'authorization_required' : 'unavailable')
      }
      const body: unknown = await reply.json()
      if (!record(body) || body.executionErrors || body.timeSeries !== undefined && !Array.isArray(body.timeSeries)) throw new DashboardRateError('unavailable')
      for (const series of body.timeSeries ?? []) {
        if (!record(series) || !record(series.resource) || !record(series.resource.labels) || !Array.isArray(series.points)) continue
        const model = series.resource.labels.model_user_id
        if (typeof model !== 'string' || !model) continue
        const id = model.toLowerCase(), rates = models.get(id) ?? {}
        for (const point of series.points) {
          if (!record(point) || !record(point.interval) || typeof point.interval.endTime !== 'string' || !record(point.value)) continue
          const observedAt = Date.parse(point.interval.endTime), rawCount = point.value.int64Value
          const usage = typeof rawCount === 'string' && /^\d+$/u.test(rawCount) ? Number(rawCount) : point.value.doubleValue
          if (typeof usage === 'number' && Number.isSafeInteger(usage) && usage >= 0 && Number.isFinite(observedAt) && observedAt > (rates[key]?.observedAt ?? 0)) {
            rates[key] = { usage, observedAt }; models.set(id, rates)
          }
        }
      }
      if (!body.nextPageToken) break
      if (typeof body.nextPageToken !== 'string' || seen.has(body.nextPageToken)) throw new DashboardRateError('unavailable')
      seen.add(body.nextPageToken); url.searchParams.set('pageToken', body.nextPageToken)
    }
  }))
  return { models, truncated: false }
}

export async function readVertexDashboardRates(binding: DashboardBinding, signal: AbortSignal) {
  const current = credential(binding.connectionId)
  if (!current || current.binding.projectId !== binding.projectId || current.binding.organizationId !== binding.organizationId) throw new DashboardRateError('authorization_required')
  const transport = resolveProviderHostFetch()
  const auth = await mintGoogleVertexAuthHeaders(current.key.apiKey, current.baseUrl, transport, signal)
  return readVertexTimeSeries(binding.projectId, auth.headers, signal, transport)
}
