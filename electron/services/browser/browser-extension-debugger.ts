// SPDX-License-Identifier: MPL-2.0
import type { WebContents } from 'electron'
import type { BrowserDebugger, BrowserDebuggerLease } from './browser-debugger'
import { object } from './browser-extension-packages'

interface Attachment {
  owner: string
  tab: WebContents
  origin: string
  lease?: BrowserDebuggerLease
  navigated: () => void
}
interface Host {
  tabs: () => Iterable<WebContents>
  debuggerFor: (tab: WebContents) => BrowserDebugger
  accessible: (id: string, tab: WebContents) => boolean
  emit: (id: string, event: string, ...args: unknown[]) => void
}

// Only page-scoped operations whose authority is bounded by this lease.
// In particular, no browser process, other targets, file IO or HBS worlds.
const commands = new Set([
  'Page.enable', 'Page.disable', 'Page.getFrameTree', 'Page.getLayoutMetrics', 'Page.getNavigationHistory',
  'Page.setLifecycleEventsEnabled', 'Page.getResourceTree',
  'DOM.enable', 'DOM.disable', 'DOM.getDocument', 'DOM.getOuterHTML', 'DOM.getAttributes',
  'DOM.getBoxModel', 'DOM.getContentQuads', 'DOM.getNodeForLocation', 'DOM.requestChildNodes',
  'DOM.describeNode', 'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.performSearch',
  'DOM.getSearchResults', 'DOM.discardSearchResults', 'DOM.scrollIntoViewIfNeeded',
  'CSS.enable', 'CSS.disable', 'CSS.getComputedStyleForNode', 'CSS.getMatchedStylesForNode', 'CSS.getInlineStylesForNode',
  'CSS.getPlatformFontsForNode', 'CSS.getStyleSheetText', 'CSS.getMediaQueries',
  'Accessibility.enable', 'Accessibility.disable', 'Accessibility.getFullAXTree', 'Accessibility.getPartialAXTree',
  'Accessibility.getRootAXNode', 'Accessibility.getChildAXNodes', 'Accessibility.queryAXTree',
  'Performance.enable', 'Performance.disable', 'Performance.getMetrics', 'Performance.setTimeDomain',
  'Emulation.setEmulatedMedia', 'Emulation.setPageScaleFactor', 'Emulation.resetPageScaleFactor',
  'Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride',
  'Emulation.setTouchEmulationEnabled', 'Emulation.setTimezoneOverride', 'Emulation.setLocaleOverride',
  'Emulation.setGeolocationOverride', 'Emulation.clearGeolocationOverride',
  'DOMSnapshot.captureSnapshot',
])

export class BrowserExtensionDebugger {
  private readonly attached = new Map<number, Attachment>()
  constructor(private readonly host: Host) {}

  isAttached(id: number) { return Boolean(this.attached.get(id)?.lease) }
  private current(entry: Attachment) {
    return this.attached.get(entry.tab.id) === entry && !entry.tab.isDestroyed()
      && this.host.accessible(entry.owner, entry.tab) && new URL(entry.tab.getURL()).origin === entry.origin
  }
  private async close(entry: Attachment, reason?: 'target_closed' | 'canceled_by_user') {
    if (this.attached.get(entry.tab.id) !== entry) return
    this.attached.delete(entry.tab.id)
    entry.tab.off('did-navigate', entry.navigated)
    if (reason && entry.lease) this.host.emit(entry.owner, 'debugger.onDetach', { tabId: entry.tab.id }, reason)
    await entry.lease?.release()
  }
  endTab(id: number, reason: 'target_closed' | 'canceled_by_user' = 'target_closed') {
    const entry = this.attached.get(id)
    if (entry) void this.close(entry, reason)
  }
  revoke(owner: string) {
    for (const entry of this.attached.values()) if (entry.owner === owner) void this.close(entry)
  }
  refresh(owner: string) {
    for (const entry of this.attached.values()) {
      if (entry.owner === owner && !this.current(entry)) void this.close(entry, 'canceled_by_user')
    }
  }
  async request(owner: string, method: string, args: unknown[]) {
    const target = object(args[0])
    if (target.sessionId !== undefined || target.extensionId !== undefined
      || (target.tabId === undefined) === (target.targetId === undefined)) throw new Error('Invalid debugger target.')
    const tab = [...this.host.tabs()].find(item => target.tabId === item.id || target.targetId === String(item.id))
    if (!tab) throw new Error('No tab with given id.')
    const existing = this.attached.get(tab.id)
    if (method === 'debugger.attach') {
      if (typeof args[1] !== 'string' || !/^1\.[0-3]$/u.test(args[1])) throw new Error('Unsupported debugger protocol version.')
      if (existing) throw new Error('Another debugger is already attached to this tab.')
      if (!this.host.accessible(owner, tab)) throw new Error('Cannot access the requested page.')
      const entry: Attachment = { owner, tab, origin: new URL(tab.getURL()).origin, navigated: () => this.refresh(owner) }
      this.attached.set(tab.id, entry)
      tab.on('did-navigate', entry.navigated)
      try {
        const lease = await this.host.debuggerFor(tab).acquire((name, params, child) => {
          if (child || !this.current(entry) || !/^(?:DOM|Page|CSS|Accessibility|Performance)\./u.test(name)) return
          this.host.emit(owner, 'debugger.onEvent', { tabId: tab.id }, name, params)
        }, () => { void this.close(entry, 'target_closed') })
        if (!this.current(entry)) {
          await lease.release()
          throw new Error('Debugger target changed.')
        }
        entry.lease = lease
      } catch (error) { await this.close(entry); throw error }
      return
    }
    if (existing?.owner !== owner || !existing.lease) throw new Error('Debugger is not attached to the tab.')
    if (method === 'debugger.detach') return this.close(existing)
    if (!this.current(existing)) {
      await this.close(existing, 'canceled_by_user')
      throw new Error('Debugger target changed.')
    }
    const command = args[1]
    if (method !== 'debugger.sendCommand' || typeof command !== 'string' || !commands.has(command)) throw new Error('Unsupported debugger command.')
    const result = await existing.lease.send(command, object(args[2] ?? {}))
    if (!this.current(existing)) throw new Error('Debugger target changed.')
    return result
  }
}
