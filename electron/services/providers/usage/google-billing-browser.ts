// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow, session, type WebFrameMain } from 'electron'
import { googleBillingUrl, mergeGoogleBillingFrames, type GoogleBillingCapture } from '@shared/providers/googleBilling'
import { isGoogleBillingAccountPage, isGoogleBillingNavigationAllowed as permittedPage, isGoogleBillingSessionHandoff } from './google-billing-navigation'

interface BrowserEntry { window: BrowserWindow; epoch: number; closing: boolean; awaitingLogin?: boolean; failure?: { error: string; diagnostic: string } }
export const googleBillingPartition = (id: string) => `persist:hbs-google-billing-${id}`
export const GOOGLE_STUDIO_PAGE_READ_MS = 25_000
const billingPage = (raw: string) => { try { const url = new URL(raw); return url.origin === 'https://aistudio.google.com' && url.pathname === '/billing' } catch { return false } }
const diagnosticOrigin = (raw: string) => { try { return new URL(raw).origin } catch { return 'invalid_url' } }

/** Dedicated account windows do not share HBS privileges or external browser profiles. */
export class GoogleBillingBrowser {
  private readonly entries = new Map<string, BrowserEntry>()
  constructor(private readonly collector: () => string, private readonly changed: (id: string) => void = () => {}) {}

  async open(id: string, visible = true, accountId?: string, projectId?: string): Promise<void> {
    let entry = this.entries.get(id)
    if (!entry) {
      const window = new BrowserWindow({ width: 1100, height: 780, show: false, title: 'Gemini 账务连接', autoHideMenuBar: true,
        webPreferences: { partition: googleBillingPartition(id), nodeIntegration: false, contextIsolation: true, sandbox: true },
      })
      window.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      entry = { window, epoch: 0, closing: false }; this.entries.set(id, entry)
      const owned = entry
      const accountSession = session.fromPartition(googleBillingPartition(id))
      accountSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      const blockedNavigation = (url: string) => { owned.failure = { error: 'google_billing_navigation_blocked', diagnostic: `blocked_origin=${diagnosticOrigin(url)}` } }
      window.webContents.setWindowOpenHandler(({ url }) => {
        if (!permittedPage(url)) { blockedNavigation(url); return { action: 'deny' } }
        return { action: 'allow', overrideBrowserWindowOptions: { parent: window, autoHideMenuBar: true, webPreferences: { partition: googleBillingPartition(id), nodeIntegration: false, contextIsolation: true, sandbox: true } } }
      })
      const guardNavigation = (navigation: { preventDefault: () => void }, url: string) => { if (!permittedPage(url)) { navigation.preventDefault(); blockedNavigation(url) } }
      const guardRedirect = (navigation: { preventDefault: () => void }, url: string, _inPlace: boolean, mainFrame: boolean) => {
        if (mainFrame !== false) return guardNavigation(navigation, url)
        // Embedded payment/auth frames have no Host privileges. Their HTTPS redirects do not
        // navigate the account window, and only trusted payment frames are ever collected.
        try { if (new URL(url).protocol !== 'https:') navigation.preventDefault() } catch { navigation.preventDefault() }
      }
      window.webContents.on('will-navigate', guardNavigation)
      window.webContents.on('will-redirect', guardRedirect)
      window.webContents.on('did-create-window', child => {
        child.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
        child.webContents.on('will-navigate', guardNavigation)
        child.webContents.on('will-redirect', guardRedirect)
        child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      })
      window.webContents.on('did-start-navigation', (_event, url, _inPlace, mainFrame) => {
        if (mainFrame) {
          owned.epoch += 1
          if (permittedPage(url)) owned.failure = undefined
          if (isGoogleBillingAccountPage(url)) owned.awaitingLogin = true
        }
      })
      const navigated = (url: string) => { if (permittedPage(url)) owned.failure = undefined; if (isGoogleBillingAccountPage(url)) owned.awaitingLogin = true }
      window.webContents.on('did-redirect-navigation', (_event, url, _inPlace, mainFrame) => { if (mainFrame) navigated(url) })
      window.webContents.on('did-navigate', (_event, url) => navigated(url))
      const pageReady = () => { if (this.entries.get(id) === owned && !owned.closing && billingPage(window.webContents.getURL())) this.changed(id) }
      window.webContents.on('did-stop-loading', pageReady)
      window.webContents.on('did-navigate-in-page', (_event, _url, mainFrame) => { if (mainFrame) pageReady() })
      window.webContents.on('did-fail-load', (_event, errorCode, _description, url, mainFrame) => {
        if (mainFrame && errorCode !== -3) owned.failure = { error: 'google_billing_page_load_failed', diagnostic: `net_error=${errorCode}; origin=${diagnosticOrigin(url)}` }
      })
      window.on('unresponsive', () => { owned.failure = { error: 'google_billing_browser_unresponsive', diagnostic: 'renderer_unresponsive' } })
      window.on('responsive', () => { if (owned.failure?.error === 'google_billing_browser_unresponsive') owned.failure = undefined })
      window.webContents.on('render-process-gone', (_event, details) => { owned.failure = { error: 'google_billing_page_load_failed', diagnostic: `renderer_exit=${details.reason}` } })
      window.on('close', event => { if (!owned.closing) { event.preventDefault(); window.hide() } })
      window.on('closed', () => { if (this.entries.get(id) === owned) this.entries.delete(id) })
      await window.loadURL(googleBillingUrl(accountId, projectId))
    } else if (accountId && entry.window.webContents.getURL() !== googleBillingUrl(accountId, projectId)) await entry.window.loadURL(googleBillingUrl(accountId, projectId))
    if (visible) { entry.window.show(); entry.window.focus() }
  }

  status(id: string): { error?: string; diagnostic?: string } { return { ...this.entries.get(id)?.failure } }

  async capture(id: string, accountId?: string, projectId?: string, refresh = true): Promise<GoogleBillingCapture> {
    const previousUrl = this.entries.get(id)?.window.webContents.getURL()
    const alreadyLoaded = accountId ? previousUrl === googleBillingUrl(accountId, projectId) : previousUrl?.startsWith('https://aistudio.google.com/')
    await this.open(id, false, accountId, projectId)
    const entry = this.entries.get(id)!
    if (refresh && entry.failure?.diagnostic === 'page_read_timeout') entry.failure = undefined
    if (refresh && alreadyLoaded) await entry.window.loadURL(accountId ? googleBillingUrl(accountId, projectId) : previousUrl!)
    const deadline = Date.now() + GOOGLE_STUDIO_PAGE_READ_MS
    let lastError = 'google_billing_page_not_ready'
    const readBeforeDeadline = async <T>(read: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([read, new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { entry.failure = { error: 'google_billing_page_not_ready', diagnostic: 'page_read_timeout' }; reject(new Error(entry.failure.error)) }, Math.max(0, deadline - Date.now()))
        })])
      } finally { clearTimeout(timer) }
    }
    while (Date.now() < deadline) {
      if (this.entries.get(id) !== entry || entry.window.isDestroyed()) throw new Error('google_billing_browser_closed')
      if (entry.failure) throw new Error(entry.failure.error)
      const contents = entry.window.webContents, url = contents.getURL(), epoch = entry.epoch
      if (isGoogleBillingAccountPage(url) && !isGoogleBillingSessionHandoff(url) && !contents.isLoading()) {
        const login: unknown = await readBeforeDeadline(contents.mainFrame.executeJavaScript(this.collector()))
        if (this.entries.get(id) !== entry || entry.window.isDestroyed()) throw new Error('google_billing_browser_closed')
        if (entry.epoch !== epoch || contents.getURL() !== url) continue
        if (login && typeof login === 'object' && (login as { kind?: unknown }).kind === 'login') throw new Error((login as { blocked?: unknown }).blocked === true ? 'google_billing_embedded_login_blocked' : 'google_billing_sign_in_required')
      }
      if (!contents.isLoading()) {
        try {
          const main = contents.mainFrame
          const frames = main.framesInSubtree.filter((frame: WebFrameMain) => {
            try { return frame === main || new URL(frame.url).origin === 'https://payments.google.com' } catch { return false }
          })
          const values = await readBeforeDeadline(Promise.all(frames.map(frame => frame.executeJavaScript(this.collector()))))
          if (this.entries.get(id) !== entry || entry.window.isDestroyed()) throw new Error('google_billing_browser_closed')
          if (entry.epoch !== epoch) continue
          const capture = mergeGoogleBillingFrames(values)
          if (accountId && capture.accountId !== accountId) throw new Error('google_billing_account_mismatch')
          // Close the completed authentication surface once, leaving the account session alive.
          // Reopening an already authenticated billing window remains a user action.
          if (entry.awaitingLogin) { entry.awaitingLogin = false; entry.window.hide() }
          return capture
        } catch (error) { lastError = error instanceof Error && error.message.startsWith('google_billing_') ? error.message : 'google_billing_page_changed' }
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    throw new Error(lastError)
  }
  close(id: string): void { const entry = this.entries.get(id); if (!entry) return; entry.closing = true; this.entries.delete(id); entry.window.destroy() }
  async signOut(id: string): Promise<void> { this.close(id); const accountSession = session.fromPartition(googleBillingPartition(id)); await accountSession.clearStorageData(); await accountSession.clearAuthCache() }
  stop(): void { for (const id of this.entries.keys()) this.close(id) }
}
