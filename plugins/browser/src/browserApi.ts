// SPDX-License-Identifier: MPL-2.0
import type { BrowserWorkbenchBounds, BrowserWorkbenchState } from './types'
import { browserClient } from './bridge'

export function normalizeBrowserWorkbenchInput(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) {
    try { const parsed = new URL(trimmed); return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'file:' ? parsed.href : null } catch { return null }
  }
  if (/^[\w.-]+\.[a-z]{2,}(?:[/:?#].*)?$/i.test(trimmed)) {
    try { return new URL(`https://${trimmed}`).href } catch { return null }
  }
  return null
}
interface BrowserTarget { tabId?: string; sessionId?: string | null; workspaceId?: string | null; bounds?: BrowserWorkbenchBounds | null }
export const getBrowserWorkbenchState = () => browserClient.request('getState', {})
export const openBrowserWorkbench = (input: BrowserTarget & { url: string }) => browserClient.request('open', { tabId: input.tabId, url: input.url, bounds: input.bounds })
export const searchBrowserWorkbench = (input: BrowserTarget & { query: string }) => browserClient.request('search', { tabId: input.tabId, query: input.query, bounds: input.bounds })
export const createBrowserWorkbenchTab = (input: BrowserTarget = {}) => browserClient.request('createTab', { bounds: input.bounds })
export const selectBrowserWorkbenchTab = (tabId: string) => browserClient.request('selectTab', { tabId })
export const closeBrowserWorkbench = (tabId?: string) => browserClient.request('close', { tabId })
export const browserWorkbenchGoBack = (tabId?: string) => browserClient.request('back', { tabId })
export const browserWorkbenchGoForward = (tabId?: string) => browserClient.request('forward', { tabId })
export const browserWorkbenchReload = (tabId?: string) => browserClient.request('reload', { tabId })
export const captureBrowserWorkbenchSnapshot = (input: { tabId?: string; includeScreenshot?: boolean } = {}) => browserClient.request('captureSnapshot', input)
export const setBrowserWorkbenchBounds = (bounds: BrowserWorkbenchBounds | null, tabId?: string) => browserClient.request('setBounds', { bounds, tabId })
export const onBrowserWorkbenchStateChanged = (listener: (state: BrowserWorkbenchState) => void) => browserClient.subscribe(event => { if (event.type === 'state') listener(event.value) })
export const browserUserApi = {
  openExternal: async (input: { tabId: string; preferAuthReferrer?: boolean }) => { await browserClient.request('openExternal', input) },
  externalAuthHandoff: (input: { tabId: string }) => browserClient.request('externalAuthHandoff', input),
  openDevTools: async (input?: { tabId?: string; x?: number; y?: number; useContextPoint?: boolean; mode?: 'detach' | 'right' | 'bottom' }) => { await browserClient.request('openDevTools', input ?? {}) },
  getPreferences: () => browserClient.request('getPreferences', {}),
  setPreferences: (input: Parameters<typeof browserClient.request<'setPreferences'>>[1]) => browserClient.request('setPreferences', input),
  setViewport: async (input: Parameters<typeof browserClient.request<'setViewport'>>[1]) => { await browserClient.request('setViewport', input) },
  openLocalFile: (input: { tabId?: string }) => browserClient.request('openLocalFile', input),
  saveScreenshot: (input: { tabId?: string }) => browserClient.request('saveScreenshot', input),
  clearBrowsingData: async () => { await browserClient.request('clearBrowsingData', {}) },
  listDevServers: () => browserClient.request('listDevServers', {}),
  startDevServer: (input: { id: string }) => browserClient.request('startDevServer', { id: input.id }),
}
