// SPDX-License-Identifier: MPL-2.0
import type { ProviderRateBucket, ProviderRateMetric, ProviderRateSample, SessionDashboardRates, SessionRateLimits } from '@shared/providers/providerRateLimits'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { isOfficialGoogleGenerateContentBaseUrl, isOfficialGoogleVertexOpenApiBaseUrl, isOfficialOpenAIGlobalEndpoint, resolveOfficialOpenAIEndpoint, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import type { ProviderDashboardRateService } from './provider-dashboard-rate-service'
import { GoogleLocalRates } from './google-local-rates'
import { isGooglePublisherModel } from '../google-generate-content/endpoint'

const sessions = new Map<string, SessionRateLimits>()
const listeners = new Set<(sessionId: string) => void>()
const dashboards = new Map<SessionDashboardRates['provider'], Pick<ProviderDashboardRateService, 'track' | 'read'>>()
type RateRoute = Pick<ProviderRateSample, 'provider' | 'model' | 'credentialId' | 'endpointFingerprint'>
const activeDashboard = new Map<string, Partial<RateRoute>>()
const localRates = new GoogleLocalRates(notifySession)
let studioProject: ((keyId: string) => string | undefined) | undefined
const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

function count(value: string | null) {
  if (!value || !/^\d+$/u.test(value)) return undefined
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : undefined
}

function resetTime(raw: string | null, now: number) {
  if (!raw) return undefined
  const parts = [...raw.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/gu)]
  const at = parts.length && parts.map(part => part[0]).join('') === raw
    ? now + parts.reduce((total, [, n, unit]) => total + Number(n) * units[unit], 0)
    : /^\d{4}-\d{2}-\d{2}T/u.test(raw) ? Date.parse(raw) : NaN
  return Number.isFinite(new Date(at).getTime()) ? at : undefined
}

const resources: readonly [ProviderRateMetric, string][] = [
  ['TPM', 'tokens-per-minute'], ['RPM', 'requests-per-minute'], ['IPM', 'images-per-minute'],
  ['TPM', 'tokens'], ['RPM', 'requests'], ['IPM', 'images'], ['TPD', 'tokens-per-day'],
  ['RPD', 'requests-per-day'], ['projectTPM', 'project-tokens'], ['inputTPM', 'input-tokens'], ['outputTPM', 'output-tokens'],
]

interface RateScope {
  sessionId: string
  provider: string
  model?: string
  baseUrl?: string
  credentialId?: string
  kind?: 'chat' | 'image'
}

export function installDashboardRateTracker(tracker: Pick<ProviderDashboardRateService, 'track' | 'read'>, provider: SessionDashboardRates['provider'] = 'openai', project?: typeof studioProject) {
  dashboards.set(provider, tracker)
  if (provider === 'google') studioProject = project
  return () => {
    if (dashboards.get(provider) === tracker) {
      dashboards.delete(provider)
      if (provider === 'google') studioProject = undefined
    }
  }
}

export function beginGoogleRateRequest(scope: RateScope) {
  // The pool may choose a different key/project for a later wire request in
  // the same turn. Follow the actual send before attributing its usage.
  const admitted = activeDashboard.get(scope.sessionId)
  if (admitted?.provider === scope.provider && (admitted.credentialId !== scope.credentialId || admitted.model !== scope.model
    || admitted.endpointFingerprint !== fingerprintProviderEndpoint(scope.baseUrl || resolveProviderRouteBaseUrl(scope.provider, undefined)))) {
    trackChatRateRoute(scope.sessionId, { provider: scope.provider, model: scope.model, baseUrl: scope.baseUrl, apiKeyEntryId: scope.credentialId })
  }
  let project: string | undefined
  try { if (scope.provider === 'google' && scope.credentialId) project = studioProject?.(scope.credentialId) } catch { /* Local key scope remains usable. */ }
  return localRates.begin(scope, project)
}

export function trackChatRateRoute(sessionId: string, config?: Readonly<{ provider: string; baseUrl?: string; apiKeyEntryId?: string; model?: string }>, model = config?.model) {
  const endpoint = config?.baseUrl || resolveProviderRouteBaseUrl(config?.provider, undefined)
  const provider = config?.provider
  const admitted = provider === 'openai' && isOfficialOpenAIGlobalEndpoint(endpoint)
    || provider === 'google' && isOfficialGoogleGenerateContentBaseUrl(endpoint)
    || provider === 'google-vertex' && isOfficialGoogleVertexOpenApiBaseUrl(endpoint) && isGooglePublisherModel(model)
  const endpointFingerprint = fingerprintProviderEndpoint(endpoint)
  activeDashboard.set(sessionId, admitted ? { provider, model, credentialId: config?.apiKeyEntryId, endpointFingerprint } : {})
  const old = localRates.read(sessionId)
  if (old && (old.provider !== provider || old.credentialId !== config?.apiKeyEntryId || old.model !== model || old.endpointFingerprint !== endpointFingerprint)) localRates.detach(sessionId)
  for (const [id, tracker] of dashboards) tracker.track(sessionId, admitted && id === provider && config?.apiKeyEntryId && model
    ? { credentialId: config.apiKeyEntryId, model, endpointFingerprint } : undefined)
}

export function chatRateScope(config: Readonly<{ provider: string; model?: string; baseUrl?: string; apiKeyEntryId?: string; oauthCredentials?: { credentialId: string } }>, sessionId: string, model?: string): RateScope {
  const scope = { provider: config.provider, model: model || config.model, baseUrl: config.baseUrl, credentialId: config.apiKeyEntryId ?? config.oauthCredentials?.credentialId, sessionId }
  const admitted = activeDashboard.get(sessionId)
  if (config.provider === 'openai' && admitted?.provider === 'openai' && scope.model === admitted.model
      && (scope.credentialId !== admitted.credentialId || admitted.endpointFingerprint !== fingerprintProviderEndpoint(config.baseUrl || resolveProviderRouteBaseUrl('openai', undefined)))) {
    // The credential pool selects the actual key at sampling, after turn admission.
    trackChatRateRoute(sessionId, config, scope.model)
  }
  return scope
}

function sameRateRoute(route: Partial<RateRoute> | undefined, sample: RateRoute) {
  return route?.provider === sample.provider && route.model === sample.model
    && route.endpointFingerprint === sample.endpointFingerprint && route.credentialId === sample.credentialId
}

/** Bind before dispatch. Observations only inspect numeric headers, never bodies or credentials. */
export function responseRateObserver({ sessionId, provider, model, baseUrl, credentialId, kind = 'chat' }: RateScope) {
  if (!sessionId || !model) return () => {}
  const session = sessions.get(sessionId) ?? {}
  sessions.set(sessionId, session)
  const endpoint = baseUrl || resolveProviderRouteBaseUrl(provider, undefined)
  const endpointFingerprint = fingerprintProviderEndpoint(endpoint)
  const openAIWindow = endpoint && resolveOfficialOpenAIEndpoint(endpoint)
  const boundOpenAIChat = kind === 'chat' && provider === 'openai' && activeDashboard.get(sessionId)?.provider === 'openai'
  // Compatible endpoints may reuse generic headers for different time windows.
  const unspecified: Record<string, ProviderRateMetric | undefined> = { tokens: 'tokens', requests: 'requests', images: 'images', 'project-tokens': 'projectTokens' }
  let socketSample: ProviderRateSample | undefined
  return (headers: Pick<Headers, 'get'>, status?: number, source: 'http' | 'websocket' = 'http', terminal = false) => {
    if (sessions.get(sessionId) !== session || !headers?.get) return
    if (boundOpenAIChat && !sameRateRoute(activeDashboard.get(sessionId), { provider, model, credentialId, endpointFingerprint })) return
    const observedAt = Date.now()
    const buckets: ProviderRateBucket[] = []
    for (const [metric, resource] of resources) {
      for (const family of ['anthropic', 'compatible'] as const) {
        const format = (key: string) => family === 'anthropic' ? `anthropic-ratelimit-${resource}-${key}` : `x-ratelimit-${key}-${resource}`
        const remaining = count(headers.get(format('remaining')))
        const limit = count(headers.get(format('limit')))
        const resetsAt = resetTime(headers.get(format('reset')), observedAt)
        if (remaining !== undefined || limit !== undefined || resetsAt !== undefined) {
          const reportedMetric = family === 'compatible' && !openAIWindow ? unspecified[resource] ?? metric : metric
          if (!buckets.some(bucket => bucket.metric === reportedMetric)) buckets.push({ metric: reportedMetric, remaining, limit, resetsAt })
          break
        }
      }
    }
    const retry = headers.get('retry-after')?.trim()
    const retryAt = retry && (status === 429 || status === 503)
      ? /^\d+(?:\.\d+)?$/u.test(retry) ? observedAt + Number(retry) * 1000 : Date.parse(retry) : NaN
    const retryAtValid = Number.isFinite(new Date(retryAt).getTime())
    const hasReading = buckets.length > 0 || retryAtValid || status !== undefined
    if (source === 'websocket' && !hasReading && (!terminal || socketSample)) return
    const sample: ProviderRateSample = { source, provider, model, endpointFingerprint, credentialId, observedAt, buckets, httpStatus: status,
      ...(retryAtValid ? { retryAt } : {}) }
    if (source === 'websocket') {
      // The handshake and frames for one request may report different fields.
      // A reused connection gets a new observer for each subsequent request.
      if (socketSample) {
        const merged = new Map(socketSample.buckets.map(bucket => [bucket.metric, bucket]))
        for (const bucket of buckets) {
          const previous = merged.get(bucket.metric)
          merged.set(bucket.metric, { metric: bucket.metric, remaining: bucket.remaining ?? previous?.remaining,
            limit: bucket.limit ?? previous?.limit, resetsAt: bucket.resetsAt ?? previous?.resetsAt })
        }
        sample.buckets = [...merged.values()]
      }
      socketSample = sample
    }
    session[kind] = sample
    notifySession(sessionId)
  }
}

export function webSocketRateObserver(scope: RateScope) {
  const observe = responseRateObserver(scope)
  return (raw: unknown, status?: number, terminal = false) => {
    if (raw == null && !terminal && status === undefined) return
    if (raw instanceof Headers) {
      observe(raw, status, 'websocket', terminal)
      return
    }
    const fields = new Map<string, string>()
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [name, value] of Object.entries(raw)) {
        if (!/^(?:x-ratelimit-|anthropic-ratelimit-|retry-after$)/iu.test(name)) continue
        const single = Array.isArray(value) && value.length === 1 ? value[0] : value
        if (typeof single === 'string') fields.set(name.toLowerCase(), single.trim())
      }
    }
    observe({ get: key => fields.get(key) ?? null }, status, 'websocket', terminal)
  }
}

export function observeRateLimitFetch(transport: typeof fetch, scope: RateScope): typeof fetch {
  const observe = responseRateObserver(scope)
  return async (resource, init) => {
    const response = await transport(resource, init)
    observe(response.headers, response.status)
    return response
  }
}

function notifySession(sessionId: string) {
  for (const notify of listeners) {
    try { notify(sessionId) } catch { /* Closing a renderer cannot interrupt inference. */ }
  }
}

export function readSessionRateLimits(sessionId: string, model?: string): SessionRateLimits {
  const selected = activeDashboard.get(sessionId)
  let observation: SessionDashboardRates | undefined
  for (const [id, tracker] of dashboards) {
    if (selected && selected.provider !== id) continue
    observation = tracker.read(sessionId, model)
    if (observation) break
  }
  const local = localRates.read(sessionId, model)
  const { chat, ...samples } = sessions.get(sessionId) ?? {}
  const showChat = chat && (selected?.provider !== 'openai' || sameRateRoute(selected, chat))
  return { ...samples, ...(showChat ? { chat } : {}), ...(observation ? { dashboard: observation } : {}), ...(local ? { local } : {}) }
}
export function clearSessionRateLimits(sessionId: string) {
  activeDashboard.delete(sessionId)
  localRates.detach(sessionId)
  for (const tracker of dashboards.values()) tracker.track(sessionId)
  if (sessions.delete(sessionId)) notifySession(sessionId)
}
export function subscribeRateObservations(listener: (sessionId: string) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
