// SPDX-License-Identifier: MPL-2.0
import type { CredentialFieldInventory, CredentialImportSource } from '@shared/contracts/credentialImport'
import type { BrowserPageTarget } from '@shared/browser/browserPresentation'
import type { BrowserPageContentCommand } from '@shared/browser/browserPageContent'
import { getBrowserWorkbenchHost, type BrowserWorkbenchService } from './browser-workbench-service'
import { browserUserPageRequest } from './browser-page-control'
import { listBrowserControlActivities } from './browser-control-activity'
import { isBrowserControlPluginReady } from './browser-control-plugin'

export interface BrowserCredentialContext {
  sessionId: string
  assertCurrent: () => void
  signal?: AbortSignal
  browserAllowed: (target?: BrowserPageTarget) => boolean
}

/** Private Host bridge; callers only publish field metadata or the final credential ID. */
export class BrowserCredentialSource {
  constructor(private readonly browser: () => BrowserWorkbenchService = getBrowserWorkbenchHost) {}

  private assertAvailable(context: BrowserCredentialContext, target?: BrowserPageTarget) {
    context.signal?.throwIfAborted(); context.assertCurrent()
    if (!context.browserAllowed(target) || !isBrowserControlPluginReady() || !this.browser().getState().enabled) throw new Error('credential_browser_unavailable')
  }

  private page(target: BrowserPageTarget, context: BrowserCredentialContext) {
    this.assertAvailable(context, target)
    const session = target.engine === 'headless' ? listBrowserControlActivities().find(item => item.sessionId === context.sessionId && item.sessionId === target.sessionId && item.connectionId === target.connectionId && item.connected) : undefined
    const tab = target.engine === 'embedded' ? this.browser().getState().tabs.find(item => item.id === target.tabId && item.sessionId === context.sessionId)
      : session?.tabs.find(item => item.id === target.tabId)
    if (!tab || !tab.url || tab.documentRevision === undefined) throw new Error('credential_browser_page_unavailable')
    if (tab.privatePage) throw new Error('browser_private_login_waiting_user')
    const control = target.engine === 'embedded' && 'control' in tab ? tab.control : session?.control
    if (control && ['human', 'paused', 'pausing'].includes(control.phase)) throw new Error('browser_control_paused')
    if (control?.observationRequired) throw new Error('browser_observation_required')
    let url: URL | null = null
    try { url = new URL(tab.url) } catch { url = null }
    if (!url || !['http:', 'https:'].includes(url.protocol)) throw new Error('credential_browser_page_unavailable')
    return { url: tab.url, documentRevision: tab.documentRevision }
  }

  private async content(target: BrowserPageTarget, page: { url: string; documentRevision: number }, command: BrowserPageContentCommand, context: BrowserCredentialContext): Promise<unknown> {
    const current = () => {
      const actual = this.page(target, context)
      if (actual.url !== page.url || actual.documentRevision !== page.documentRevision) throw new Error('credential_page_changed')
    }
    current()
    const value = target.engine === 'embedded' ? await this.browser().userPageContent(target.tabId, command, page.documentRevision, current)
      : await browserUserPageRequest(target, 'content', current, command, page.documentRevision, context.signal)
    current()
    return value
  }

  async fields(target: BrowserPageTarget, selector: string | undefined, context: BrowserCredentialContext): Promise<CredentialFieldInventory> {
    const page = this.page(target, context)
    const value = await this.content(target, page, { action: 'credentialFields', ...(selector ? { selector } : {}) }, context)
    if (!Array.isArray(value)) throw new Error('credential_field_inventory_invalid')
    const fields = value.map((item: unknown) => {
      if (!item || typeof item !== 'object' || !('fieldId' in item) || typeof item.fieldId !== 'string'
        || !('label' in item) || typeof item.label !== 'string' || !('populated' in item) || typeof item.populated !== 'boolean') throw new Error('credential_field_inventory_invalid')
      return { fieldId: item.fieldId, label: item.label, populated: item.populated }
    })
    return { target, ...page, fields }
  }

  async read(source: Extract<CredentialImportSource, { kind: 'browser_field' }>, context: BrowserCredentialContext): Promise<string> {
    let parsedUrl: URL | null = null
    try { parsedUrl = source.url ? new URL(source.url) : null } catch { parsedUrl = null }
    if (!parsedUrl) throw new Error('credential_browser_page_unavailable')
    const value = await this.content(source.target, source, { action: 'credentialRead', fieldId: source.fieldId, expectedOrigin: parsedUrl.origin }, context)
    if (typeof value !== 'string') throw new Error('credential_field_read_failed')
    return value
  }

  download(downloadId: string, context: BrowserCredentialContext): string {
    this.assertAvailable(context)
    const entry = this.browser().listDownloads(undefined, context.sessionId).downloads.find(item => item.id === downloadId)
    if (!entry) throw new Error('credential_download_not_owned')
    if (entry.state !== 'completed' || !entry.path) throw new Error('credential_download_incomplete')
    return entry.path
  }
}
