// SPDX-License-Identifier: MPL-2.0
import type { WebContents } from 'electron'
import type { BrowserDebugger, BrowserDebuggerLease } from './browser-debugger'
import type { RuleRequest } from './browser-extension-rules'
import { object } from './browser-extension-packages'

type Headers = Record<string, string[]>
type MatchHeaders = (input: RuleRequest, stage: 'requestHeaders' | 'responseHeaders', headers: Headers) => Promise<Headers | undefined>
interface Scope { tabIds?: number[]; excludedTabIds?: number[] }
const integers = (value: unknown) => { if (!Array.isArray(value) || value.some(item => !Number.isInteger(item))) throw new Error('Invalid rule tab ids.'); return value as number[] }

/** Dedicated-worker requests can lose their tab id in Electron. Native DNR
 * owns validation/storage; a tab-owned CDP lease preserves scoped header rules
 * for that tab and its dedicated workers, never a guessed active tab. */
export class BrowserExtensionHeaderRules {
  private readonly rules = new Map<string, Scope[]>()
  private readonly tabs = new Map<number, WebContents>()
  private readonly bindings = new Map<number, { lease?: BrowserDebuggerLease; ready: Promise<void>; closed: boolean; children: Set<string> }>()
  constructor(private readonly debuggerFor: (contents: WebContents) => BrowserDebugger, private readonly match: MatchHeaders) {}

  async sync(id: string, conditions: Record<string, unknown>[]) {
    const rules = conditions.map(condition => ({
      tabIds: condition.tabIds === undefined ? undefined : integers(condition.tabIds),
      excludedTabIds: condition.excludedTabIds === undefined ? undefined : integers(condition.excludedTabIds),
    }))
    this.rules.set(id, rules)
    await this.refresh()
  }
  remove(id: string) { this.rules.delete(id); void this.refresh().catch(console.error) }
  track(contents: WebContents) { this.tabs.set(contents.id, contents); void this.refresh().catch(console.error) }
  readyForTab(id: number) { return this.bindings.get(id)?.ready ?? Promise.resolve() }
  untrack(id: number) { this.tabs.delete(id); void this.release(id) }
  private affects(tabId: number) {
    return [...this.rules.values()].some(scopes => scopes.some(({ tabIds, excludedTabIds }) =>
      (!tabIds || tabIds.includes(tabId)) && !excludedTabIds?.includes(tabId)))
  }
  private async refresh() {
    await Promise.all([...this.tabs].map(async ([id, contents]) => {
      if (contents.isDestroyed() || !this.affects(id)) { await this.release(id); return }
      if (!this.bindings.has(id)) {
        const binding = { ready: Promise.resolve(), closed: false, children: new Set<string>() } as { lease?: BrowserDebuggerLease; ready: Promise<void>; closed: boolean; children: Set<string> }
        this.bindings.set(id, binding); binding.ready = this.attach(contents, binding)
      }
      await this.bindings.get(id)?.ready
    }))
  }
  private async release(id: number) {
    const binding = this.bindings.get(id); if (!binding) return
    this.bindings.delete(id); binding.closed = true
    await binding.ready.catch(() => {})
    if (binding.lease) {
      await Promise.all([...binding.children].map(sessionId => binding.lease!.send('Fetch.disable', {}, sessionId).catch(() => {})))
      await binding.lease.release()
    }
  }
  private async attach(contents: WebContents, binding: { lease?: BrowserDebuggerLease; closed: boolean; children: Set<string> }) {
    const origins = new Map<string, string>(), requests = new Map<string, string>(), setups = new Set<Promise<unknown>>()
    const origin = (url: unknown) => { try { return new URL(String(url)).origin } catch { return 'null' } }
    const setup = async (sessionId?: string, worker = false) => {
      if (binding.closed) return
      if (worker) {
        await binding.lease!.send('Network.enable', {}, sessionId)
        await binding.lease!.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }, { urlPattern: '*', requestStage: 'Response' }] }, sessionId)
      }
      await binding.lease!.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId)
    }
    binding.lease = await this.debuggerFor(contents).acquire((method, params, sessionId) => {
      if (method === 'Target.attachedToTarget' && typeof params.sessionId === 'string') {
        const child = params.sessionId, info = object(params.targetInfo)
        const pending = (async () => {
          try { if (info.type === 'worker' || info.type === 'iframe') { binding.children.add(child); origins.set(child, origin(info.url)); await setup(child, info.type === 'worker') } }
          finally { await binding.lease!.send('Runtime.runIfWaitingForDebugger', {}, child) }
        })().catch(console.error).finally(() => setups.delete(pending))
        setups.add(pending)
      } else if (method === 'Network.requestWillBeSent') requests.set(`${sessionId ?? ''}:${String(params.requestId)}`, origin(params.documentURL))
      else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') requests.delete(`${sessionId ?? ''}:${String(params.requestId)}`)
      else if (method === 'Fetch.requestPaused' && sessionId && binding.children.has(sessionId)) {
        void (async () => {
          const request = object(params.request), response = params.responseStatusCode !== undefined || params.responseErrorReason !== undefined
          const key = `${sessionId ?? ''}:${String(params.networkId)}`
          const observedOrigin = requests.get(key)
          const initiator = observedOrigin && observedOrigin !== 'null' ? observedOrigin : origins.get(sessionId) ?? 'null'
          const headers: Headers = Object.create(null)
          if (response && Array.isArray(params.responseHeaders)) {
            for (const header of params.responseHeaders.map(object)) {
              if (typeof header.name === 'string' && typeof header.value === 'string') (headers[header.name] ??= []).push(header.value)
            }
          } else for (const [name, value] of Object.entries(object(request.headers))) headers[name] = [String(value)]
          const type = ({ Document: 'main_frame', XHR: 'xmlhttprequest', Fetch: 'xmlhttprequest', Media: 'media', Script: 'script', Image: 'image', Stylesheet: 'stylesheet', Font: 'font' } as Record<string, string>)[String(params.resourceType)] ?? 'other'
          const result = !binding.closed && typeof request.url === 'string' && !params.responseErrorReason
            ? await this.match({ tabId: contents.id, url: request.url, method: String(request.method).toLowerCase(), type,
              initiator: initiator === 'null' ? undefined : initiator, topUrl: contents.getURL() },
            response ? 'responseHeaders' : 'requestHeaders', headers) : undefined
          const changed = result && Object.entries(result).flatMap(([name, values]) => values.map(value => ({ name, value })))
          if (response) await binding.lease!.send('Fetch.continueResponse', { requestId: params.requestId, ...(changed && params.responseStatusCode ? { responseCode: params.responseStatusCode, responsePhrase: params.responseStatusText, responseHeaders: changed } : {}) }, sessionId)
          else await binding.lease!.send('Fetch.continueRequest', { requestId: params.requestId, ...(changed ? { headers: changed } : {}) }, sessionId)
        })().catch(async error => { console.error('[browser-extension-headers]', error); await binding.lease?.send('Fetch.continueRequest', { requestId: params.requestId }, sessionId).catch(() => {}) })
      }
    })
    await setup(); await Promise.all([...setups])
  }
}
