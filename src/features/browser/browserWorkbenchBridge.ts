// SPDX-License-Identifier: MPL-2.0
import type {
  BrowserWorkbenchActionRequest,
  BrowserWorkbenchActionResult,
  BrowserWorkbenchBounds,
  BrowserWorkbenchCreateTabRequest,
  BrowserWorkbenchDownloadListRequest,
  BrowserWorkbenchDownloadListResult,
  BrowserWorkbenchObserveRequest,
  BrowserWorkbenchObserveResult,
  BrowserWorkbenchOpenRequest,
  BrowserWorkbenchSearchRequest,
  BrowserWorkbenchSnapshot,
  BrowserWorkbenchSnapshotRequest,
  BrowserWorkbenchState,
  BrowserWorkbenchZoomRequest,
} from '@shared/browser/browserWorkbench'
import { useWorkbenchStore } from '@/store'
import { translateActiveUiText } from '@/i18n/I18nProvider'

const EMPTY_BROWSER_WORKBENCH_STATE: BrowserWorkbenchState = {
  enabled: true,
  tabs: [],
  activeTabId: null,
  revision: 0,
  active: false,
  loading: false,
  visible: false,
  zoomFactor: 1,
  sessionId: null,
  workspaceId: null,
  url: null,
  title: null,
  canGoBack: false,
  canGoForward: false,
  lastError: null,
  updatedAt: 0,
}

function getWorkbench() {
  return typeof window === 'undefined' ? null : window.workbench
}

export function normalizeBrowserWorkbenchInput(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d{1,5})?(?:[/:?#].*)?$/i.test(trimmed)) {
    try {
      return new URL(`http://${trimmed}`).href
    } catch {
      return null
    }
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'file:' ? parsed.href : null
    } catch {
      return null
    }
  }
  if (/^[\w.-]+\.[a-z]{2,}(?:[/:?#].*)?$/i.test(trimmed)) {
    try {
      return new URL(`https://${trimmed}`).href
    } catch {
      return null
    }
  }
  return null
}

export async function getBrowserWorkbenchState(): Promise<BrowserWorkbenchState> {
  return await getWorkbench()?.browserWorkbenchGetState?.() ?? { ...EMPTY_BROWSER_WORKBENCH_STATE }
}

export async function openBrowserWorkbench(input: BrowserWorkbenchOpenRequest): Promise<BrowserWorkbenchState> {
  const workbench = getWorkbench()
  if (!workbench?.browserWorkbenchOpen) {
    return { ...EMPTY_BROWSER_WORKBENCH_STATE, lastError: 'Browser workbench is unavailable in this environment' }
  }
  return workbench.browserWorkbenchOpen(input)
}

/** Links honor the user's browser preference; the address bar always targets its own tab. */
export async function openPreferredBrowserLink(input: BrowserWorkbenchOpenRequest): Promise<void> {
  const workbench = getWorkbench()
  if (!workbench) throw new Error(translateActiveUiText('浏览器服务不可用。'))
  const preferences = await workbench.browserWorkbenchGetPreferences()
  if (!preferences.openLinksInPanel && /^https?:/iu.test(input.url)) { await workbench.browserWorkbenchOpenExternalLink({ url: input.url }); return }
  const state = useWorkbenchStore.getState()
  state.openWorkbenchSurface('browser', state.workbenchPanel.placement === 'expanded' ? { placement: 'expanded' } : undefined)
  await openBrowserWorkbench(input)
}

export async function createBrowserWorkbenchTab(input?: BrowserWorkbenchCreateTabRequest): Promise<BrowserWorkbenchState> {
  const workbench = getWorkbench()
  if (!workbench?.browserWorkbenchCreateTab) throw new Error('Browser tabs are unavailable in this environment')
  return workbench.browserWorkbenchCreateTab(input)
}

export async function selectBrowserWorkbenchTab(tabId: string): Promise<BrowserWorkbenchState> {
  const workbench = getWorkbench()
  if (!workbench?.browserWorkbenchSelectTab) throw new Error('Browser tabs are unavailable in this environment')
  return workbench.browserWorkbenchSelectTab({ tabId })
}

export async function searchBrowserWorkbench(input: BrowserWorkbenchSearchRequest): Promise<BrowserWorkbenchState> {
  const workbench = getWorkbench()
  if (!workbench?.browserWorkbenchSearch) {
    return { ...EMPTY_BROWSER_WORKBENCH_STATE, lastError: 'Browser workbench is unavailable in this environment' }
  }
  return workbench.browserWorkbenchSearch(input)
}

export async function setBrowserWorkbenchBounds(bounds: BrowserWorkbenchBounds | null): Promise<BrowserWorkbenchState> {
  const workbench = getWorkbench()
  if (!workbench?.browserWorkbenchSetBounds) {
    return { ...EMPTY_BROWSER_WORKBENCH_STATE }
  }
  return workbench.browserWorkbenchSetBounds({ bounds })
}

export async function setBrowserWorkbenchZoomFactor(zoomFactor: number, tabId?: string): Promise<BrowserWorkbenchState> {
  const workbench = getWorkbench()
  if (!workbench?.browserWorkbenchSetZoomFactor) {
    return { ...EMPTY_BROWSER_WORKBENCH_STATE }
  }
  return workbench.browserWorkbenchSetZoomFactor({ zoomFactor, ...(tabId ? { tabId } : {}) } satisfies BrowserWorkbenchZoomRequest)
}

export async function browserWorkbenchGoBack(tabId?: string): Promise<BrowserWorkbenchState> {
  return await getWorkbench()?.browserWorkbenchGoBack?.(tabId ? { tabId } : undefined) ?? { ...EMPTY_BROWSER_WORKBENCH_STATE }
}

export async function browserWorkbenchGoForward(tabId?: string): Promise<BrowserWorkbenchState> {
  return await getWorkbench()?.browserWorkbenchGoForward?.(tabId ? { tabId } : undefined) ?? { ...EMPTY_BROWSER_WORKBENCH_STATE }
}

export async function browserWorkbenchReload(tabId?: string): Promise<BrowserWorkbenchState> {
  return await getWorkbench()?.browserWorkbenchReload?.(tabId ? { tabId } : undefined) ?? { ...EMPTY_BROWSER_WORKBENCH_STATE }
}

export async function closeBrowserWorkbench(tabId?: string): Promise<BrowserWorkbenchState> {
  return await getWorkbench()?.browserWorkbenchClose?.(tabId ? { tabId } : undefined) ?? { ...EMPTY_BROWSER_WORKBENCH_STATE }
}

export async function captureBrowserWorkbenchSnapshot(
  input?: BrowserWorkbenchSnapshotRequest,
): Promise<BrowserWorkbenchSnapshot> {
  return await getWorkbench()?.browserWorkbenchCaptureSnapshot?.(input) ?? {
    url: null,
    title: null,
    capturedAt: Date.now(),
    text: '',
    screenshotDataUrl: null,
  }
}

export async function observeBrowserWorkbenchPage(
  input?: BrowserWorkbenchObserveRequest,
): Promise<BrowserWorkbenchObserveResult> {
  return await getWorkbench()?.browserWorkbenchObserve?.(input) ?? {
    url: null,
    title: null,
    capturedAt: Date.now(),
    viewport: { width: 0, height: 0 },
    scroll: { x: 0, y: 0 },
    elements: [],
    redaction: { status: 'none', findings: [] },
  }
}

export async function performBrowserWorkbenchAction(
  input: BrowserWorkbenchActionRequest,
): Promise<BrowserWorkbenchActionResult> {
  return await getWorkbench()?.browserWorkbenchPerformAction?.(input) ?? {
    ok: false,
    action: input.action,
    executed: false,
    reasonCode: 'browser_automation_authority_unavailable',
    currentUrl: null,
    target: input.target ?? null,
    error: 'Browser workbench is unavailable in this environment',
  }
}

export async function listBrowserWorkbenchDownloads(
  input?: BrowserWorkbenchDownloadListRequest,
): Promise<BrowserWorkbenchDownloadListResult> {
  return await getWorkbench()?.browserWorkbenchListDownloads?.(input) ?? {
    downloads: [],
    updatedAt: Date.now(),
  }
}

export function onBrowserWorkbenchStateChanged(
  callback: (state: BrowserWorkbenchState) => void,
): () => void {
  return getWorkbench()?.onBrowserWorkbenchStateChanged?.(callback) ?? (() => {})
}
