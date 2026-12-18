// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow } from 'electron'
import type { DashboardModelRates, DashboardRateReading } from '@shared/providers/providerRateLimits'
import { DashboardRateError, type DashboardBinding, type DashboardObservationSet } from './dashboard-rate-types'
import { googleBillingPartition, GOOGLE_STUDIO_PAGE_READ_MS } from './google-billing-browser'
import { rateLimitDelay } from './provider-quota-adapters'

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const compact = /^(?:(?:\d+(?:,\d{3})*)(?:\.\d+)?[KMBT]?|∞|Unlimited|N\/A|[-—–])$/iu
export function studioRateReading(value: unknown): DashboardRateReading | undefined {
  if (typeof value !== 'string') return
  const parts = value.trim().split(/\s+\/\s+/u)
  if (parts.length !== 2 || !parts.every(part => compact.test(part))) return
  const number = (part: string) => {
    const n = /^[\d,]+$/u.test(part) ? Number(part.replaceAll(',', '')) : NaN
    return Number.isSafeInteger(n) ? n : undefined
  }
  return { display: parts.join(' / '), usage: number(parts[0]), limit: number(parts[1]) }
}

/** Runs in the isolated official page. Verify the selected project option's ID;
 * the URL and the human-readable project name alone do not establish ownership. */
function collectStudioTable(project: string) {
  return new Promise(resolve => {
    const read = () => {
      const url = new URL(location.href)
      if (url.origin !== 'https://aistudio.google.com' || url.pathname !== '/rate-limit' || url.searchParams.get('project') !== project) return 'unavailable'
      const label = (el: Element) => (el.getAttribute('aria-labelledby') ?? '').trim().split(/\s+/u)
        .map(id => document.getElementById(id)?.textContent?.trim()).join(' ')
      const picker = Array.from(document.querySelectorAll<HTMLElement>('mat-select[role=combobox]')).find(el => label(el) === 'Project')
      const table = Array.from(document.querySelectorAll('table')).find(t => t.querySelector('th.mat-column-RPM') && t.querySelector('th.mat-column-TPM') && t.querySelector('th.mat-column-RPD'))
      if (!picker || !/peak usage per model compared to its limit over the last 28 days/iu.test(document.body.innerText)) return
      if (picker.getAttribute('aria-expanded') !== 'true') picker.click()
      const panel = document.getElementById(picker.getAttribute('aria-controls') ?? '')
      const selected = panel?.querySelector('[role=option][aria-selected=true] [data-test-id=sub-text]')?.textContent?.trim()
      if (!selected) return
      if (selected !== project) return 'unavailable'
      if (!table) return
      const rows = Array.from(table.querySelectorAll('tbody tr')).flatMap(row => {
        const model = row.querySelector('td.mat-column-Model[data-test-id]')?.getAttribute('data-test-id')
        if (!model) return []
        const cell = (code: string) => row.querySelector('td.mat-column-' + code + ' .metric-value')?.textContent?.trim().replace(/\s+/gu, ' ')
        return [{ model, rpm: cell('RPM'), tpm: cell('TPM'), rpd: cell('RPD') }]
      })
      if (rows.length && rows.every(row => row.rpm || row.tpm || row.rpd)) return rows
      if (!rows.length && /no (?:usage|data|models) (?:available|found|to display)/iu.test(table.textContent ?? '')) return []
    }
    const check = () => {
      const result = read()
      if (result !== undefined) { observer.disconnect(); resolve(result) }
    }
    const observer = new MutationObserver(check)
    observer.observe(document.documentElement, { attributes: true, childList: true, characterData: true, subtree: true })
    check()
  })
}

export async function readGoogleStudioDashboardRates(binding: DashboardBinding, signal: AbortSignal): Promise<DashboardObservationSet> {
  signal.throwIfAborted()
  const page = new URL('https://aistudio.google.com/rate-limit')
  page.search = new URLSearchParams({ project: binding.projectId, timeRange: 'last-28-days', hl: 'en' }).toString()
  const window = new BrowserWindow({ show: false, webPreferences: { partition: googleBillingPartition(binding.connectionId),
    nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } })
  const contents = window.webContents
  contents.session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const stop = AbortSignal.any([signal, AbortSignal.timeout(GOOGLE_STUDIO_PAGE_READ_MS)])
  try {
    const result = await new Promise<unknown>((resolve, reject) => {
      const failed = () => reject(new DashboardRateError('unavailable'))
      stop.addEventListener('abort', failed, { once: true })
      window.once('closed', () => { stop.removeEventListener('abort', failed); failed() })
      contents.on('render-process-gone', failed)
      const guard = (e: { preventDefault(): void }, value: string) => {
        const target = new URL(value)
        if (value === 'about:blank') return
        if (target.origin === page.origin && target.pathname === page.pathname) return
        e.preventDefault()
        reject(new DashboardRateError(target.hostname === 'accounts.google.com' ? 'authorization_required' : 'unavailable'))
      }
      contents.on('will-navigate', guard)
      contents.on('will-redirect', (e, url, _inplace, main) => { if (main) guard(e, url) })
      contents.on('did-navigate', (_e, _url, status) => {
        if (status >= 400) reject(new DashboardRateError(status === 429 ? 'rate_limited' : status === 401 || status === 403 ? 'authorization_required' : 'unavailable'))
      })
      const collect = async () => {
        // The initial table can contain limits and transient dashes while Google's
        // independent chart requests are still in flight. Observe their lifecycle only.
        await window.loadURL('about:blank')
        stop.throwIfAborted()
        const debug = contents.debugger
        debug.attach('1.3')
        const pending = new Map<string, string>(), finished = new Set<string>()
        let frameId: string | undefined, loaderId: string | undefined, revision = 0, settledRevision = -1, reading = false
        const rpc = 'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/'
        const inspect = () => {
          if (reading || stop.aborted || settledRevision !== revision || pending.size || finished.size !== 2) return
          reading = true
          const sequence = revision
          void contents.mainFrame.executeJavaScript(`(${collectStudioTable.toString()})(${JSON.stringify(binding.projectId)})`).then(value => {
            if (sequence === revision && !pending.size) resolve(value)
          }, failed).finally(() => {
            reading = false
            if (sequence !== revision) inspect()
          })
        }
        debug.on('message', (_event, method, params) => {
          if (method === 'Page.frameNavigated' && !params.frame.parentId) {
            frameId = params.frame.id; loaderId = params.frame.loaderId
            pending.clear(); finished.clear(); revision++
          } else if (method === 'Network.requestWillBeSent' && params.frameId === frameId && params.request.method === 'POST') {
            const name = ['FetchMetricTimeSeries', 'ListModelRateLimits'].find(n => params.request.url === rpc + n)
            if (name) { pending.set(params.requestId, name); revision++ }
          } else if (method === 'Network.responseReceived' && pending.has(params.requestId) && params.response.status >= 400) {
            const status = params.response.status
            // Only a retry hint leaves this branch; no account or authorization headers are retained.
            const retry = Object.entries(params.response.headers ?? {}).find(([name]) => name.toLowerCase() === 'retry-after')?.[1]
            const delay = typeof retry === 'string' ? rateLimitDelay(new Headers({ 'retry-after': retry })) : undefined
            reject(new DashboardRateError(status === 429 ? 'rate_limited' : status === 401 || status === 403 ? 'authorization_required' : 'unavailable', delay))
          } else if (method === 'Network.loadingFailed' && pending.delete(params.requestId)) {
            if (!params.canceled) failed()
          } else if (method === 'Network.loadingFinished' && pending.has(params.requestId)) {
            finished.add(pending.get(params.requestId)!); pending.delete(params.requestId)
          } else if (method === 'Page.lifecycleEvent' && params.loaderId === loaderId && params.frameId === frameId
            && (params.name === 'networkIdle' || params.name === 'networkAlmostIdle') && !pending.size) {
            settledRevision = revision
            inspect()
          }
        })
        await Promise.all([debug.sendCommand('Page.enable'), debug.sendCommand('Network.enable')])
        await debug.sendCommand('Page.setLifecycleEventsEnabled', { enabled: true })
        await window.loadURL(page.href)
      }
      void collect().catch(failed)
    })
    if (!Array.isArray(result)) throw new DashboardRateError('unavailable')
    const models = new Map<string, DashboardModelRates>()
    for (const row of result) {
      if (!record(row) || typeof row.model !== 'string' || !row.model.trim()) continue
      const tpm = studioRateReading(row.tpm), rpm = studioRateReading(row.rpm), rpd = studioRateReading(row.rpd)
      if (tpm || rpm || rpd) models.set(row.model.toLowerCase(), { tpm, rpm, rpd })
    }
    if (result.length && !models.size) throw new DashboardRateError('unavailable')
    return { models, truncated: false }
  } finally { if (!window.isDestroyed()) window.destroy() }
}
