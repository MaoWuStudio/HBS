// SPDX-License-Identifier: MPL-2.0
import { webFrameMain, type Session, type WebContents, type WebFrameMain } from 'electron'
import { extensionSites } from './browser-extension-permissions'
import { matchesExtensionPattern } from './browser-extension-user-scripts'
import type { BrowserExtensionDownloadRequests } from './browser-extension-download-requests'
import { BrowserExtensionHeaderRules } from './browser-extension-header-rules'
import { BrowserExtensionRules, changeHeaders, decision, type Match, type RuleExtension, type RuleRequest } from './browser-extension-rules'
import type { BrowserDebugger } from './browser-debugger'

interface Host {
  extensions: () => RuleExtension[]
  ownsTab: (tabId: number) => boolean
  windowId: () => number
  allowedUrl: (url: string) => boolean
  debuggerFor: (contents: WebContents) => BrowserDebugger
  emit: (id: string, name: string, value: unknown) => void
}
type Request = Electron.OnBeforeRequestListenerDetails
type Observation = Request | Electron.OnBeforeRedirectListenerDetails | Electron.OnHeadersReceivedListenerDetails
  | Electron.OnBeforeSendHeadersListenerDetails | Electron.OnResponseStartedListenerDetails
  | Electron.OnSendHeadersListenerDetails | Electron.OnCompletedListenerDetails | Electron.OnErrorOccurredListenerDetails
type Response = Electron.OnHeadersReceivedListenerDetails
type Grants = Map<BrowserExtensionRules, number>
interface Pending {
  input: RuleRequest
  rules: Match[]
  inherited: Grants
  matchers: Map<string, BrowserExtensionRules>
}

const types: Partial<Record<Request['resourceType'], string>> = {
  mainFrame: 'main_frame', subFrame: 'sub_frame', xhr: 'xmlhttprequest', webSocket: 'websocket', cspReport: 'csp_report',
}
const typeOf = (details: Observation) => types[details.resourceType] ?? details.resourceType
const isNetwork = (url: string) => /^(?:https?|wss?):\/\//u.test(url)
const headerList = (headers: Record<string, string | string[]>) => Object.entries(headers)
  .flatMap(([name, items]) => [items].flat().map(value => ({ name, value })))

function authorized(ext: RuleExtension, details: Pick<Observation, 'url' | 'initiatorOrigin' | 'resourceType'>) {
  const sites = extensionSites(ext.manifest, ext.grants)
  const matches = (raw: string) => sites.some(site => matchesExtensionPattern(site, raw.replace(/^ws(s?):/u, 'http$1:')))
  if (!matches(details.url)) return false
  const origin = details.initiatorOrigin
  if (!origin || origin === 'null' || details.resourceType === 'mainFrame') return true
  return origin === 'chrome-extension://' + ext.id || matches(origin)
}

function inheritedGrants(details: Request, grants: WeakMap<WebFrameMain, Grants>) {
  const result: Grants = new Map()
  let frame = details.frame
  if (details.resourceType === 'mainFrame' || !frame || frame.isDestroyed() || frame.detached) return result
  if (details.resourceType === 'subFrame') frame = frame.parent
  while (frame) {
    for (const [matcher, priority] of grants.get(frame) ?? []) result.set(matcher, Math.max(priority, result.get(matcher) ?? 0))
    frame = frame.parent
  }
  return result
}

/** Electron 45 selects either its Session listeners or Chromium's extension
 * request proxy for a partition. Keep the Host in control and ask Chromium's
 * compiled rulesets for matches on requests the Host already authorized. */
export class BrowserExtensionNetwork {
  private readonly matchers = new Map<string, BrowserExtensionRules>()
  private readonly pending = new Map<number, Pending>()
  private readonly frameGrants = new WeakMap<WebFrameMain, Grants>()
  private readonly navigations = new WeakMap<WebContents, Map<number, { url: string; grants: Grants }>>()
  readonly workers: BrowserExtensionHeaderRules

  constructor(session: Session, private readonly host: Host, downloads: BrowserExtensionDownloadRequests) {
    this.workers = new BrowserExtensionHeaderRules(host.debuggerFor, async (input, stage, headers) => {
      if (!this.host.ownsTab(input.tabId) || !this.host.allowedUrl(input.url)) return
      const rules = await this.evaluate(input, new Map(), new Map(this.matchers), stage === 'responseHeaders' ? headers : undefined)
      return changeHeaders(rules.filter(rule => rule.scoped), stage, headers)
    })
    const web = session.webRequest
    if (!web) return
    web.onBeforeSendHeaders((details, reply) => {
      this.notify('onBeforeSendHeaders', details)
      try {
        const headers = changeHeaders(this.active(details), 'requestHeaders', details.requestHeaders)
        if (!headers) return reply({})
        reply({ requestHeaders: Object.fromEntries(Object.entries(headers).map(([name, values]) => [name, values.join(', ')])) })
      } catch { reply({ cancel: true }) }
    })
    web.onHeadersReceived((details, reply) => {
      this.notify('onHeadersReceived', details)
      void this.response(details, downloads).then(reply, () => reply({ cancel: true }))
    })
    web.onSendHeaders(details => this.notify('onSendHeaders', details))
    web.onResponseStarted(details => this.notify('onResponseStarted', details))
    web.onBeforeRedirect(details => { this.pending.delete(details.id); this.notify('onBeforeRedirect', details) })
    web.onCompleted(details => { this.pending.delete(details.id); this.notify('onCompleted', details) })
    web.onErrorOccurred(details => { this.pending.delete(details.id); this.notify('onErrorOccurred', details) })
  }

  track(contents: WebContents) {
    this.workers.track(contents)
    // A navigation may swap renderer processes. Commit the exception to
    // the actual document only, never to the previous document or the tab.
    const pending = new Map<number, { url: string; grants: Grants }>()
    this.navigations.set(contents, pending)
    contents.on('did-frame-navigate', (_, url, _status, _text, main, processId, routingId) => {
      const frame = webFrameMain.fromId(processId, routingId)
      if (!frame) return
      const match = pending.get(frame.frameTreeNodeId)
      if (main) pending.clear()
      else pending.delete(frame.frameTreeNodeId)
      if (match && match.url.split('#')[0] === url.split('#')[0]) this.frameGrants.set(frame, match.grants)
      else this.frameGrants.delete(frame)
    })
  }

  async register(id: string, contents: WebContents, installed: boolean) {
    this.revoke(id)
    const ext = this.host.extensions().find(item => item.id === id)
    if (!ext) return
    const matcher = new BrowserExtensionRules(ext, contents, () => { if (this.matchers.get(id) === matcher) this.revoke(id) })
    this.matchers.set(id, matcher)
    await this.refresh(id, installed)
  }

  async refresh(id: string, installed = false) {
    const matcher = this.matchers.get(id)
    if (!matcher) return
    const scopes = await matcher.refresh(installed)
    if (scopes && this.matchers.get(id) === matcher) await this.workers.sync(id, scopes)
  }

  revoke(id: string) {
    const matcher = this.matchers.get(id)
    this.matchers.delete(id)
    matcher?.close()
    this.workers.remove(id)
  }

  private tabId(details: Observation) {
    return details.webContentsId !== undefined && this.host.ownsTab(details.webContentsId) ? details.webContentsId : -1
  }
  private notify(event: string, details: Observation) {
    const web = isNetwork(details.url)
    if (!web && (!details.url.startsWith('chrome-extension://') || details.url.endsWith('/hbs-extension-management.html'))) return
    const recipients = this.host.extensions().filter(ext => ext.enabled && ext.permissions.includes('webRequest')
      && (web ? authorized(ext, details) : details.url.startsWith('chrome-extension://' + ext.id + '/')))
    if (!recipients.length) return
    const tabId = this.tabId(details)
    const frame = details.frame
    const child = frame && !frame.isDestroyed() && !frame.detached && frame.parent
    const info = {
      requestId: String(details.id), url: details.url, method: details.method, type: typeOf(details),
      tabId, windowId: tabId === -1 ? -1 : this.host.windowId(), timeStamp: Date.now(), initiator: details.initiatorOrigin,
      frameId: child ? frame.frameTreeNodeId : 0, parentFrameId: child ? child.parent ? child.frameTreeNodeId : 0 : -1,
      ...('requestHeaders' in details && { requestHeaders: headerList(details.requestHeaders) }),
      ...('responseHeaders' in details && { responseHeaders: headerList(details.responseHeaders ?? {}) }),
      ...('statusCode' in details && { statusCode: details.statusCode, statusLine: details.statusLine }),
      ...('redirectURL' in details && { redirectUrl: details.redirectURL }),
      ...('fromCache' in details && { fromCache: details.fromCache }),
      ...('ip' in details && { ip: details.ip }),
      ...('error' in details && { error: details.error }),
    }
    for (const ext of recipients) this.host.emit(ext.id, 'webRequest.' + event, info)
  }

  private active(details: Observation) {
    const state = this.pending.get(details.id)
    if (!state) return []
    const extensions = this.host.extensions()
    return state.rules.filter(rule => state.matchers.get(rule.owner) === this.matchers.get(rule.owner)
      && extensions.some(ext => ext.id === rule.owner && ext.enabled && authorized(ext, details)))
  }

  private async evaluate(input: RuleRequest, inherited: Grants, current: Map<string, BrowserExtensionRules>, response?: Record<string, string[]>, prior?: Match[]) {
    // Installation records are oldest first. Chromium has already resolved
    // priorities within each extension; a block wins across all extensions.
    const groups = await Promise.all(this.host.extensions().reverse().map(async ext => {
      const matcher = current.get(ext.id)
      if (!ext.enabled || !matcher || this.matchers.get(ext.id) !== matcher) return []
      const access = authorized(ext, { url: input.url, initiatorOrigin: input.initiator, resourceType: input.type === 'main_frame' ? 'mainFrame' : 'other' })
      if (!access && !ext.permissions.includes('declarativeNetRequest')) return []
      const previous = prior?.filter(rule => rule.owner === ext.id) ?? []
      if (prior && response && !matcher.response.matches(response)) return previous
      try {
        const rules = await matcher.match(input, response)
        return rules.filter(rule => rule.priority > (inherited.get(matcher) ?? 0)
          && (access || rule.action.type === 'block' || rule.action.type === 'upgradeScheme' || rule.action.type === 'allowAllRequests'))
      } catch (error) {
        if (this.matchers.get(ext.id) === matcher) console.warn('[browser-extensions] Rule matching failed:', ext.id, error)
        return previous
      }
    }))
    return groups.flat().filter(rule => current.get(rule.owner) === this.matchers.get(rule.owner))
  }

  private async response(details: Response, downloads: BrowserExtensionDownloadRequests): Promise<Electron.HeadersReceivedResponse> {
    const state = this.pending.get(details.id)
    if (!state) return downloads.response(details) ?? {}
    const navigation = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame'
    const node = navigation ? details.frame?.frameTreeNodeId : undefined
    if ([...state.matchers.values()].some(matcher => matcher.response.matches(details.responseHeaders ?? {}))) {
      state.rules = await this.evaluate(state.input, state.inherited, state.matchers, details.responseHeaders ?? {}, state.rules)
      const result = decision(state.rules, details.url)
      if (result.cancel) return { cancel: true }
      if (result.redirectURL) {
        if (!this.host.allowedUrl(result.redirectURL)) return { cancel: true }
        const headers = { ...details.responseHeaders }
        for (const key of Object.keys(headers)) if (key.toLowerCase() === 'location') delete headers[key]
        return { statusLine: 'HTTP/1.1 307 Temporary Redirect', responseHeaders: { ...headers, Location: [result.redirectURL] } }
      }
    }
    if (node !== undefined && details.webContents) {
      const grants: Grants = new Map()
      for (const rule of state.rules) {
        const matcher = state.matchers.get(rule.owner)
        if (matcher && rule.action.type === 'allowAllRequests') grants.set(matcher, rule.priority)
      }
      const pending = this.navigations.get(details.webContents)
      if (grants.size) pending?.set(node, { url: details.url, grants })
      else pending?.delete(node)
    }
    const responseHeaders = changeHeaders(this.active(details), 'responseHeaders', details.responseHeaders ?? {})
    return downloads.response(details, responseHeaders) ?? (responseHeaders ? { responseHeaders } : {})
  }

  async before(details: Request): Promise<{ cancel: boolean; redirectURL?: string }> {
    this.pending.delete(details.id)
    this.notify('onBeforeRequest', details)
    if (!this.matchers.size || !isNetwork(details.url)) return { cancel: false }
    const type = typeOf(details), tabId = this.tabId(details)
    const topUrl = type === 'main_frame' ? details.url : details.webContents?.getURL()
    const input: RuleRequest = { url: details.url, type, tabId, method: details.method.toLowerCase(),
      ...(topUrl && isNetwork(topUrl) && { topUrl }),
      ...(details.initiatorOrigin && details.initiatorOrigin !== 'null' && { initiator: details.initiatorOrigin }) }
    const inherited = inheritedGrants(details, this.frameGrants)
    const matchers = new Map(this.matchers)
    const rules = await this.evaluate(input, inherited, matchers)
    const result = decision(rules, details.url)
    if (!result.cancel && !result.redirectURL && (rules.length || [...matchers.values()].some(matcher => matcher.response.names.size))) {
      this.pending.set(details.id, { input, inherited, rules, matchers })
    }
    return result
  }
}
