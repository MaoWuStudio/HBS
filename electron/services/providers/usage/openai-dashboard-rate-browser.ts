// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow, session } from 'electron'
import type { DashboardAccessIssue, DashboardModelRates, DashboardRateReading } from '@shared/providers/providerRateLimits'
import { openAIWebPartition } from './openai-billing-web-browser'
import { rateLimitDelay } from './provider-quota-adapters'
import { DashboardRateError, type DashboardBinding, type DashboardObservationSet, type DashboardReadError } from './dashboard-rate-types'
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

function reading(raw: unknown): DashboardRateReading | undefined {
  const item = record(raw)
  if (!item) return
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
  const usage = count(item.usage), limit = count(item.limit)
  if (usage === undefined && limit === undefined) return
  const observedAt = typeof item.observed_at === 'number' ? item.observed_at * 1000 : undefined
  return { usage, limit,
    ...(observedAt !== undefined && observedAt >= 0 && Number.isFinite(new Date(observedAt).getTime()) ? { observedAt } : {}) }
}

export function parseDashboardModelRates(raw: unknown): DashboardObservationSet {
  const payload = record(raw)
  if (!Array.isArray(payload?.model_summaries)) throw new DashboardRateError('unavailable')
  const models = new Map<string, DashboardModelRates>()
  for (const row of payload.model_summaries) {
    const item = record(row)
    if (!item || typeof item.model !== 'string' || !item.model.trim()) continue
    const tpm = reading(item.token_last_observation), rpm = reading(item.request_last_observation)
    if (tpm || rpm) models.set(item.model.toLowerCase(), { tpm, rpm })
  }
  return { models, truncated: payload.model_summaries_truncated === true }
}

function matchesQuery(raw: unknown, projectId: string, models: ReadonlySet<string>) {
  if (typeof raw !== 'string') return false
  let url: URL
  try { url = new URL(raw) } catch { return false }
  const q = url.searchParams
  const projects = [...q.getAll('project_ids[]'), ...q.getAll('project_ids')]
  const selected = [...q.getAll('models[]'), ...q.getAll('models')].filter(Boolean)
  return url.origin === 'https://api.openai.com' && url.pathname === '/v1/dashboard/organization/usage/rate_limits'
    && q.get('view') === 'utilization' && q.get('include_model_summaries') === 'true'
    && projects.length === 1 && projects[0] === projectId
    && (models.size === 0 ? selected.length === 0 : selected.length > 0 && selected.every(model => models.has(model)))
    && ![...q.keys()].some(key => /^(?:api_key_ids|user_ids|api_source)(?:\[\])?$/u.test(key) && q.get(key))
}
function header(raw: unknown, name: string): string | undefined {
  const headers = record(raw)
  if (!headers) return
  const key = Object.keys(headers).find(key => key.toLowerCase() === name)
  return key && typeof headers[key] === 'string' ? headers[key] as string : undefined
}

function dashboardHttpError(status: unknown, rawHeaders: unknown): DashboardRateError | undefined {
  if (typeof status !== 'number' || status < 400) return
  if (status === 429) {
    const headers = new Headers()
    for (const name of ['retry-after', 'retry-after-ms', 'x-ratelimit-remaining-requests', 'x-ratelimit-reset-requests', 'x-ratelimit-remaining-tokens', 'x-ratelimit-reset-tokens']) {
      const value = header(rawHeaders, name)
      if (value) headers.set(name, value)
    }
    return new DashboardRateError('rate_limited', rateLimitDelay(headers))
  }
  if (status === 401 || status === 403) return new DashboardRateError('authorization_required', undefined, status === 401 ? 'http_401' : 'http_403')
  return new DashboardRateError('unavailable')
}

function navigationError(raw: string) {
  const target = URL.parse(raw)
  const signIn = target?.protocol === 'https:' && (target.hostname === 'auth.openai.com' || target.hostname === 'auth0.openai.com'
    || target.origin === 'https://platform.openai.com' && /^\/(?:auth\/)?(?:login|log-in|signin|sign-in)(?:\/|$)/u.test(target.pathname))
  return new DashboardRateError('authorization_required', undefined, signIn ? 'sign_in_redirect' : 'unexpected_navigation')
}

/** Runs in the official main frame. Only a status leaves the page. A temporarily
 * idle SPA or an unrelated chart error is not a completed rate-limit read. */
function settledUsagePage(discarded: boolean): DashboardReadError | undefined {
  if (location.origin !== 'https://platform.openai.com' || location.pathname !== '/usage') return
  const alerts = Array.from(document.querySelectorAll<HTMLElement>('[role="alert"], [role="alertdialog"]'))
    .filter(el => el.getClientRects().length).map(el => el.innerText).join('\n')
  if (/requests? per minute|too many requests|超过.{0,16}每.{0,4}分钟.{0,16}请求/iu.test(alerts)) return 'rate_limited'
  if (/permission.{0,30}(usage|dashboard)|(usage|dashboard).{0,30}permission|无权.{0,12}(用量|使用情况|看板)/iu.test(alerts)) return 'authorization_required'
  const page = document.body?.innerText ?? ''
  if (/select one project or all projects above to view rate limits|select all api sources to view request diagnostics/iu.test(page)) return 'unavailable'
  const table = document.querySelector('table[aria-label="Rate limits by model" i], table[aria-label="各模型的速率限制"]')
  if (discarded && table?.getClientRects().length) return 'unavailable'
}

/** Let the official page authenticate its own request. Only the matching main-frame
 * utilization response is read; the Host never copies or replays its credentials. */
export async function readOpenAIDashboardRates(binding: DashboardBinding, signal: AbortSignal, selectedModels: readonly string[] = []): Promise<DashboardObservationSet> {
  signal.throwIfAborted()
  const page = new URL('https://platform.openai.com/usage')
  page.searchParams.set('usage_section', 'rate-limits')
  page.searchParams.set('project_ids', binding.projectId)
  const models = new Set(selectedModels)
  for (const model of models) page.searchParams.append('filterModels', model)
  const partition = openAIWebPartition(binding.connectionId)
  const win = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  const contents = win.webContents, debug = contents.debugger
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  session.fromPartition(partition).setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const isUsagePage = (raw: string) => {
    try { const url = new URL(raw); return url.origin === page.origin && url.pathname === page.pathname } catch { return false }
  }
  let resolve!: (snapshot: DashboardObservationSet) => void, reject!: (error: unknown) => void
  const promise = new Promise<DashboardObservationSet>((yes, no) => { resolve = yes; reject = no })
  const fail = (status: DashboardReadError = 'unavailable', issue?: DashboardAccessIssue) => reject(new DashboardRateError(status, undefined, issue))
  const guard = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
    const url = event.url
    if (url === 'about:blank' || isUsagePage(url)) return
    event.preventDefault()
    // Redirects also fire for embedded documents. Only the top frame owns the rate read.
    if (event.isMainFrame !== false) reject(navigationError(url))
  }
  const abort = () => reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    contents.on('will-navigate', guard)
    contents.on('will-redirect', guard)
    contents.on('did-navigate-in-page', (_event, url, main) => { if (main && !isUsagePage(url)) reject(navigationError(url)) })
    contents.once('render-process-gone', () => fail())
    win.once('closed', () => fail())
    const requests = new Map<string, boolean>()
    const collect = async () => {
      // An untouched BrowserWindow may not have a live renderer/frame tree yet.
      await win.loadURL('about:blank')
      signal.throwIfAborted()
      debug.attach('1.3')
      debug.once('detach', () => fail())
      const tree = await debug.sendCommand('Page.getFrameTree')
      let frameId: string = tree.frameTree.frame.id
      let usageLoader: string | undefined
      let discardedAttempt = false
      let probingPage = false
      let queryRevision = 0
      debug.on('message', (_event, method, params: Record<string, unknown>) => {
        if (method === 'Page.frameNavigated') {
          const frame = record(params.frame)
          if (frame && !frame.parentId && typeof frame.id === 'string') {
            frameId = frame.id
            usageLoader = typeof frame.url === 'string' && isUsagePage(frame.url) && typeof frame.loaderId === 'string' ? frame.loaderId : undefined
            discardedAttempt = false
            ++queryRevision
            requests.clear()
          }
          return
        }
        if (method === 'Page.lifecycleEvent') {
          // A cancelled/filtered chart can be replaced during SPA startup. Once
          // its own document settles without a replacement, end the read.
          if (!probingPage && !requests.size && usageLoader && params.loaderId === usageLoader
            && params.frameId === frameId && params.name === 'networkIdle' && isUsagePage(contents.getURL())) {
            probingPage = true
            const revision = queryRevision
            void contents.mainFrame.executeJavaScript(`(${settledUsagePage.toString()})(${discardedAttempt})`).then((status: unknown) => {
              if (revision === queryRevision && !signal.aborted && !contents.isDestroyed() && isUsagePage(contents.getURL())
                && (status === 'unavailable' || status === 'rate_limited' || status === 'authorization_required')) {
                fail(status, status === 'authorization_required' ? 'permission_notice' : undefined)
              }
            }).catch(() => { /* A replaced document may no longer be readable. */ }).finally(() => { probingPage = false })
          }
          return
        }
        const id = params.requestId
        if (typeof id !== 'string') return
        if (method === 'Fetch.requestPaused') {
          // This window needs only the rate observation. Do not spend the dashboard's
          // chart quota loading the other analytics panels or their retries.
          const req = record(params.request)
          // Chromium also intercepts the cross-origin preflight for the page's authenticated GET.
          const organization = header(req?.headers, 'openai-organization')
          const allow = (req?.method === 'GET' || req?.method === 'OPTIONS') && matchesQuery(req.url, binding.projectId, models)
            && (!organization || organization === binding.organizationId)
          void debug.sendCommand(allow ? 'Fetch.continueRequest' : 'Fetch.failRequest',
            allow ? { requestId: id } : { requestId: id, errorReason: 'BlockedByClient' }).catch(() => {
            // Chromium may already have cancelled this interception during a route change.
            // The actual utilization request has its own scoped loadingFailed handler below.
          })
          return
        }
        if (method === 'Network.requestWillBeSent') {
          requests.delete(id) // A redirect reuses the request ID.
          const req = record(params.request)
          if (params.frameId !== frameId || req?.method !== 'GET'
            || typeof params.documentURL !== 'string' || !isUsagePage(params.documentURL)) return
          if (!matchesQuery(req.url, binding.projectId, models)) {
            if (typeof req.url === 'string' && req.url.startsWith('https://api.openai.com/v1/dashboard/organization/usage/rate_limits?')
              && new URL(req.url).searchParams.get('view') === 'utilization') discardedAttempt = true
            return
          }
          const organization = header(req.headers, 'openai-organization')
          if (organization !== binding.organizationId) {
            fail('authorization_required', organization ? 'organization_mismatch' : 'organization_missing')
            return
          }
          ++queryRevision
          discardedAttempt = false
          requests.set(id, false)
        } else if (method === 'Network.responseReceived' && params.type === 'Document' && params.frameId === frameId) {
          const res = record(params.response)
          if (typeof res?.url === 'string' && isUsagePage(res.url)) {
            const error = dashboardHttpError(res.status, res.headers)
            if (error) reject(error)
          }
        } else if (requests.has(id)) {
          if (method === 'Network.responseReceived') {
            const res = record(params.response)
            if (!matchesQuery(res?.url, binding.projectId, models) || params.frameId !== frameId) { fail(); return }
            if (res?.status !== 200) { reject(dashboardHttpError(res?.status, res?.headers) ?? new DashboardRateError('unavailable')); return }
            requests.set(id, true)
          } else if (method === 'Network.loadingFailed') {
            requests.delete(id)
            if (!params.canceled && params.errorText !== 'net::ERR_ABORTED') fail()
            else discardedAttempt = true
          } else if (method === 'Network.loadingFinished' && requests.get(id)) {
            requests.set(id, false) // Keep the read in flight until its JSON has been consumed.
            void debug.sendCommand('Network.getResponseBody', { requestId: id }).then(result => {
              if (signal.aborted || contents.isDestroyed() || !isUsagePage(contents.getURL())) { fail(); return }
              const json = result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body
              resolve(parseDashboardModelRates(JSON.parse(json)))
            }).catch(() => fail())
          }
        }
      })
      await debug.sendCommand('Page.enable')
      await debug.sendCommand('Page.setLifecycleEventsEnabled', { enabled: true })
      await debug.sendCommand('Network.enable')
      await debug.sendCommand('Fetch.enable', { patterns: [{ urlPattern: 'https://api.openai.com/v1/dashboard/organization/usage/*', requestStage: 'Request' }] })
      signal.throwIfAborted()
      await win.loadURL(page.href)
    }
    void collect().catch(() => fail())
    return await promise
  } finally {
    signal.removeEventListener('abort', abort)
    if (!win.isDestroyed()) win.destroy()
  }
}
