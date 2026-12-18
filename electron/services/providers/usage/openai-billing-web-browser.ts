// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow, session } from 'electron'
import { OPENAI_BILLING_URL } from '@shared/providers/openaiBilling'
import { OPENAI_ORGANIZATION_URL, parseOpenAIWebBalanceObservation, type OpenAIWebBalanceObservation } from '@shared/providers/openaiBillingWeb'
import { collectOpenAIBillingPage } from './openai-billing-web-collector'
import { rateLimitDelay } from './provider-quota-adapters'

export interface OpenAIWebBrowserState { reading: boolean; visible?: boolean; error?: string; retryAt?: number; diagnostic?: string; observation?: OpenAIWebBalanceObservation }
interface Entry {
  window: BrowserWindow; epoch: number; closing: boolean; probing: boolean; timer?: ReturnType<typeof setTimeout>
  failedEpoch?: number
  expectedOrganizationId?: string; pendingProjectId?: string
  identity?: { organizationId: string; organizationName?: string; projectId: string }
  state: OpenAIWebBrowserState
  diagnostics: { navigation?: string; network?: string; script?: string; collection?: string }
}
export const openAIWebPartition = (id: string) => `persist:hbs-openai-billing-${id}`
const https = (raw: string) => { try { const url = new URL(raw); return url.protocol === 'https:' && !url.username && !url.password } catch { return false } }
const permittedNavigation = (raw: string) => raw === 'about:blank' || https(raw)
const origin = (raw: string) => { try { const value = new URL(raw).origin; return value === 'null' ? 'blank_or_non_web' : value } catch { return 'unknown' } }
const platformUrl = (raw: string) => { try { const url = new URL(raw); return url.origin === 'https://platform.openai.com' ? url : undefined } catch { return undefined } }
const pageScript = `(${collectOpenAIBillingPage.toString()})()`

/** Isolated web sessions expose no preload or Node capabilities. Login may follow HTTPS
 * SSO redirects; balance collection is restricted to the official Platform main frame.
 */
export class OpenAIBillingWebBrowser {
  private readonly entries = new Map<string, Entry>()
  private readonly settled = new Map<string, OpenAIWebBrowserState>()
  constructor(private readonly changed: (id: string) => void, private readonly now: () => number = Date.now) {}

  async open(id: string, expectedOrganizationId?: string, visible = true): Promise<void> {
    let entry = this.entries.get(id)
    if (!entry) {
      const window = new BrowserWindow({ width: 1100, height: 780, show: false, autoHideMenuBar: true, title: 'OpenAI 账单 · platform.openai.com',
        webPreferences: { partition: openAIWebPartition(id), nodeIntegration: false, contextIsolation: true, sandbox: true },
      })
      window.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      entry = { window, epoch: 0, closing: false, probing: false, expectedOrganizationId, state: { reading: true }, diagnostics: {} }
      this.entries.set(id, entry)
      const owned = entry, accountSession = session.fromPartition(openAIWebPartition(id))
      const billingContents = new Set([window.webContents.id])
      const belongsToBilling = (contentsId?: number) => contentsId == null || contentsId < 0 || billingContents.has(contentsId)
      accountSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      const guard = (event: { preventDefault: () => void }, url: string) => { if (!permittedNavigation(url)) { event.preventDefault(); owned.diagnostics.navigation = `blocked_origin=${origin(url)}`; this.changed(id) } }
      window.webContents.on('will-navigate', guard)
      window.webContents.on('will-redirect', guard)
      window.webContents.setWindowOpenHandler(({ url }) => {
        if (!window.isVisible()) {
          queueMicrotask(() => this.fail(id, owned, 'openai_balance_sign_in_required'))
          return { action: 'deny' }
        }
        return permittedNavigation(url) ? { action: 'allow', overrideBrowserWindowOptions: { parent: window, autoHideMenuBar: true,
          webPreferences: { partition: openAIWebPartition(id), nodeIntegration: false, contextIsolation: true, sandbox: true },
        } } : { action: 'deny' }
      })
      window.webContents.on('did-create-window', child => {
        const childId = child.webContents.id
        billingContents.add(childId)
        child.once('closed', () => billingContents.delete(childId))
        child.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
        child.webContents.on('will-navigate', guard); child.webContents.on('will-redirect', guard)
        child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      })
      window.webContents.on('did-start-navigation', (_event, url, _inPlace, mainFrame) => {
        if (mainFrame) { owned.epoch++; clearTimeout(owned.timer); owned.diagnostics = { navigation: `origin=${origin(url)}` } }
      })
      // Diagnostics deliberately retain no URL paths/queries, request bodies, headers,
      // console message bodies, email addresses or authentication tokens.
      accountSession.webRequest.onCompleted({ urls: ['https://*/*'] }, details => {
        if (this.entries.get(id) !== owned || !belongsToBilling(details.webContentsId) || details.statusCode < 400 || !['mainFrame', 'subFrame', 'script', 'xhr', 'stylesheet'].includes(details.resourceType)) return
        owned.diagnostics.network = `http=${details.statusCode}; resource=${details.resourceType}; origin=${origin(details.url)}`
        if (platformUrl(details.url) && details.statusCode === 429) {
          const headers = new Headers()
          for (const [name, values] of Object.entries(details.responseHeaders ?? {})) {
            if (/^(?:retry-after(?:-ms)?|x-ratelimit-(?:remaining|reset)-(?:requests|tokens))$/iu.test(name)) headers.set(name, values.join(','))
          }
          const now = this.now(), delay = rateLimitDelay(headers, now)
          owned.state.retryAt = Math.max(owned.state.retryAt ?? 0, now + (delay ?? 0))
          this.fail(id, owned, 'openai_balance_rate_limited')
        } else if (platformUrl(details.url) && details.statusCode === 401 && ['mainFrame', 'xhr'].includes(details.resourceType)) {
          this.fail(id, owned, 'openai_balance_sign_in_required')
        } else if (platformUrl(details.url) && details.statusCode >= 500 && ['mainFrame', 'xhr'].includes(details.resourceType)) {
          this.fail(id, owned, 'openai_balance_page_unavailable')
        } else this.changed(id)
      })
      accountSession.webRequest.onErrorOccurred({ urls: ['https://*/*'] }, details => {
        if (this.entries.get(id) !== owned || !belongsToBilling(details.webContentsId)) return
        const error = details.error.match(/ERR_[A-Z_]+/u)?.[0] ?? 'network_error'
        owned.diagnostics.network = `${error}; resource=${details.resourceType}; origin=${origin(details.url)}`
        if (error !== 'ERR_ABORTED' && platformUrl(details.url) && ['mainFrame', 'xhr'].includes(details.resourceType)) this.fail(id, owned, 'openai_balance_page_unavailable')
        else this.changed(id)
      })
      window.webContents.on('console-message', details => {
        if (details.level !== 'error') return
        const category = details.message.match(/(?:TypeError|ReferenceError|SyntaxError|ERR_[A-Z_]+)/u)?.[0] ?? 'page_script_error'
        owned.diagnostics.script = `${category}; origin=${origin(details.sourceId)}`; this.changed(id)
      })
      const ready = () => {
        if (this.entries.get(id) !== owned || owned.closing) return
        if (owned.failedEpoch === owned.epoch || owned.state.error === 'openai_balance_rate_limited') return
        const url = platformUrl(window.webContents.getURL())
        if (url) { owned.state = { ...owned.state, reading: true, error: undefined }; this.schedule(id, owned) }
        else this.fail(id, owned, 'openai_balance_sign_in_required')
      }
      window.webContents.on('did-stop-loading', ready)
      window.webContents.on('did-navigate-in-page', (_event, _url, mainFrame) => { if (mainFrame) ready() })
      window.webContents.on('page-title-updated', event => {
        event.preventDefault()
        try { window.setTitle(`OpenAI 账单 · ${new URL(window.webContents.getURL()).hostname}`) } catch { window.setTitle('OpenAI 账单') }
      })
      window.webContents.on('did-fail-load', (_event, code, _description, url, mainFrame) => { if (mainFrame && code !== -3) { owned.diagnostics.network = `net_error=${code}; origin=${origin(url)}`; this.fail(id, owned, 'openai_balance_page_unavailable') } })
      window.webContents.on('render-process-gone', () => this.fail(id, owned, 'openai_balance_page_unavailable'))
      window.on('close', event => { if (!owned.closing) { event.preventDefault(); window.hide(); if (!owned.state.reading) this.finish(id, owned) } })
      window.on('closed', () => { clearTimeout(owned.timer); if (this.entries.get(id) === owned) this.entries.delete(id) })
      if (visible) { window.show(); window.focus() }
      try { await window.loadURL(OPENAI_BILLING_URL) } catch { this.fail(id, owned, 'openai_balance_page_unavailable') }
    } else {
      entry.expectedOrganizationId = expectedOrganizationId
      if (visible) { entry.window.show(); entry.window.focus() }
    }
  }
  async refresh(id: string, expectedOrganizationId?: string): Promise<void> {
    const previous = this.entries.get(id)
    if (previous?.state.reading || (previous?.state.retryAt ?? 0) > this.now()) return
    // A new hidden window already starts loading in open(). Do not overwrite an
    // immediate load/login failure after that navigation resolves.
    if (!previous) { await this.open(id, expectedOrganizationId, false); return }
    const entry = this.entries.get(id)
    if (!entry) return
    entry.expectedOrganizationId = expectedOrganizationId
    entry.failedEpoch = undefined
    entry.state = { ...entry.state, reading: true, error: undefined, retryAt: undefined }; this.changed(id)
    try { await entry.window.loadURL(OPENAI_BILLING_URL) } catch { this.fail(id, entry, 'openai_balance_page_unavailable') }
  }
  status(id: string): OpenAIWebBrowserState {
    const entry = this.entries.get(id), diagnostic = entry ? Object.values(entry.diagnostics).join(' | ') : undefined
    if (!entry) return this.settled.get(id) ?? { reading: false }
    return { ...entry.state, visible: entry.window.isVisible(), ...(diagnostic ? { diagnostic } : {}) }
  }
  private finish(id: string, entry: Entry) {
    this.changed(id)
    // Keep the persisted partition, not a background page that could poll on its
    // own. A visible login/billing window remains under the user's control.
    if (this.entries.get(id) === entry && !entry.window.isVisible()) {
      const state = this.status(id)
      this.close(id); this.settled.set(id, state)
    }
  }
  private fail(id: string, entry: Entry, error: string) {
    if (this.entries.get(id) !== entry) return
    // Chromium can report did-fail-load after the HTTP response or a failed
    // subrequest. Keep the server cooldown and do not restart this same page's
    // collector when did-stop-loading arrives afterward.
    if (entry.state.error === 'openai_balance_rate_limited') error = entry.state.error
    entry.failedEpoch = entry.epoch
    clearTimeout(entry.timer); entry.state = { ...entry.state, reading: false, error }; this.finish(id, entry)
  }
  private schedule(id: string, entry: Entry) {
    clearTimeout(entry.timer)
    // Observe SPA rendering only. This timer never reloads a page or issues a billing request.
    entry.timer = setTimeout(() => { void this.probe(id, entry) }, 500)
  }
  private async probe(id: string, entry: Entry): Promise<void> {
    if (this.entries.get(id) !== entry || entry.closing || entry.window.isDestroyed() || entry.probing) return
    const contents = entry.window.webContents, url = platformUrl(contents.getURL()), epoch = entry.epoch
    if (!url) return
    entry.probing = true
    try {
      // The login application owns its redirects and token exchange. Never redirect
      // a landing page while that handoff may still be in progress.
      if (/^\/(?:login|signup|auth)(?:\/|$)/u.test(url.pathname)) { this.fail(id, entry, 'openai_balance_sign_in_required'); return }
      if (url.href !== OPENAI_ORGANIZATION_URL && !/^\/settings\/organization\/billing(?:\/overview)?\/?$/u.test(url.pathname)) {
        this.fail(id, entry, 'openai_balance_open_overview'); return
      }
      const result: unknown = await contents.mainFrame.executeJavaScript(pageScript)
      if (this.entries.get(id) !== entry || entry.epoch !== epoch || contents.getURL() !== url.href || entry.failedEpoch === epoch) return
      if (!result || typeof result !== 'object') throw new Error('invalid capture')
      const capture = result as ReturnType<typeof collectOpenAIBillingPage>
      if (capture.kind === 'waiting') {
        if (entry.diagnostics.collection !== capture.reason) { entry.diagnostics.collection = capture.reason; this.changed(id) }
        return
      }
      if (capture.kind === 'organization') {
        if (entry.pendingProjectId !== capture.projectId || entry.expectedOrganizationId && capture.organizationId !== entry.expectedOrganizationId) {
          this.fail(id, entry, 'openai_balance_organization_changed'); return
        }
        entry.identity = { organizationId: capture.organizationId, organizationName: capture.organizationName, projectId: capture.projectId }
        await entry.window.loadURL(OPENAI_BILLING_URL); return
      }
      if (capture.kind !== 'balance') throw new Error('invalid capture')
      if (!entry.identity || capture.projectId !== entry.identity.projectId) {
        entry.pendingProjectId = capture.projectId; await entry.window.loadURL(OPENAI_ORGANIZATION_URL); return
      }
      if (entry.expectedOrganizationId && entry.identity.organizationId !== entry.expectedOrganizationId) { this.fail(id, entry, 'openai_balance_organization_changed'); return }
      const observation = parseOpenAIWebBalanceObservation({ ...capture, ...entry.identity, observedAt: this.now() })
      entry.state = { reading: false, observation }; this.finish(id, entry)
    } catch { if (entry.epoch === epoch) this.fail(id, entry, 'openai_balance_page_unavailable') }
    finally {
      entry.probing = false
      if (this.entries.get(id) === entry && entry.state.reading && platformUrl(contents.getURL())) this.schedule(id, entry)
    }
  }
  close(id: string) {
    this.settled.delete(id)
    const entry = this.entries.get(id)
    if (!entry) return
    entry.closing = true; clearTimeout(entry.timer); this.entries.delete(id)
    const accountSession = session.fromPartition(openAIWebPartition(id))
    accountSession.webRequest.onCompleted(null); accountSession.webRequest.onErrorOccurred(null)
    entry.window.destroy()
  }
  async signOut(id: string) { this.close(id); const accountSession = session.fromPartition(openAIWebPartition(id)); await accountSession.clearStorageData(); await accountSession.clearAuthCache() }
  stop() { for (const id of this.entries.keys()) this.close(id); this.settled.clear() }
}
