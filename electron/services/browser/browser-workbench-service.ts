// SPDX-License-Identifier: MPL-2.0
import { cancelBrowserRecording, recordBrowserPage } from './browser-page-recorder'
import { getMainTranslator } from '../../i18n/main-locale'
import { currentBrowserCompanion } from './companion/companion-service'
import { listBrowserControlActivities, onBrowserControlActivitiesChanged, setBrowserControlActivity } from './browser-control-activity'
import type { BrowserExtensionContextMenuItem } from '@shared/browser/browserExtensions'
import { BrowserPresentationRequests } from './browser-presentation-requests'
import { BrowserPointerOverlay } from './browser-pointer-overlay'
import {
  isAuthBrokerUrl,
  isGoogleAccountPropertyHost,
  isOAuthBounceUrl,
  isSearchEngineResultUrl,
  resolveExternalAuthHandoffUrls,
  resolveRegistrableSiteDomain,
  type ExternalAuthHandoffResult,
  type ExternalAuthHandoffRunnerInput,
  type ExternalAuthOriginLocalStorage,
} from './browser-external-auth-handoff'
import { isLoopbackHostname, normalizeWebsiteHostname, readBrowserFavicon, resolveOriginBrowserFavicon } from './browser-favicon'
import type { BrowserControllerIdentity, BrowserPageInput, BrowserPageTarget, BrowserPresentationReceipt, BrowserPresentationRequest } from '@shared/browser/browserPresentation'
import { randomUUID } from 'node:crypto'
import { app, dialog, shell, screen, MessageChannelMain, nativeImage, session as electronSession, WebContentsView, BrowserWindow, type NativeImage, type BrowserWindowConstructorOptions, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { setImmediate as yieldToInput } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { BrowserUserPreferences, BrowserUserPreferencesPatch, BrowserViewportPresetRequest } from '@shared/browser/browserUserActions'
import { BrowserUserPreferencesStore } from './browser-user-preferences'
import { projectChatWebReferenceUrl } from '@shared/chat/chatReferenceSource'
import type { BrowserAnnotationMutation, BrowserReviewCapture, BrowserReviewMode, BrowserReviewState } from '@shared/browser/browserReview'
import { isRedactedWebSourceUrl, projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import { BrowserAnnotationStore, browserReviewPageKey, type StoredBrowserAnnotationAttachment } from './browser-annotation-store'
import { BrowserPageInspector } from './browser-page-inspector'
import { BrowserDebugger, type BrowserDebuggerLease } from './browser-debugger'
import { BrowserPrivatePageMonitor } from './browser-private-page-monitor'
import { frameOffsetScript } from './browser-frame-offset'
import type { BrowserPrivateFormCapture } from '@shared/browser/browserAccountWorkflow'
import { BROWSER_PAGE_CONTENT_SCRIPT, wrapWithOriginalPageTextScript, type BrowserPageContentCommand } from '@shared/browser/browserPageContent'
import { readBrowserSiteInfo } from './browser-site-info'
import type { BrowserActionAuthorizer, BrowserAutomation, BrowserAutomationSignal } from '@shared/browser/browserControlPlugin'
import {
  createBrowserAutomation,
  ensureBrowserControlPlugin,
  getBrowserControlOverlayConfig,
  onBrowserControlOverlaySettingsChanged,
} from './browser-control-plugin'
import { TabTransport } from './browser-tab-bridge'
import { BrowserDownloads } from './browser-downloads'
import { BrowserHistory } from './browser-history'
import { BrowserExtensions, installedBrowserExtensionCount } from './browser-extensions'
import type { BrowserHistoryEntry, BrowserLibraryState } from '@shared/browser/browserLibrary'
import type { BrowserImportedCookieInput } from '@shared/browser/browserUserData'
import { captureBrowserFullPage, visibleScreenshotRegion } from './browser-page-screenshot'
import { saveBrowserLink } from './browser-link-download'
import type {
  BrowserWorkbenchBounds, BrowserWorkbenchCreateTabRequest, BrowserWorkbenchExternalAuthState, BrowserWorkbenchObserveRequest,
  BrowserWorkbenchObserveResult, BrowserWorkbenchOpenDevToolsRequest, BrowserWorkbenchOpenRequest, BrowserWorkbenchSearchRequest,
  BrowserWorkbenchSnapshot, BrowserWorkbenchSnapshotRequest, BrowserWorkbenchState,
  BrowserWorkbenchTabState,
  BrowserWorkbenchActionRequest, BrowserWorkbenchActionResult,
} from '@shared/browser/browserWorkbench'
import { normalizeBrowserUrl } from '../sandbox/browser/browser-url-normalization'
import { redactBrowserSnapshot, redactSensitiveBrowserText } from '../sandbox/browser/browser-snapshot-redaction'
import { createBrowserSearchUrl } from '../tools/browser/browser-workbench-automation'
import { createBrowserWorkbenchObserveScript, normalizeBrowserWorkbenchObserveResult } from '../tools/browser/browser-workbench-observe'

export const BROWSER_PARTITION = 'persist:hbs-browser-workbench'
const CHROMIUM_PDF_VIEWER_ORIGIN = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai'
const INTERACTIVE_HTTPS_PERMISSIONS = new Set(['media', 'clipboard-read', 'notifications', 'geolocation'])
const BLOCKED_EXTERNAL_PROTOCOLS = new Set([
  'javascript:',
  'data:',
  'blob:',
  'vbscript:',
  'file:',
  'chrome:',
  'chrome-extension:',
  'devtools:',
  'view-source:',
  'ms-msdt:',
  'search-ms:',
  'ms-officecmd:',
  'ms-cxh:',
  'cmd:',
  'powershell:',
  'wscript:',
  'cscript:',
])

function isPassiveRestrictedIdpUrl(raw: string | null | undefined): boolean {
  if (!raw) return false
  try {
    const url = new URL(raw)
    if (url.hostname.toLowerCase() !== 'accounts.google.com') return false
    const pathname = url.pathname.toLowerCase()
    if (pathname === '/checkcookie' || pathname.startsWith('/checkcookie/')) return true
    const passive = url.searchParams.get('passive')?.trim().toLowerCase()
    const isPassiveParam = passive === 'true' || (Boolean(passive) && /^\d+$/u.test(passive!) && Number(passive) > 0)
    if (isPassiveParam && (pathname === '/' || pathname === '' || pathname === '/servicelogin' || pathname.startsWith('/servicelogin/'))) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function getRestrictedEmbeddedIdpProvider(raw: string | null | undefined): 'Google' | 'Apple' | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    const host = url.hostname.toLowerCase()
    const pathname = url.pathname.toLowerCase()
    if (host === 'accounts.google.com') {
      return (
        pathname === '/'
        || pathname === ''
        || /^\/(?:v\d+\/)?(?:signin|o\/oauth2|oauth|gsi|servicelogin|accountchooser|addsession|chooser|interactivelogin|interactive|lifecycle|checkcookie)(?:\/|$)/iu.test(pathname)
      ) ? 'Google' : null
    }
    if (host === 'appleid.apple.com') {
      return pathname === '/auth' || pathname.startsWith('/auth/') ? 'Apple' : null
    }
    return null
  } catch {
    return null
  }
}

function isRestrictedEmbeddedIdpUrl(raw: string | null | undefined): boolean {
  return getRestrictedEmbeddedIdpProvider(raw) !== null
}

function normalizeAuthReferrerCandidate(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null
    if (isRestrictedEmbeddedIdpUrl(url.href) || isSearchEngineResultUrl(url.href)) return null
    const projected = projectWebSourceUrl(url.href)
    if (projected && !isRedactedWebSourceUrl(projected)) return projected
    return `${url.origin}${url.pathname || '/'}`
  } catch {
    return null
  }
}

function parseSafeExternalAppProtocol(raw: unknown): { protocol: string; url: string } | null {
  if (typeof raw !== 'string' || !raw || /[\u0000-\u001f\u007f]/u.test(raw)) return null
  const match = /^([a-z][a-z0-9+.-]{1,31}:)/iu.exec(raw)
  if (!match) return null
  const protocol = match[1].toLowerCase()
  if (
    protocol === 'http:'
    || protocol === 'https:'
    || protocol === 'about:'
    || protocol === 'file:'
    || protocol.startsWith('hbs-')
    || BLOCKED_EXTERNAL_PROTOCOLS.has(protocol)
  ) {
    return null
  }
  try {
    const parsed = new URL(raw)
    if (parsed.protocol.toLowerCase() !== protocol) return null
    return { protocol, url: raw }
  } catch {
    return null
  }
}

function describeInteractivePermission(permission: string, english: boolean): string {
  switch (permission) {
    case 'media': return english ? 'camera and microphone' : '摄像头与麦克风'
    case 'clipboard-read': return english ? 'clipboard reading' : '读取剪贴板'
    case 'notifications': return english ? 'notifications' : '桌面通知'
    case 'geolocation': return english ? 'location' : '地理位置'
    default: return permission
  }
}

export function sanitizeBrowserUserAgent(userAgent: string): string {
  return userAgent.split(/\s+/u)
    .filter(token => !/^(?:Electron|hongbaoshu(?:-workbench)?|鸿宝书)\/\S+$/iu.test(token))
    .join(' ')
    .trim()
}

function resolveHttpPolicyOrigin(url: URL): string | null {
  if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin
  if (url.protocol === 'ws:') return `http://${url.host}`
  if (url.protocol === 'wss:') return `https://${url.host}`
  return null
}

function isPdfViewerRequest(url: URL, details: Electron.OnBeforeRequestListenerDetails): boolean {
  if (details.resourceType === 'mainFrame') return false
  // The PDF viewer imports Chromium's built-in modules and styles. These
  // resources must not become available to ordinary pages or other extensions.
  if (url.protocol === 'chrome:' && url.host === 'resources') return details.initiatorOrigin === CHROMIUM_PDF_VIEWER_ORIGIN
  if (!url.href.startsWith(`${CHROMIUM_PDF_VIEWER_ORIGIN}/`)) return false
  // Chromium loads an embedder stylesheet from the PDF document and starts the
  // viewer frame itself. The viewer origin owns its remaining requests.
  return details.initiatorOrigin === CHROMIUM_PDF_VIEWER_ORIGIN
    || (details.resourceType === 'stylesheet' && url.pathname === '/pdf_embedder.css')
    || (details.resourceType === 'subFrame' && details.initiatorOrigin === undefined && url.pathname === '/index.html')
}

const MAX_OBSERVED_ELEMENTS = 2_000
const MIN_ZOOM_FACTOR = 0.5
const MAX_ZOOM_FACTOR = 2
const ZOOM_STEP = 1.1
const MAX_AUTOMATION_SCREENSHOT_EDGE_PX = 1600
const AUTOMATION_SCREENSHOT_JPEG_QUALITY = 80
/** Initial desktop layout width, enlarged when the document actually overflows it. */
const AUTO_FIT_LAYOUT_WIDTH = 980
/** 跟母版 Surface 的 AUTO_FLOOR 一致：缩到四分之一（≈245px 宽的面板）才停，再往下宁可横向滚。
 *  窄面板里看整页的版式比看清每个字更有用——用户要读细节会自己放大或放大为全页。 */
const MIN_AUTO_FIT_SCALE = 0.25

function requestHiddenFrame(contents: WebContents) {
  return contents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: true })
}

function encodeAutomationScreenshotDataUrl(image: NativeImage, bounds: BrowserWorkbenchBounds): string {
  if (typeof image.toJPEG !== 'function') return image.toDataURL()
  const size = image.getSize()
  const targetWidth = bounds.width > 0 ? Math.min(size.width, bounds.width) : size.width
  const targetHeight = bounds.height > 0 ? Math.min(size.height, bounds.height) : size.height
  const edgeScale = Math.min(1, MAX_AUTOMATION_SCREENSHOT_EDGE_PX / Math.max(1, targetWidth, targetHeight))
  const finalWidth = Math.max(1, Math.round(targetWidth * edgeScale))
  const finalHeight = Math.max(1, Math.round(targetHeight * edgeScale))
  const normalized = typeof image.resize === 'function' && (finalWidth < size.width || finalHeight < size.height)
    ? image.resize({ width: finalWidth, height: finalHeight, quality: 'good' })
    : image
  return `data:image/jpeg;base64,${normalized.toJPEG(AUTOMATION_SCREENSHOT_JPEG_QUALITY).toString('base64')}`
}

let hostBrowser: BrowserWorkbenchService | null = null
let stopActivitySubscription: (() => void) | undefined
export function installBrowserWorkbenchHost(browser: BrowserWorkbenchService): void { hostBrowser = browser; stopActivitySubscription?.(); stopActivitySubscription = onBrowserControlActivitiesChanged(() => browser.publishControlActivity()) }
export function getBrowserWorkbenchHost(): BrowserWorkbenchService {
  if (!hostBrowser) throw new Error('browser_workbench_host_unavailable')
  return hostBrowser
}
export async function stopBrowserSessionAutomation(sessionId: string): Promise<void> { await hostBrowser?.stopSessionAutomation(sessionId) }
export function finishBrowserTurn(sessionId: string, turnId: string): void { hostBrowser?.finishTurn(sessionId, turnId) }
export function notifyBrowserUserWait(sessionId: string, waiting: boolean): void {
  if (!hostBrowser) return
  if (waiting) hostBrowser.beginSessionUserWait(sessionId)
  else hostBrowser.endSessionUserWait(sessionId)
}

interface BrowserTab {
  state: BrowserWorkbenchTabState
  view: WebContentsView | null
  navigationEpoch: number
  iconRequest?: number
  openRequestEpoch: number
  inspector: BrowserPageInspector | null
  debugger: BrowserDebugger | null
  automation: BrowserAutomation | null
  automationClosing: Promise<void>
  idleInputWindow?: BrowserWindow
  automationSurface?: { present: (visible: boolean) => void; ready: (requestFrame: boolean) => Promise<void>; release: () => void }
  pointerOverlay?: BrowserPointerOverlay
  pointerSequence?: number
  syntheticKeyDepth?: number
  addressUrl?: string | null
  controlledPrivateLogin?: boolean
  formFrame?: Electron.WebFrameMain
  observedFrames?: Set<Electron.WebFrameMain>
  privateAutofill?: boolean
  translationApplied?: boolean
  privateMonitor?: BrowserPrivatePageMonitor
  draftLogin?: { origin: string; username: string }
  contextPoint?: { x: number; y: number; revision: number }
  contextMenuActions?: Map<string, () => void>
  contextImage?: NativeImage
  contextElement?: Awaited<ReturnType<BrowserPageInspector['capturePoint']>>
  reviewMode: BrowserReviewMode
  capture: BrowserReviewCapture | null
  capturePageKey: string | null
  selectedAnnotationId: string | null
  reviewError: string | null
  localDirectory?: string
  historyId?: string
  emulation?: Omit<BrowserViewportPresetRequest, 'tabId'>
  /** 上一次真正写进页面的缩放（用户缩放 × 自适应缩放）。只用来去重，不进 state。 */
  appliedZoom?: number
  appliedEmulation?: boolean
  appliedEmulationKey?: string
  mobileEmulationLease?: BrowserDebuggerLease | null
  mobileEmulationEpoch?: number
  mobileEmulationQueue?: Promise<void>
  pageLayout?: { width: number; scrollbar: number; measurement?: string; request?: number; timer?: ReturnType<typeof setTimeout> }
  lastNonBounceUrl?: string | null
  authOriginUrl?: string | null
  authBrokerHosts?: Set<string>
  popupBounceEligible?: boolean
  pendingExternalAuthLocalStorage?: readonly ExternalAuthOriginLocalStorage[]
  detach: () => void
}

interface BrowserWorkbenchAvailability {
  isEnabled?: () => boolean
  subscribeEnabled?: (listener: () => void) => () => void
  preferences?: Pick<BrowserUserPreferencesStore, 'get' | 'set' | 'grantLocalFile' | 'hasLocalFile' | 'websitePolicy' | 'retainSession' | 'downloads'>
  resolveLocale?: () => string
  downloadsDirectory?: string
  extensionPreload?: string
  allowInteractivePermissionPrompts?: boolean
  externalAuthHandoff?: (
    input: ExternalAuthHandoffRunnerInput,
    signal?: AbortSignal,
  ) => Promise<ExternalAuthHandoffResult>
}

function normalizeHttpUrl(raw: string): string {
  if (isRedactedWebSourceUrl(raw)) throw new Error('browser_source_url_redacted')
  return normalizeBrowserUrl(raw, { allowedProtocols: ['http:', 'https:'] }).href
}
function allowedNavigation(raw: string): boolean {
  try { const url = new URL(raw); return !url.username && !url.password && normalizeHttpUrl(raw).length > 0 }
  catch { return false }
}
function identifier(value: string | null | undefined): string | null { return value?.trim().slice(0, 160) || null }
function title(value: string | null | undefined): string | null { return redactSensitiveBrowserText(projectWebSourceUrl(value) ?? value, { maxLength: 300 }).text || null }
function finite(value: unknown, fallback = 0): number { return typeof value === 'number' && Number.isFinite(value) ? value : fallback }
function zoom(value: unknown): number { return Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, Math.round(finite(value, 1) * 100) / 100)) }

/** Owns tab identity, native WebContents lifetimes and the legacy active-page projection. */
export class BrowserWorkbenchService {
  private readonly presentations = new BrowserPresentationRequests(() => this.publish(), target => this.hasPage(target))
  private readonly tabs = new Map<string, BrowserTab>()
  private readonly stateListeners = new Set<(state: BrowserWorkbenchState) => void>()
  private readonly reviewListeners = new Set<(state: BrowserReviewState) => void>()
  private readonly contextMenuListeners = new Set<(event: { tabId: string; x: number; y: number; selection: boolean; extensionItems?: BrowserExtensionContextMenuItem[] }) => void>()
  private readonly privateFormListeners = new Set<(event: { target: BrowserPageTarget; capture: BrowserPrivateFormCapture }) => void>()
  private readonly privateFormTransitionListeners = new Set<(target: BrowserPageTarget) => void>()
  private readonly formUiListeners = new Set<(event: import('@hongbaoshu/frontend-api/plugin').HbsBrowserEvent & { type: 'forms' | 'autofill-anchor' }) => void>()
  private activeTabId: string | null = null
  private ownerWindow: BrowserWindow | null = null
  private detachWindow: (() => void) | null = null
  private detachEnabled: (() => void) | null = null
  private detachOverlaySettings: (() => void) | null = null
  private readonly userWaitCountBySession = new Map<string, number>()
  private configuredPartition?: Electron.Session
  private partitionReady: Promise<void> = Promise.resolve()
  private readonly localDirectories = new Map<number, string>()
  private autoFitWidth?: boolean
  private preferencesStore: BrowserWorkbenchAvailability['preferences']
  private viewportBounds: BrowserWorkbenchBounds = { x: 0, y: 0, width: 0, height: 0 }
  private lastKnownViewportBounds: BrowserWorkbenchBounds | null = null
  private viewportVisible = false
  private embeddedWebContentsFocused = false
  private overlayClaimedEmbeddedFocus = false
  private restoreEmbeddedFocusOnWindowFocus = false
  private ownerWindowFocused = true
  private pendingFocusTabId: string | null = null
  private readonly sessionPermissionGrants = new Map<string, boolean>()
  private readonly pendingPermissionPrompts = new Map<string, Promise<boolean>>()
  private permissionPromptQueue: Promise<void> = Promise.resolve()
  private externalProtocolPromptOpen = false
  private activeExternalAuthTabId: string | null = null
  private readonly externalAuthClearTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private revision = 0
  private updatedAt = 0
  private reviewRevision = 0
  private annotationStore: BrowserAnnotationStore | null = null
  private readonly downloads = new Set<AbortController>()
  private nativeDownloads: BrowserDownloads | null = null
  private historyStore: BrowserHistory | null = null
  private readonly backfilledFaviconHosts = new Set<string>()
  private readonly libraryListeners = new Set<() => void>()
  private browserExtensions: BrowserExtensions | null = null
  private readonly extensionPaints = new WeakMap<WebContents, Promise<void>>()
  private readonly wakeLeases = new WeakMap<WebContents, { count: number; throttled: boolean }>()
  private readonly extensionListeners = new Set<() => void>()

  constructor(private readonly windowGetter: () => BrowserWindow | null, private readonly availability: BrowserWorkbenchAvailability = {}) {}

  private preferences() { return this.preferencesStore ??= this.availability.preferences ?? new BrowserUserPreferencesStore(undefined, this.availability.resolveLocale) }
  getUserPreferences(): BrowserUserPreferences { return this.preferences().get() }
  retainsUserSession(): boolean { return this.preferences().retainSession() }
  subscribeContextMenu(listener: (event: { tabId: string; x: number; y: number; selection: boolean; extensionItems?: BrowserExtensionContextMenuItem[] }) => void) { this.contextMenuListeners.add(listener); return () => { this.contextMenuListeners.delete(listener) } }
  activateContextMenuItem(tabId: string, itemId: string) {
    this.assertEnabled()
    const tab = this.resolveTab(tabId)!, action = tab.contextMenuActions?.get(itemId)
    if (!action || !this.isOwned(tab) || tab.contextPoint?.revision !== tab.navigationEpoch) throw new Error('browser_context_menu_expired')
    tab.contextMenuActions?.clear()
    action()
  }
  subscribePrivateForms(listener: (event: { target: BrowserPageTarget; capture: BrowserPrivateFormCapture }) => void) { this.privateFormListeners.add(listener); return () => { this.privateFormListeners.delete(listener) } }
  subscribePrivateFormTransitions(listener: (target: BrowserPageTarget) => void) { this.privateFormTransitionListeners.add(listener); return () => { this.privateFormTransitionListeners.delete(listener) } }
  subscribeFormUi(listener: (event: import('@hongbaoshu/frontend-api/plugin').HbsBrowserEvent & { type: 'forms' | 'autofill-anchor' }) => void) { this.formUiListeners.add(listener); return () => { this.formUiListeners.delete(listener) } }
  private childFormFrame(tab: BrowserTab) {
    const frame = tab.formFrame
    return frame && !frame.isDestroyed() && !frame.detached && frame.top === tab.view?.webContents.mainFrame ? frame : undefined
  }
  childFormOrigin(tabId: string) { return this.childFormFrame(this.resolveTab(tabId)!)?.origin }

  private readChildForm(frame: Electron.WebFrameMain, command: BrowserPageContentCommand): Promise<unknown> {
    return this.requestFrameValue(frame, 'hbs:browser-frame-form', { origin: frame.origin, command })
  }

  private requestFrameValue(frame: Electron.WebFrameMain, channel: string, input: object): Promise<unknown> {
    const { port1, port2 } = new MessageChannelMain()
    return new Promise((resolve, reject) => {
      port1.once('close', () => reject(new Error('browser_document_changed')))
      port1.once('message', ({ data }: { data: unknown }) => {
        if (data && typeof data === 'object' && 'value' in data && data.value !== undefined) resolve(data.value)
        else reject(new Error('browser_document_changed'))
        port1.close()
      })
      port1.start()
      try { frame.postMessage(channel, input, [port2]) }
      catch { port1.close(); port2.close(); reject(new Error('browser_document_changed')) }
    })
  }
  private async frameOffset(contents: WebContents, child: Electron.WebFrameMain) {
    let x = 0, y = 0
    try {
      for (let frame = child; frame !== contents.mainFrame;) {
        const parent = frame.parent
        if (!parent || frame.detached || frame.isDestroyed()) return { x: 0, y: 0 }
        const { url, origin } = frame
        const offset: unknown = parent === contents.mainFrame
          ? await contents.executeJavaScriptInIsolatedWorld(741, [{ code: frameOffsetScript(url, origin) }])
          : await this.requestFrameValue(parent, 'hbs:browser-frame-offset', { url, origin })
        if (!offset || typeof offset !== 'object' || !('x' in offset) || typeof offset.x !== 'number' || !Number.isFinite(offset.x)
          || !('y' in offset) || typeof offset.y !== 'number' || !Number.isFinite(offset.y)) return { x: 0, y: 0 }
        x += offset.x
        y += offset.y
        frame = parent
      }
      return { x, y }
    } catch { return { x: 0, y: 0 } }
  }
  private executeMainIsolatedWorld(tab: BrowserTab, contents: WebContents, code: string, userGesture = false): Promise<unknown> {
    if (!this.browserExtensions || typeof contents.mainFrame?.postMessage !== 'function') {
      return contents.executeJavaScriptInIsolatedWorld(741, [{ code }], userGesture)
    }
    const { port1, port2 } = new MessageChannelMain()
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        contents.off('did-start-navigation', onNav)
        contents.off('destroyed', onDestroyed)
        port1.close()
      }
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const onDestroyed = () => fail(new Error('browser_original_page_closed'))
      const onNav = (_event: unknown, _url: string, inPlace: boolean, isMainFrame: boolean) => {
        if (isMainFrame !== false && !inPlace) fail(new Error('browser_document_changed'))
      }
      contents.on('did-start-navigation', onNav)
      contents.once('destroyed', onDestroyed)
      port1.once('close', () => fail(new Error('browser_document_changed')))
      port1.once('message', ({ data }: { data: unknown }) => {
        if (settled) return
        settled = true
        cleanup()
        if (data && typeof data === 'object' && 'ok' in data && (data as { ok?: boolean }).ok === true) {
          resolve((data as { value?: unknown }).value)
          return
        }
        const message = data && typeof data === 'object' && 'error' in data && typeof (data as { error?: unknown }).error === 'string'
          ? (data as { error: string }).error
          : 'browser_document_changed'
        reject(new Error(message))
      })
      port1.start()
      try {
        if (!this.isOwned(tab) || contents.isDestroyed()) throw new Error('browser_original_page_closed')
        contents.mainFrame.postMessage('hbs:browser-main-isolated', { code, userGesture }, [port2])
      } catch (error) {
        port2.close()
        fail(error instanceof Error ? error : new Error('browser_document_changed'))
      }
    })
  }

  async userPageContent(tabId: string, command: BrowserPageContentCommand, expectedRevision?: number, assertAuthorized: () => void = () => {}): Promise<unknown> {
    this.assertEnabled()
    const tab = this.resolveTab(tabId)!, contents = tab.view?.webContents, revision = tab.navigationEpoch
    if (tab.privateAutofill && ['text', 'apply', 'applyDelta', 'watchTranslation', 'restore', 'credentialFields', 'credentialRead'].includes(command.action)) throw new Error('browser_private_login_waiting_user')
    if (!contents || contents.isDestroyed()) throw new Error('browser_original_page_closed')
    const current = () => { assertAuthorized(); if (!this.isOwned(tab) || contents.isDestroyed() || tab.navigationEpoch !== revision || expectedRevision !== undefined && expectedRevision !== revision) throw new Error('browser_document_changed') }
    current()
    let result: unknown
    const child = this.childFormFrame(tab)
    const childCommand = child && ['forms', 'fill', 'readForm'].includes(command.action)
    try { result = childCommand ? await this.readChildForm(child, command) : await this.executeMainIsolatedWorld(tab, contents, `${BROWSER_PAGE_CONTENT_SCRIPT}(${JSON.stringify(command)})`, command.action === 'fill') }
    catch (error) { if (command.action === 'credentialFields' || command.action === 'credentialRead') throw new Error((error instanceof Error ? error.message : '').match(/credential_[a-z_]+/u)?.[0] ?? 'credential_field_read_failed'); if (command.action === 'fill' || command.action === 'readForm') throw new Error((error instanceof Error ? error.message : '').match(/browser_[a-z_]+/u)?.[0] ?? 'browser_autofill_failed'); throw error }
    if (childCommand && child !== this.childFormFrame(tab)) throw new Error('browser_document_changed')
    if (command.action === 'privacy' && tab.observedFrames?.size && result && typeof result === 'object') {
      const merged = { ...result } as Record<string, unknown>
      for (const frame of tab.observedFrames) {
        if (frame.isDestroyed() || frame.detached) { tab.observedFrames.delete(frame); continue }
        const value = await this.readChildForm(frame, command)
        if (!value || typeof value !== 'object') throw new Error('browser_document_changed')
        for (const key of ['populated', 'hasSensitiveForm', 'hasPasswordOrCardForm']) if (Reflect.get(value, key) === true) merged[key] = true
      }
      result = merged
    }
    if (command.action === 'submitLogin') { assertAuthorized(); if (!this.isOwned(tab) || contents.isDestroyed()) throw new Error('browser_original_page_closed') } else current()
    if (command.action === 'apply' || command.action === 'applyDelta') tab.translationApplied = true
    else if (command.action === 'restore') tab.translationApplied = false
    return result
  }
  async protectAutofillPage(tabId: string) {
    const tab = this.resolveTab(tabId)!
    tab.privateAutofill = true
    if (tab.view) this.browserExtensions?.runtime?.privateTab(tab.view.webContents)
    this.update(tab, { privatePage: true })
    if (tab.state.control && !['human', 'ended'].includes(tab.state.control.phase)) await this.controlPage(tabId, 'takeover')
    if (!this.isOwned(tab)) throw new Error('browser_original_page_closed')
  }
  async finishPrivatePage(tabId: string, assertAuthorized: () => void = () => {}) {
    const tab = this.resolveTab(tabId)!
    if (tab.privateAutofill) {
      const state = await this.userPageContent(tabId, { action: 'privacy' }, undefined, assertAuthorized) as { populated: boolean }
      if (state.populated || isRedactedWebSourceUrl(projectWebSourceUrl(tab.view?.webContents.getURL() ?? '') ?? '')) throw new Error('页面仍有已填的登录或付款资料，请先完成网站操作或离开该页面。')
    }
    assertAuthorized()
    tab.controlledPrivateLogin = false
    tab.privateAutofill = false
    this.update(tab, { privatePage: false })
  }
  async createPrivateLoginTab(source: BrowserPageTarget): Promise<BrowserPageTarget> {
    if (source.engine !== 'embedded') throw new Error('browser_login_engine_invalid')
    const parent = this.resolveTab(source.tabId)!, url = this.addressBarUrl(parent.state.id)
    if (!url) throw new Error('browser_original_page_closed')
    const tab = this.newTab({ sessionId: parent.state.sessionId, workspaceId: parent.state.workspaceId }, false)
    tab.controlledPrivateLogin = true
    tab.privateAutofill = true; this.update(tab, { privatePage: true })
    await this.open({ tabId: tab.state.id, url })
    if (tab.state.lastError) throw new Error('browser_private_login_navigation_failed')
    return { engine: 'embedded', tabId: tab.state.id }
  }
  async sendUserPageInput(tabId: string, documentRevision: number, input: BrowserPageInput): Promise<void> {
    this.assertEnabled()
    const tab = this.resolveTab(tabId)
    const view = tab?.view
    const contents = view?.webContents
    if (!tab || !this.isOwned(tab) || !view || !contents || contents.isDestroyed()) {
      throw new Error('browser_original_page_closed')
    }
    if (tab.navigationEpoch !== documentRevision) {
      throw new Error('browser_document_changed')
    }
    if (this.isTabInputShieldActive(tab)) {
      throw new Error('browser_page_not_in_user_control')
    }
    if (input.type !== 'text' && input.type !== 'key') {
      throw new Error('browser_input_invalid')
    }
    const visible = typeof view.getVisible === 'function' ? view.getVisible() : this.viewportVisible
    if (!visible) {
      this.pendingFocusTabId = tab.state.id
    }
    if (typeof contents.focus === 'function') {
      contents.focus()
      if (visible) this.embeddedWebContentsFocused = true
    }
    if (input.type === 'text') {
      if (!input.text) return
      if (typeof contents.insertText === 'function') {
        await contents.insertText(input.text)
        return
      }
      if (typeof contents.sendInputEvent === 'function') {
        for (const char of input.text) {
          contents.sendInputEvent({ type: 'char', keyCode: char })
        }
        return
      }
      throw new Error('browser_input_invalid')
    }
    if (!input.key) throw new Error('browser_input_invalid')
    if (typeof contents.sendInputEvent !== 'function') throw new Error('browser_input_invalid')
    tab.syntheticKeyDepth = (tab.syntheticKeyDepth ?? 0) + 1
    try {
      contents.sendInputEvent({ type: 'keyDown', keyCode: input.key })
      contents.sendInputEvent({ type: 'keyUp', keyCode: input.key })
    } finally {
      tab.syntheticKeyDepth = Math.max(0, (tab.syntheticKeyDepth ?? 1) - 1)
    }
  }

  focusOwnerWindow(): void {
    const win = this.ownerWindow ?? this.windowGetter()
    if (!win || win.isDestroyed()) return
    try {
      if (win.isMinimized()) win.restore()
      win.focus()
    } catch {
      // Ignore teardown races if window closed while bringing to front.
    }
  }

  private focusOwnerWebContents(win: BrowserWindow | null = this.ownerWindow): void {
    if (!win || win.isDestroyed()) return
    try {
      const contents = win.webContents
      if (contents && !contents.isDestroyed() && typeof contents.focus === 'function') {
        contents.focus()
      }
    } catch {
      // Ignore teardown races when BrowserWindow or its WebContents finishes closing.
    }
  }

  private restoreActiveEmbeddedFocus(): void {
    const win = this.ownerWindow
    if (!win || win.isDestroyed() || !this.isEnabled() || !this.viewportVisible) return
    try {
      if (win.webContents?.isDestroyed?.()) return
      if (typeof win.isFocused === 'function' && !win.isFocused()) return
    } catch {
      return
    }
    const activeTab = this.resolveTab()
    const view = activeTab?.view
    const contents = view?.webContents
    if (!activeTab || !view || !contents || contents.isDestroyed()) return
    if (typeof view.getVisible === 'function' && !view.getVisible()) return
    if (typeof contents.focus === 'function') {
      contents.focus()
      this.embeddedWebContentsFocused = true
      this.overlayClaimedEmbeddedFocus = false
    }
  }

  async siteInfo(tabId: string) {
    this.assertEnabled()
    const tab = this.resolveTab(tabId)!, revision = tab.navigationEpoch
    const current = () => { if (!this.isOwned(tab) || tab.navigationEpoch !== revision) throw new Error('browser_document_changed') }
    return readBrowserSiteInfo(tab.state.url ?? 'about:blank', tab.state.title ?? '', this.debuggerFor(tab), current)
  }
  setUserPreferences(input: BrowserUserPreferencesPatch): BrowserUserPreferences {
    const oldFit = input.autoFitWidth === undefined ? undefined : this.fitsWidth()
    const value = this.preferences().set(input)
    if (oldFit !== undefined && oldFit !== (value.autoFitWidth === true)) {
      this.autoFitWidth = value.autoFitWidth === true
      for (const tab of this.tabs.values()) {
        this.clearPageLayoutTimer(tab)
        tab.pageLayout = undefined
      }
      const active = this.resolveTab()
      if (active) {
        this.applyPageZoom(active, true)
        this.refreshPageLayout(active, true)
      }
    }
    this.publishLibrary()
    return value
  }
  private websiteAllowed(origin: string): boolean {
    const { origins, restricted } = this.preferences().websitePolicy()
    return !restricted || origins.includes(origin)
  }
  validateUserLink(raw: string): string {
    this.assertEnabled()
    if (!allowedNavigation(raw)) throw new Error('browser_link_not_allowed')
    const url = normalizeHttpUrl(raw)
    if (!allowedNavigation(url) || !this.websiteAllowed(new URL(url).origin)) throw new Error('browser_link_not_allowed')
    return url
  }
  async saveUserLink(raw: string, destination: string): Promise<{ path: string }> {
    const url = this.validateUserLink(raw)
    const owner = this.ensureOwner(); this.configurePartition()
    await this.partitionReady
    if (this.ownerWindow !== owner || owner.isDestroyed()) throw new Error('browser_owner_closed')
    this.validateUserLink(url)
    const controller = new AbortController()
    this.downloads.add(controller)
    const browserSession = electronSession.fromPartition(BROWSER_PARTITION, { cache: true })
    try {
      return await saveBrowserLink({ url, destination, signal: controller.signal, fetch: (target, init) => browserSession.fetch(target, init) })
    } finally { this.downloads.delete(controller) }
  }
  private navigationAllowed(tab: BrowserTab, raw: string): boolean {
    try {
      if (raw === 'about:blank') return true
      if (this.browserExtensions?.permitsUrl(raw)) return true
      const url = new URL(raw)
      if (url.protocol === 'file:') return Boolean(tab.localDirectory && this.localPathAllowed(raw, tab.localDirectory))
      return allowedNavigation(raw) && this.websiteAllowed(url.origin)
    } catch { return false }
  }
  private localPathAllowed(raw: string, directory: string): boolean {
    try {
      const canonical = fs.realpathSync.native(fileURLToPath(raw))
      const relative = path.relative(directory, canonical)
      return !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)
    } catch { return false }
  }
  addressBarUrl(tabId: string): string | null {
    const tab = this.resolveTab(tabId)!
    return tab.addressUrl ?? tab.state.url
  }
  private publicUrl(raw: string | null): string | null {
    if (raw === null) return null
    if (raw === 'about:blank') return raw
    if (this.browserExtensions?.permitsUrl(raw)) return raw
    try { if (new URL(raw).protocol === 'file:') return pathToFileURL(fileURLToPath(raw)).href } catch { return null }
    return projectWebSourceUrl(raw) ?? null
  }

  async clearBrowsingData(): Promise<void> {
    this.sessionPermissionGrants.clear()
    const origins = this.browserExtensions?.protectedOrigins() ?? []
    await this.clearWebsitePartition(origins)
  }
  private async clearWebsitePartition(origins: string[]): Promise<void> {
    const partition = electronSession.fromPartition(BROWSER_PARTITION, { cache: true })
    if (origins.length) await partition.clearData({ excludeOrigins: origins, originMatchingMode: 'origin-in-all-contexts' })
    else await partition.clearStorageData()
    await partition.clearCache()
    await partition.clearAuthCache()
  }

  async finishUserSession(): Promise<void> { if (!this.preferences().retainSession()) await this.clearBrowsingData() }

  setViewportPreset(input: BrowserViewportPresetRequest): void {
    this.assertEnabled()
    const tab = this.resolveTab(input.tabId)!
    tab.emulation = input.width === undefined && input.height === undefined ? undefined : { width: input.width, height: input.height, mobile: input.mobile }
    this.applyEmulation(tab)
    // 预设和自适应是两套缩放：挑了预设要把自适应那一道撤掉，撤回自适应要把它加回来，都得立刻生效，
    // 不能等到下一次面板尺寸变化才顺手补上——否则会短暂叠成两道缩放。
    this.applyPageZoom(tab)
    this.refreshPageLayout(tab, true)
  }
  private applyEmulation(tab: BrowserTab): void {
    const contents = tab.view?.webContents
    // Electron 40 can terminate the host when device emulation is changed before
    // the initial navigation has created the renderer's widget.
    if (!contents || contents.isDestroyed() || !contents.getURL()) return
    // A newly created hidden WebContentsView can retain a zero-sized renderer
    // viewport even though its native bounds are nonzero. Give background pages
    // a layout viewport, and restore the normal native viewport when shown.
    // Avoid churning DeviceEmulation while the active tab is merely hidden behind
    // an overlay popover and has no custom preset or auto-fit width enabled.
    const isActiveTab = tab.state.id === this.activeTabId
    const temporarilyHiddenForOverlay = !this.viewportVisible
      && isActiveTab
      && this.isEnabled()
      && this.lastKnownViewportBounds !== null
      && this.lastKnownViewportBounds.width > 0
      && this.lastKnownViewportBounds.height > 0
    if (temporarilyHiddenForOverlay && !tab.emulation && !this.fitsWidth()) {
      return
    }
    const background = !this.viewportVisible || !isActiveTab || !this.isEnabled()
    if (!tab.emulation && !background) {
      const hadCdpMobile = Boolean(tab.mobileEmulationLease || tab.mobileEmulationQueue)
      if (tab.appliedEmulation && !tab.appliedEmulationKey?.startsWith('1:')) contents.disableDeviceEmulation()
      tab.appliedEmulation = false
      tab.appliedEmulationKey = undefined
      if (hadCdpMobile) {
        this.clearMobileEmulation(tab, () => {
          this.applyPageZoom(tab, true)
          this.refreshPageLayout(tab, true)
        })
      }
      return
    }
    const size = this.ownerWindow?.getContentSize() ?? [AUTO_FIT_LAYOUT_WIDTH, AUTO_FIT_LAYOUT_WIDTH]
    const width = tab.emulation?.width ?? (background ? Math.max(1, size[0]) : Math.max(1, this.viewportBounds.width || size[0]))
    const height = tab.emulation?.height ?? (background ? Math.max(1, size[1]) : Math.max(1, this.viewportBounds.height || size[1]))
    const scale = this.emulationScale(tab)
    const mobile = Boolean(tab.emulation?.mobile)
    const key = `${mobile ? 1 : 0}:${width}:${height}:${scale}`
    if (tab.appliedEmulation && tab.appliedEmulationKey === key) return
    if (mobile) {
      // Electron 45's webContents.enableDeviceEmulation({ screenPosition: 'mobile' })
      // leaves Blink in its 980px legacy fallback instead of honoring viewport meta;
      // CDP Emulation.setDeviceMetricsOverride enables the real mobile viewport.
      if (tab.appliedEmulation && !tab.appliedEmulationKey?.startsWith('1:')) {
        contents.disableDeviceEmulation()
      }
      tab.appliedEmulation = true
      tab.appliedEmulationKey = key
      this.applyMobileEmulation(tab, { width, height, scale })
      return
    }
    const applyDesktop = () => {
      const current = tab.view?.webContents
      if (!current || current.isDestroyed() || !current.getURL() || tab.appliedEmulationKey !== key) return
      current.enableDeviceEmulation({ screenPosition: 'desktop', screenSize: { width, height }, viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 0, viewSize: { width, height }, scale })
    }
    tab.appliedEmulation = true
    tab.appliedEmulationKey = key
    this.clearMobileEmulation(tab, applyDesktop)
  }
  private queueMobileEmulation(tab: BrowserTab, task: (epoch: number) => Promise<void>): void {
    const epoch = (tab.mobileEmulationEpoch ?? 0) + 1
    tab.mobileEmulationEpoch = epoch
    const previous = tab.mobileEmulationQueue ?? Promise.resolve()
    const next = previous.catch(() => {}).then(() => task(epoch)).finally(() => {
      if (tab.mobileEmulationQueue === next) tab.mobileEmulationQueue = undefined
    })
    tab.mobileEmulationQueue = next
  }
  private clearMobileEmulation(tab: BrowserTab, afterClear?: () => void): void {
    if (!tab.mobileEmulationLease && !tab.mobileEmulationQueue) {
      afterClear?.()
      return
    }
    this.queueMobileEmulation(tab, async epoch => {
      const lease = tab.mobileEmulationLease
      tab.mobileEmulationLease = null
      if (lease) {
        await lease.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
        await lease.release().catch(() => {})
      }
      if (tab.mobileEmulationEpoch === epoch && tab.view && !tab.view.webContents.isDestroyed()) {
        afterClear?.()
      }
    })
  }
  private applyMobileEmulation(tab: BrowserTab, params: { width: number; height: number; scale: number }): void {
    this.queueMobileEmulation(tab, async epoch => {
      if (tab.mobileEmulationEpoch !== epoch || !tab.view || tab.view.webContents.isDestroyed()) return
      try {
        let lease = tab.mobileEmulationLease ?? null
        if (!lease) {
          const acquired = await this.debuggerFor(tab).acquire(undefined, () => {
            if (tab.mobileEmulationLease === acquired) {
              tab.mobileEmulationLease = null
              if (tab.appliedEmulationKey?.startsWith('1:')) {
                tab.appliedEmulation = false
                tab.appliedEmulationKey = undefined
              }
            }
          })
          if (tab.mobileEmulationEpoch !== epoch || !tab.view || tab.view.webContents.isDestroyed()) {
            await acquired.release().catch(() => {})
            return
          }
          tab.mobileEmulationLease = acquired
          lease = acquired
        }
        await lease.send('Emulation.setDeviceMetricsOverride', {
          width: params.width,
          height: params.height,
          deviceScaleFactor: 0,
          mobile: true,
          scale: params.scale,
        })
      } catch {
        if (tab.mobileEmulationEpoch === epoch && tab.appliedEmulationKey?.startsWith('1:')) {
          tab.appliedEmulation = false
          tab.appliedEmulationKey = undefined
        }
      }
    })
  }
  private clearPageLayoutTimer(tab: BrowserTab): void {
    if (!tab.pageLayout?.timer) return
    clearTimeout(tab.pageLayout.timer)
    tab.pageLayout.timer = undefined
  }
  private fitsWidth(): boolean {
    if (this.autoFitWidth === undefined) {
      try { this.autoFitWidth = this.getUserPreferences().autoFitWidth === true } catch { return false }
    }
    return this.autoFitWidth
  }
  private schedulePageLayout(tab: BrowserTab): void {
    if (!tab.emulation && !this.fitsWidth()) return
    const layout = tab.pageLayout ??= { width: AUTO_FIT_LAYOUT_WIDTH, scrollbar: 0 }
    this.clearPageLayoutTimer(tab)
    layout.timer = setTimeout(() => {
      layout.timer = undefined
      if (!tab.view || !this.isOwned(tab) || tab.view.webContents.isDestroyed() || !this.viewportVisible || tab.state.id !== this.activeTabId || !this.isEnabled()) return
      this.applyEmulation(tab)
      this.applyPageZoom(tab)
      this.refreshPageLayout(tab)
    }, 140)
  }
  private emulationScale(tab: BrowserTab): number { return tab.emulation ? Math.min(1, Math.max(1, this.viewportBounds.width) / (tab.emulation.width ?? Math.max(1, this.viewportBounds.width)), Math.max(1, this.viewportBounds.height) / (tab.emulation.height ?? Math.max(1, this.viewportBounds.height))) : 1 }
  /**
   * 自适应档（没挑视口预设）整页缩放的倍率。挑了预设的走 enableDeviceEmulation 那套，这里不插手。
   *
   * 用页面缩放而不是设备模拟：页面缩放改的是版式视口本身（CSS 宽 = 面板宽 ÷ 缩放），
   * 初次按 980 排版；实际文档更宽时沿其测量结果缩放，文字仍由 Chromium 原生渲染。
   */
  private autoFitScale(tab: BrowserTab): number {
    if (!this.fitsWidth()) return 1
    const width = this.viewportBounds.width
    const layoutWidth = tab.pageLayout?.width ?? AUTO_FIT_LAYOUT_WIDTH
    const available = width - (tab.pageLayout?.scrollbar ?? 0)
    if (tab.emulation || !(width > 0) || available >= layoutWidth) return 1
    // Round down so the last columns and the vertical scrollbar still fit.
    return Math.max(MIN_AUTO_FIT_SCALE, Math.floor((available / layoutWidth) * 100 + 1e-6) / 100)
  }
  /**
   * 落到页面上的缩放 = 用户自己的缩放 × 自适应缩放。
   *
   * state.zoomFactor 始终只记用户那一份：面板一拖宽窄就把它改掉的话，ctrl+滚轮会从一个奇怪的基准
   * 开始加减，切个标签页倍数还会叠上去。没变就不写——停靠动画里 bounds 每帧都在动，每帧都写一次
   * 就是每帧让页面重排一次。
   */
  private applyPageZoom(tab: BrowserTab, force = false): void {
    const contents = tab.view?.webContents
    if (!contents || contents.isDestroyed()) return
    const factor = Math.round(tab.state.zoomFactor * this.autoFitScale(tab) * 100) / 100
    if (!force && tab.appliedZoom === factor) return
    tab.appliedZoom = factor
    contents.setZoomFactor(factor)
  }

  private refreshPageLayout(tab: BrowserTab, force = false): void {
    this.clearPageLayoutTimer(tab)
    const view = tab.view, contents = view?.webContents
    if (!this.fitsWidth() || !view || !contents || contents.isDestroyed() || !contents.getURL() || tab.emulation
      || !this.viewportVisible || tab.state.id !== this.activeTabId || !this.isEnabled()) return
    const width = this.viewportBounds.width, height = this.viewportBounds.height, epoch = tab.navigationEpoch
    const factor = contents.getZoomFactor()
    const layout = tab.pageLayout ??= { width: AUTO_FIT_LAYOUT_WIDTH, scrollbar: 0 }
    const measurement = `${epoch}:${width}:${height}:${factor}`
    if (!force && layout.measurement === measurement) return
    layout.measurement = measurement
    const request = layout.request = (layout.request ?? 0) + 1
    let measured = false
    void contents.executeJavaScriptInIsolatedWorld(742, [{ code: `(() => {
      const root = document.scrollingElement || document.documentElement;
      return { width: root.scrollWidth, viewport: root.clientWidth, outer: innerWidth };
    })()` }]).then((raw: unknown) => {
      if (!this.isOwned(tab, view) || tab.pageLayout !== layout || layout.request !== request
        || tab.navigationEpoch !== epoch || tab.emulation || !this.viewportVisible || !this.isEnabled() || tab.state.id !== this.activeTabId
        || this.viewportBounds.width !== width || this.viewportBounds.height !== height || contents.getZoomFactor() !== factor) return
      if (!raw || typeof raw !== 'object') return
      const value = raw as Record<string, unknown>
      if (typeof value.width !== 'number' || !Number.isFinite(value.width) || value.width <= 0
        || typeof value.viewport !== 'number' || !Number.isFinite(value.viewport) || value.viewport <= 0
        || typeof value.outer !== 'number' || !Number.isFinite(value.outer) || value.outer < value.viewport) return
      measured = true
      // Keep observed minimum dimensions for this document. The fitted viewport
      // itself is not evidence of a wider layout; navigation discards this cache.
      const required = value.width > value.viewport + 1 ? Math.max(layout.width, Math.ceil(value.width)) : layout.width
      const scrollbar = Math.max(layout.scrollbar, Math.round((value.outer - value.viewport) * factor))
      if (required === layout.width && scrollbar === layout.scrollbar) return
      layout.width = required; layout.scrollbar = scrollbar
      this.applyPageZoom(tab)
      this.refreshPageLayout(tab)
    }).catch(() => { /* A disappearing or inaccessible document retains the initial fit. */ })
      .finally(() => { if (!measured && layout.request === request) layout.measurement = undefined })
  }

  /** The path comes from a native picker; only this method grants a local document. */
  async openUserLocalFile(filename: string, tabId?: string, signal?: AbortSignal): Promise<BrowserWorkbenchState> {
    this.assertEnabled()
    signal?.throwIfAborted()
    const canonical = fs.realpathSync.native(filename)
    if (!fs.statSync(canonical).isFile()) throw new Error('browser_local_file_not_file')
    this.preferences().grantLocalFile(canonical)
    return this.open({ url: pathToFileURL(canonical).href, tabId }, signal)
  }
  async captureUserScreenshot(tabId?: string, assertAuthorized?: () => void): Promise<Buffer> {
    const target = this.reviewTarget(this.resolveTab(tabId)?.state.id ?? '', assertAuthorized)
    return captureBrowserFullPage(this.debuggerFor(target.tab), { assertCurrent: target.assertCurrent })
  }

  private debuggerFor(tab: BrowserTab): BrowserDebugger {
    if (!tab.view || tab.view.webContents.isDestroyed()) throw new Error('browser_page_unavailable')
    return tab.debugger ??= new BrowserDebugger(tab.view.webContents)
  }

  liveVideoTab(sessionId: string | undefined, tabId?: string) {
    if (!sessionId || !this.isEnabled()) return
    const owned = [...this.tabs.values()].filter(tab => tab.state.sessionId === sessionId && !tab.privateAutofill
      && !tab.state.privatePage && tab.view && !tab.view.webContents.isDestroyed()
      && !['human','paused','pausing'].includes(tab.state.control?.phase ?? ''))
    const tab = tabId ? owned.find(t => t.state.id === tabId) : owned.find(t => t.state.id === this.activeTabId) ?? owned.sort((a,b) => b.state.updatedAt - a.state.updatedAt)[0]
    if (!tab?.view) return
    return { id: tab.state.id, name: tab.state.title ?? '', frame: tab.view.webContents.mainFrame }
  }

  async stopAutomation(tabId: string): Promise<void> {
    const tab = this.resolveTab(tabId)!
    this.discardInputWindow(tab)
    if (tab.view) cancelBrowserRecording(tab.view.webContents)
    const automation = tab.automation
    tab.automation = null
    tab.automationClosing = Promise.all([tab.automationClosing, automation?.close()]).then(() => {})
    await tab.automationClosing
    this.discardInputWindow(tab)
  }

  private discardInputWindow(tab: BrowserTab) {
    const idle = tab.idleInputWindow
    tab.idleInputWindow = undefined
    if (idle && !idle.isDestroyed()) idle.destroy()
  }

  private downloadStore(): BrowserDownloads {
    return this.nativeDownloads ??= new BrowserDownloads(this.availability.downloadsDirectory ?? path.join(app.getPath('userData'), 'browser-downloads'), () => this.publishLibrary())
  }
  mergeHistory(entries: Parameters<BrowserHistory['merge']>[0]) {
    const count = this.history().merge(entries)
    if (count) this.publishLibrary()
    return count
  }
  async importCookies(cookies: readonly BrowserImportedCookieInput[]): Promise<{ imported: number; skipped: number }> {
    this.assertEnabled()
    this.ensureOwner()
    const browserSession = this.configurePartition()
    await this.partitionReady
    let imported = 0
    let skipped = 0
    const COOKIE_BATCH_SIZE = 32
    let batch: Electron.CookiesSetDetails[] = []
    let batchKeys = new Set<string>()
    const flushBatch = async () => {
      if (!batch.length) return
      const current = batch
      batch = []
      batchKeys = new Set<string>()
      const outcomes = await Promise.allSettled(current.map(details => browserSession.cookies.set(details)))
      for (const outcome of outcomes) {
        if (outcome.status === 'fulfilled') imported++
        else skipped++
      }
    }
    for (const cookie of cookies) {
      try {
        const hostKey = cookie.hostKey.trim()
        const cleanHost = hostKey.replace(/^\.+/u, '')
        const name = cookie.name
        if (!cleanHost || !name || /[\r\n\0;]/u.test(name) || /[\r\n\0]/u.test(cookie.value)) {
          skipped++
          continue
        }
        const hostPrefix = name.startsWith('__Host-')
        const securePrefix = name.startsWith('__Secure-')
        if (hostPrefix && (hostKey.startsWith('.') || (cookie.path && cookie.path !== '/'))) {
          skipped++
          continue
        }
        const normalizedPath = hostPrefix ? '/' : (cookie.path && cookie.path.startsWith('/') ? cookie.path : '/')
        const secure = Boolean(cookie.secure) || hostPrefix || securePrefix
        const parsed = new URL(`${secure ? 'https' : 'http'}://${cleanHost}${normalizedPath}`)
        if (parsed.username || parsed.password) {
          skipped++
          continue
        }
        let sameSite: Electron.CookiesSetDetails['sameSite']
        if (cookie.sameSite === 0) {
          if (!secure) { skipped++; continue }
          sameSite = 'no_restriction'
        } else if (cookie.sameSite === 1) {
          sameSite = 'lax'
        } else if (cookie.sameSite === 2) {
          sameSite = 'strict'
        }
        const details: Electron.CookiesSetDetails = {
          url: parsed.href,
          name,
          value: cookie.value,
          path: normalizedPath,
          secure,
          httpOnly: Boolean(cookie.httpOnly),
          ...(hostKey.startsWith('.') && !hostPrefix ? { domain: hostKey } : {}),
          ...(sameSite ? { sameSite } : {}),
          ...(cookie.expiresAt !== undefined ? { expirationDate: cookie.expiresAt } : {}),
        }
        const dedupeKey = `${details.domain ?? parsed.hostname}\0${normalizedPath}\0${name}`
        if (batchKeys.has(dedupeKey) || batch.length >= COOKIE_BATCH_SIZE) {
          await flushBatch()
        }
        batchKeys.add(dedupeKey)
        batch.push(details)
      } catch {
        skipped++
      }
    }
    await flushBatch()
    if (imported > 0) await browserSession.cookies.flushStore().catch(() => {})
    return { imported, skipped }
  }
  private history(): BrowserHistory { return this.historyStore ??= new BrowserHistory(path.join(app.getPath('userData'), 'browser-history.json'), { persistMode: 'coalesced' }) }
  subscribeLibrary(listener: () => void) { this.libraryListeners.add(listener); return () => { this.libraryListeners.delete(listener) } }
  private publishLibrary() {
    for (const listener of this.libraryListeners) {
      try { listener() } catch (error) { console.warn('[browser] Library notification failed:', error) }
    }
  }
  subscribeExtensions(listener: () => void) { this.extensionListeners.add(listener); return () => { this.extensionListeners.delete(listener) } }
  installedExtensionCount() { return this.browserExtensions?.installedCount ?? installedBrowserExtensionCount() }
  async extensionsRequest(input: unknown, assertCurrent = () => {}, surface: 'host' | 'browser' = 'browser') {
    this.assertEnabled(); this.ensureOwner(); this.configurePartition()
    if (input && typeof input === 'object' && 'action' in input && input.action === 'activate' && 'anchor' in input && input.anchor && typeof input.anchor === 'object') {
      const anchor = input.anchor as Record<string, unknown>, factor = this.ensureOwner().webContents.getZoomFactor()
      input = { ...input, anchor: Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, typeof anchor[key] === 'number' ? Math.round(anchor[key] * factor) : anchor[key]])) }
    }
    return this.ensureExtensions().request(input, assertCurrent, surface)
  }
  private ensureExtensions(): BrowserExtensions {
    if (this.browserExtensions) return this.browserExtensions
    const session = electronSession.fromPartition(BROWSER_PARTITION, { cache: true })
    const byContents = (contents: WebContents) => [...this.tabs.values()].find(tab => tab.view?.webContents === contents)
    this.browserExtensions = new BrowserExtensions({ session, preload: this.availability.extensionPreload ?? path.join(__dirname, 'browser-extension-preload.js'),
      window: () => this.ownerWindow, activeTab: () => this.resolveTab()?.view?.webContents ?? null,
      createTab: async details => { this.assertEnabled(); const url = details.url ?? 'about:blank'; if (url !== 'about:blank' && !this.browserExtensions?.permitsUrl(url)) this.validateUserLink(url); const previous = this.resolveTab(); const tab = this.newTab({ sessionId: previous?.state.sessionId, workspaceId: previous?.state.workspaceId }, details.active !== false); const view = this.ensureView(tab); await this.open({ tabId: tab.state.id, url }); return view.webContents },
      selectTab: contents => { const tab = byContents(contents); if (tab) this.selectTab(tab.state.id) },
      closeTab: contents => { const tab = byContents(contents); if (tab) this.closeTab(tab.state.id) },
      navigateTab: async (contents, url) => {
        const tab = byContents(contents)
        if (!tab) throw new Error('browser_tab_not_found')
        await this.open({ tabId: tab.state.id, url })
      },
      captureVisibleTab: async contents => {
        const tab = byContents(contents)
        if (!tab || this.resolveTab() !== tab || !this.getState().visible) throw new Error('No visible browser tab.')
        if (tab.privateAutofill) throw new Error('browser_private_login_waiting_user')
        const epoch = tab.navigationEpoch
        await this.waitForExtensionPaint(tab, contents)
        const current = () => this.resolveTab() === tab && tab.view?.webContents === contents && !contents.isDestroyed()
          && !tab.privateAutofill && this.getState().visible && epoch === tab.navigationEpoch
        if (!current()) throw new Error('browser_snapshot_page_changed')
        // Check the same private form state as a public snapshot without
        // extracting page text or synthesizing a user activation.
        await this.assertPublicPage(tab)
        if (!current()) throw new Error('browser_snapshot_page_changed')
        const image = await contents.capturePage()
        if (!current()) throw new Error('browser_snapshot_page_changed')
        if (image.isEmpty()) throw new Error('The visible tab has no image.')
        return image.toDataURL({ scaleFactor: Math.max(...image.getScaleFactors()) })
      },
      reorderTabs: ordered => {
        const order = new Map(ordered.map((contents, index) => [contents, index]))
        const current = [...this.tabs.values()]
        // Keep slots occupied by unmaterialized tabs and other views intact.
        const rank = (tab: BrowserTab) => tab.view && order.get(tab.view.webContents)
        const moved = current.filter(tab => rank(tab) !== undefined).sort((a, b) => rank(a)! - rank(b)!)
        let index = 0
        this.tabs.clear()
        for (const original of current) {
          const tab = rank(original) === undefined ? original : moved[index++]
          this.tabs.set(tab.state.id, tab)
        }
        this.publish()
      },
      getTabZoom: contents => byContents(contents)?.state.zoomFactor ?? contents.getZoomFactor(),
      setTabZoom: (contents, factor) => {
        const tab = byContents(contents)
        if (!tab) throw new Error('browser_tab_not_found')
        // Let Chromium accept the extension's zoom before applying HBS auto-fit.
        // The toolbar's step size and slider limits apply only to toolbar input.
        contents.setZoomFactor(factor)
        this.updateTabZoom(tab, contents.getZoomFactor(), true)
      },
      allowedUrl: url => url === 'about:blank' || this.browserExtensions?.permitsUrl(url) === true || (() => { try { this.validateUserLink(url); return true } catch { return false } })(),
      download: (item, filename, ask) => { const tab = this.resolveTab(), preferences = this.preferences().downloads(); return this.downloadStore().add(item, { tabId: tab?.state.id ?? 'browser-extension', sessionId: tab?.state.sessionId ?? null }, { directory: preferences.downloadDirectory ?? app.getPath('downloads'), ask: ask || preferences.askBeforeDownload === true, filename }) },
      downloads: () => this.downloadStore().list(), downloadAction: (id, operation) => this.libraryRequest({ action: 'download', id, operation }),
      openDownloadDirectory: () => this.libraryRequest({ action: 'open-directory' }),
      changed: () => { for (const listener of this.extensionListeners) listener() },
      privateObservation: (contents, payload, frame) => byContents(contents)?.privateMonitor?.accept(payload, frame),
      searchUrl: query => createBrowserSearchUrl({ query, engine: this.getUserPreferences().searchEngine }),
      history: {
        list: () => this.history().list(),
        visible: url => /^https?:/u.test(url) && this.publicUrl(url) === url && !isRedactedWebSourceUrl(url),
        add: url => {
          this.validateUserLink(url)
          const id = this.history().visit({ url, title: url, sessionId: null, workspaceId: null })
          this.publishLibrary()
          return id
        },
        remove: ids => { this.history().remove(ids); this.publishLibrary() },
      },
      publicTab: contents => {
        const tab = byContents(contents)
        return Boolean(tab && this.isEnabled() && this.isOwned(tab) && !tab.privateAutofill && !tab.controlledPrivateLogin)
      },
      debuggerFor: contents => { const tab = byContents(contents); if (!tab) throw new Error('browser_tab_not_found'); return this.debuggerFor(tab) },
      prepareSession: origins => this.preferences().retainSession() ? Promise.resolve() : this.clearWebsitePartition(origins),
    })
    void this.browserExtensions.ready.then(() => {
      for (const tab of this.tabs.values()) if (tab.view && !tab.view.webContents.isDestroyed()) this.browserExtensions!.runtime.addTab(tab.view.webContents)
      const active = this.resolveTab()?.view?.webContents; if (active) this.browserExtensions!.runtime.selectTab(active)
    }).catch(() => {})
    return this.browserExtensions
  }
  async libraryRequest(value: unknown, scope?: { sessionId: string | null; workspaceId: string | null }, assertCurrent: () => void = () => {}): Promise<BrowserLibraryState> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_library_request_invalid')
    const input = value as Record<string, unknown>
    const downloads = this.downloadStore(), history = this.history()
    const ownDownload = () => downloads.list().filter(row => !scope || row.sessionId === scope.sessionId)
    const ownHistory = (rows = history.list()) => rows.filter(row => !scope || row.sessionId === scope.sessionId && row.workspaceId === scope.workspaceId)
    assertCurrent()
    switch (input.action) {
      case 'list':
        if (input.includeHistory !== undefined && typeof input.includeHistory !== 'boolean') throw new Error('browser_library_request_invalid')
        break
      case 'open-directory': {
        const error = await shell.openPath(this.preferences().downloads().downloadDirectory ?? app.getPath('downloads'))
        if (error) throw new Error(error)
        break
      }
      case 'choose-directory': {
        const selected = await dialog.showOpenDialog(this.ensureOwner(), { title: getMainTranslator()('electronUi.dialogDownloadLocation'), defaultPath: this.preferences().downloads().downloadDirectory ?? app.getPath('downloads'), properties: ['openDirectory', 'createDirectory'] })
        assertCurrent()
        if (!selected.canceled && selected.filePaths[0]) this.setUserPreferences({ downloadDirectory: selected.filePaths[0] })
        break
      }
      case 'download': {
        if (typeof input.id !== 'string') throw new Error('browser_download_not_found')
        const entry = ownDownload().find(row => row.id === input.id)
        if (!entry) throw new Error('browser_download_not_found')
        if (input.operation === 'pause' || input.operation === 'resume' || input.operation === 'cancel') downloads.control(entry.id, input.operation)
        else if (input.operation === 'remove') downloads.remove(new Set([entry.id]))
        else if (input.operation === 'open' || input.operation === 'show') {
          if (!entry.path || entry.state !== 'completed') throw new Error('下载尚未完成。')
          if (!fs.existsSync(entry.path)) throw new Error('下载文件已移动或删除。')
          if (input.operation === 'show') shell.showItemInFolder(entry.path)
          else { const error = await shell.openPath(entry.path); if (error) throw new Error(error) }
        } else throw new Error('browser_library_request_invalid')
        break
      }
      case 'clear-downloads': downloads.remove(new Set(ownDownload().filter(row => row.state !== 'in_progress' && !row.canResume).map(row => row.id))); break
      case 'remove-history': {
        const entry = ownHistory().find(row => row.id === input.id)
        if (!entry) throw new Error('browser_history_not_found')
        history.remove(new Set([entry.id])); this.browserExtensions?.runtime?.historyRemoved([entry]); this.publishLibrary(); break
      }
      case 'clear-history': {
        const removed = ownHistory()
        history.remove(new Set(removed.map(row => row.id)))
        this.browserExtensions?.runtime?.historyRemoved(removed, !scope)
        this.publishLibrary()
        break
      }
      default: throw new Error('browser_library_request_invalid')
    }
    assertCurrent()
    const issues: NonNullable<BrowserLibraryState['issues']> = {}
    if (downloads.loadIssue) issues.downloads = downloads.loadIssue
    const includeHistory = input.action !== 'list' || input.includeHistory !== false
    let historyRows: BrowserLibraryState['history'] = []
    if (includeHistory) {
      try {
        const snapshot = history.snapshotForTransport(scope
          ? (row => row.sessionId === scope.sessionId && row.workspaceId === scope.workspaceId)
          : undefined)
        historyRows = snapshot.rows
        if (snapshot.issue) issues.history = snapshot.issue
      } catch (error) { issues.history = `浏览历史无法读取：${String(error)}` }
    }
    let downloadDirectory = app.getPath('downloads')
    try { downloadDirectory = this.preferences().downloads().downloadDirectory ?? downloadDirectory }
    catch (error) { issues.downloads = `下载偏好无法读取：${String(error)}` }
    if (input.action === 'list' && includeHistory && historyRows.length) {
      this.backfillHistoryFavicons(historyRows)
    }
    return { downloads: ownDownload(), history: historyRows, downloadDirectory, ...(Object.keys(issues).length ? { issues } : {}) }
  }
  private backfillHistoryFavicons(rows: readonly BrowserHistoryEntry[]) {
    if (!this.isEnabled() || !this.ownerWindow || this.ownerWindow.isDestroyed()) return
    const targets: Array<{ host: string; url: string }> = []
    for (const row of rows) {
      if (row.faviconUrl) continue
      const parsed = URL.parse(row.url)
      if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || isLoopbackHostname(parsed.hostname)) continue
      const host = normalizeWebsiteHostname(parsed.hostname)
      if (!host || this.backfilledFaviconHosts.has(host)) continue
      this.backfilledFaviconHosts.add(host)
      targets.push({ host, url: row.url })
      if (targets.length >= 8) break
    }
    if (!targets.length) return
    const browserSession = typeof electronSession?.fromPartition === 'function'
      ? electronSession.fromPartition(BROWSER_PARTITION, { cache: true })
      : null
    const fetchIcon: typeof fetch = browserSession?.fetch
      ? (input, options) => browserSession.fetch(input instanceof URL ? input.href : input, options)
      : globalThis.fetch
    const allowUrl = (candidate: string) => {
      try {
        this.validateUserLink(candidate)
        return true
      } catch {
        return false
      }
    }
    void Promise.all(targets.map(async ({ host, url }) => {
      const faviconUrl = await resolveOriginBrowserFavicon(url, fetchIcon, allowUrl)
      if (!faviconUrl || !this.isEnabled()) return false
      try {
        return this.history().faviconForHost(host, faviconUrl)
      } catch {
        // Ignore non-critical background favicon backfill errors
        return false
      }
    })).then((results) => {
      if (results.some(Boolean) && this.isEnabled()) {
        this.publishLibrary()
      }
    })
  }
  private recordHistory(tab: BrowserTab, url: string) {
    if (tab.privateAutofill || url === 'about:blank' || url.startsWith('chrome-extension:')) { tab.historyId = undefined; return }
    const historyUrl = this.publicUrl(url)
    if (!historyUrl) return
    const pageTitle = tab.view?.webContents.getTitle()
    try {
      tab.historyId = this.history().visit({
        url: historyUrl,
        title: pageTitle && pageTitle !== url ? title(pageTitle) ?? historyUrl : historyUrl,
        ...(tab.state.faviconUrl ? { faviconUrl: tab.state.faviconUrl } : {}),
        sessionId: tab.state.sessionId,
        workspaceId: tab.state.workspaceId,
      })
      this.publishLibrary()
      this.browserExtensions?.runtime?.historyVisited(tab.historyId)
    }
    catch (error) { this.update(tab, { lastError: `浏览历史未保存：${String(error)}` }) }
  }
  listDownloads(tabId?: string, sessionId?: string) { return { downloads: this.downloadStore().list(tabId, sessionId), updatedAt: Date.now() } }
  controlDownload(id: string, action: 'cancel' | 'pause' | 'resume') { this.assertEnabled(); return this.downloadStore().control(id, action) }
  downloadUrl(tabId: string, url: string): void {
    const { tab, view } = this.reviewTarget(tabId)
    if (!this.navigationAllowed(tab, url)) throw new Error('browser_download_url_not_allowed')
    view.webContents.downloadURL(url)
  }
  async stopSessionAutomation(sessionId: string): Promise<void> {
    currentBrowserCompanion()?.finishTurn(sessionId)
    this.userWaitCountBySession.delete(sessionId)
    for (const tab of this.tabs.values()) if (tab.state.sessionId === sessionId) this.interruptNavigation(tab)
    await Promise.all([...this.tabs.values()].filter((tab) => tab.state.sessionId === sessionId).map((tab) => this.stopAutomation(tab.state.id)))
    for (const entry of this.nativeDownloads?.list(undefined, sessionId) ?? []) if (entry.state === 'in_progress' || entry.canResume) this.nativeDownloads?.control(entry.id, 'cancel')
    for (const tab of this.tabs.values()) if (tab.state.sessionId === sessionId && tab.state.control) this.update(tab, { control: { ...tab.state.control, phase: 'ended', revision: tab.state.control.revision + 1 }, pointer: undefined })
  }

  beginControl(tabId: string, owner: BrowserControllerIdentity, allowBeforeObservation = false): void {
    const tab = this.resolveTab(tabId)!
    if (tab.privateAutofill) throw new Error('browser_private_login_waiting_user')
    const previous = tab.state.control
    if (previous && ['pausing', 'paused', 'human'].includes(previous.phase)) throw new Error('browser_control_paused')
    if (previous?.observationRequired && !allowBeforeObservation) throw new Error('browser_observation_required')
    if (previous?.owner.sessionId !== owner.sessionId || previous.owner.turnId !== owner.turnId
      || previous.owner.executionId !== owner.executionId) this.discardInputWindow(tab)
    this.update(tab, { control: { phase: 'running', owner, revision: (previous?.revision ?? 0) + 1, observationRequired: previous?.observationRequired } })
    this.restoreControlPointer(tab)
  }

  beginSessionUserWait(sessionId: string): void {
    const key = sessionId.trim()
    if (!key) return
    const prev = this.userWaitCountBySession.get(key) ?? 0
    this.userWaitCountBySession.set(key, prev + 1)
    if (prev === 0) this.syncActivePointerOverlays(key)
  }

  endSessionUserWait(sessionId: string): void {
    const key = sessionId.trim()
    if (!key) return
    const prev = this.userWaitCountBySession.get(key) ?? 0
    if (prev <= 0) return
    if (prev === 1) this.userWaitCountBySession.delete(key)
    else this.userWaitCountBySession.set(key, prev - 1)
    if (prev === 1) this.syncActivePointerOverlays(key)
  }

  private isSessionUserWaiting(sessionId: string | null | undefined): boolean {
    return Boolean(sessionId && (this.userWaitCountBySession.get(sessionId) ?? 0) > 0)
  }

  private isTabInputShieldActive(tab: BrowserTab): boolean {
    const control = tab.state.control
    if (!control || (control.phase !== 'running' && control.phase !== 'waiting')) return false
    if (this.isSessionUserWaiting(control.owner.sessionId)) return false
    return getBrowserControlOverlayConfig().lockInput
  }

  private syncActivePointerOverlays(filterSessionId?: string): void {
    const overlayConfig = getBrowserControlOverlayConfig()
    for (const tab of this.tabs.values()) {
      const control = tab.state.control
      if (!tab.pointerOverlay || !control || (control.phase !== 'running' && control.phase !== 'waiting')) continue
      if (filterSessionId && control.owner.sessionId !== filterSessionId) continue
      void tab.pointerOverlay.syncOverlayState(
        overlayConfig,
        this.isSessionUserWaiting(control.owner.sessionId),
      )
    }
  }

  private showControlPointer(
    tab: BrowserTab,
    value: { x: number; y: number; action: 'move' | 'click' | 'double_click' },
    grantAgentInputMs = 0,
  ): Promise<void> | undefined {
    const view = tab.view
    const control = tab.state.control
    if (!view || !this.isOwned(tab, view) || view.webContents.isDestroyed() || !control || !['running', 'waiting'].includes(control.phase)) return
    const pointer = { ...value, sequence: tab.pointerSequence = (tab.pointerSequence ?? 0) + 1, documentRevision: tab.navigationEpoch }
    // Cursor presentation does not grant input authority or rerender activity history.
    tab.state = { ...tab.state, pointer }; this.revision += 1
    tab.pointerOverlay ??= new BrowserPointerOverlay(
      this.debuggerFor(tab),
      revision => this.isOwned(tab, view) && tab.navigationEpoch === revision && Boolean(tab.state.control && ['running', 'waiting'].includes(tab.state.control.phase)),
      getBrowserControlOverlayConfig(),
      this.isSessionUserWaiting(control.owner.sessionId),
    )
    return tab.pointerOverlay.show(pointer, grantAgentInputMs)
  }

  private restoreControlPointer(tab: BrowserTab): void {
    const point = tab.state.pointer ?? { x: 24, y: 24 }
    // A stationary cursor marks the ongoing control session. Old DOM targets
    // remain invalid after navigation; repainting never dispatches page input.
    void this.showControlPointer(tab, { x: point.x, y: point.y, action: 'move' })
  }

  async waitForSessionControl(sessionId: string, signal?: AbortSignal): Promise<void> {
    const paused = () => [...this.tabs.values()].some(tab => tab.state.control?.owner.sessionId === sessionId && ['pausing', 'paused', 'human'].includes(tab.state.control.phase))
    if (!paused()) return
    await new Promise<void>((resolve, reject) => {
      const clear = () => { unsubscribe(); signal?.removeEventListener('abort', abort) }
      const abort = () => { clear(); reject(signal?.reason ?? new Error('browser_control_cancelled')) }
      const unsubscribe = this.subscribeState(() => { if (!paused()) { clear(); resolve() } })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      else if (!paused()) { clear(); resolve() }
    })
    // The old pending instruction is settled without executing it on a user-modified page.
    throw new Error('browser_observation_required')
  }

  completeControl(tabId: string, callId: string, observed = false): void {
    const tab = this.tabs.get(tabId), control = tab?.state.control
    if (tab && control?.owner.callId === callId && control.phase === 'running') {
      this.update(tab, { control: { ...control, phase: 'waiting', observationRequired: observed ? false : control.observationRequired } })
    }
  }

  finishTurn(sessionId: string, turnId: string): void {
    currentBrowserCompanion()?.finishTurn(sessionId, turnId)
    this.userWaitCountBySession.delete(sessionId)
    for (const tab of this.tabs.values()) {
      const control = tab.state.control
      if (control?.owner.sessionId === sessionId && control.owner.turnId === turnId && ['running', 'waiting'].includes(control.phase)) {
        this.discardInputWindow(tab)
        this.update(tab, { control: { ...control, phase: 'ended', revision: control.revision + 1 }, pointer: undefined })
      }
    }
    for (const activity of listBrowserControlActivities()) {
      const control = activity.control
      if (control?.owner.sessionId === sessionId && control.owner.turnId === turnId && ['running', 'waiting'].includes(control.phase)) setBrowserControlActivity({ ...activity, control: { ...control, phase: 'ended', revision: control.revision + 1 } })
    }
  }

  async controlPage(tabId: string, action: 'pause' | 'takeover' | 'resume' | 'finish', assertAuthorized: () => void = () => {}): Promise<BrowserWorkbenchState> {
    this.assertEnabled()
    assertAuthorized()
    const tab = this.resolveTab(tabId)!, control = tab.state.control
    if (!control || control.phase === 'ended') throw new Error('browser_controller_unavailable')
    if (action === 'resume') {
      if (!['paused', 'human'].includes(control.phase)) throw new Error('browser_control_not_paused')
      const assertResumeCurrent = () => {
        this.assertEnabled()
        assertAuthorized()
        if (!this.isOwned(tab)) throw new Error('browser_tab_closed')
        if (tab.state.control !== control) throw new Error('browser_controller_changed')
      }
      await this.finishPrivatePage(tabId, assertResumeCurrent)
      assertResumeCurrent()
      return this.update(tab, { control: { ...control, phase: 'waiting', revision: control.revision + 1, observationRequired: true }, pointer: undefined })
    }
    this.update(tab, { control: { ...control, phase: 'pausing', revision: control.revision + 1 }, pointer: undefined })
    this.interruptNavigation(tab)
    await this.stopAutomation(tabId)
    if (!this.isOwned(tab)) throw new Error('browser_tab_closed')
    return this.update(tab, { control: { ...control, phase: action === 'finish' ? 'ended' : action === 'takeover' ? 'human' : 'paused', revision: control.revision + 1 } })
  }

  async createSessionTab(input: { sessionId: string; workspaceId: string; url: string }, signal?: AbortSignal, owner?: BrowserControllerIdentity): Promise<BrowserWorkbenchTabState> {
    this.assertEnabled(); signal?.throwIfAborted()
    const tab = this.newTab(input, false)
    if (owner) this.beginControl(tab.state.id, owner)
    const startedAt = Date.now()
    this.update(tab, { automation: { action: 'open', status: 'running', startedAt } })
    try {
      await this.open({ ...input, tabId: tab.state.id }, signal)
      if (!this.isOwned(tab)) throw new Error('browser_tab_closed')
      signal?.throwIfAborted()
      this.update(tab, { automation: { action: 'open', status: tab.state.lastError ? 'failed' : 'completed', startedAt, completedAt: Date.now() } })
    } catch (error) {
      if (this.isOwned(tab) && tab.state.automation?.startedAt === startedAt) this.update(tab, { automation: { action: 'open', status: 'unknown', startedAt, completedAt: Date.now(), error: String(error) } })
      throw error
    } finally { if (owner) this.completeControl(tab.state.id, owner.callId) }
    return { ...tab.state }
  }

  async performAction(request: BrowserWorkbenchActionRequest, signal?: AbortSignal, assertAuthorized?: () => void, authorize?: BrowserActionAuthorizer): Promise<BrowserWorkbenchActionResult> {
    this.assertEnabled()
    if (!request.tabId) return { ok: false, executed: false, outcome: 'not-started', action: request.action, currentUrl: null, reasonCode: 'browser_action_tab_required' }
    const { tab, view, assertCurrent: assertDocument } = this.reviewTarget(request.tabId)
    if (tab.privateAutofill) throw new Error('browser_private_login_waiting_user')
    await tab.automationClosing
    assertDocument()
    if (!await ensureBrowserControlPlugin()) throw new Error('browser_control_plugin_not_installed_or_enabled')
    assertDocument()
    if (tab.automation?.isClosed()) tab.automation = null
    const contents = view.webContents
    const assertOwner = () => { this.assertEnabled(); if (tab.privateAutofill) throw new Error('browser_private_login_waiting_user'); if (!this.isOwned(tab, view) || contents.isDestroyed()) throw new Error('browser_tab_closed') }
    const showPointer = (value: { x: number; y: number; action: 'move' | 'click' | 'double_click' }) => {
      return this.showControlPointer(tab, value, 1_500)
    }
    tab.automation ??= createBrowserAutomation({
      tabId: tab.state.id,
      createTransport: (assertCurrent, onInput) => new TabTransport({
        tabId: tab.state.id,
        contents,
        debugger: this.debuggerFor(tab),
        assertCurrent,
        onInput,
        waitForInputSurface: mouseMove => tab.automationSurface?.ready(mouseMove) ?? Promise.resolve(),
        validateNavigation: (url) => { if (!this.navigationAllowed(tab, url)) throw new Error('browser_navigation_not_allowed') },
        pointer: showPointer,
        beforeAgentInput: async (kind) => {
          if (kind === 'key') tab.syntheticKeyDepth = (tab.syntheticKeyDepth ?? 0) + 1
          await tab.pointerOverlay?.ensureAgentInputWindow(1_200)
        },
        afterAgentInput: (kind) => {
          if (kind === 'key') tab.syntheticKeyDepth = Math.max(0, (tab.syntheticKeyDepth ?? 1) - 1)
        },
      }),
      pointer: showPointer,
      assertCurrent: () => {
        this.assertEnabled()
        if (tab.privateAutofill) throw new Error('browser_private_login_waiting_user')
        if (!this.isOwned(tab, view) || contents.isDestroyed()) throw new Error('browser_tab_closed')
      },
      stopInspection: () => this.stopInspection(tab),
      publicUrl: () => tab.state.url,
      documentRevision: () => tab.navigationEpoch,
      activity: (automation) => this.update(tab, { automation }),
      keepAwake: () => this.keepAwake(contents),
      // Electron 42 can drop a press in a hidden frame widget. Keep the same
      // page in the capture host until input and its observation have settled.
      isInputSurfaceVisible: () => view.getVisible(),
      prepareInput: (signal, pointer) => this.prepareBackgroundSurface(tab, view, signal, assertOwner, pointer),
      record: async (input, signal, turn, measureRegion) => {
        const sessionId = tab.state.sessionId
        if (!sessionId || tab.state.privatePage) throw new Error('browser_recording_tab_unavailable')
        return recordBrowserPage(contents, sessionId, input, signal, turn, async () => {
          const release = await this.prepareBackgroundSurface(tab, view, signal, assertOwner)
          try {
            const region = await measureRegion?.()
            signal.throwIfAborted()
            assertOwner()
            const { width, height } = view.getBounds()
            const scale = contents.getZoomFactor() * this.emulationScale(tab)
            const viewport = { width: width / scale, height: height / scale }
            const rect = region ? visibleScreenshotRegion(region, viewport.width, viewport.height) : { x: 0, y: 0, ...viewport }
            return { viewport, rect, release }
          } catch (error) { release(); throw error }
        })
      },
      capture: async (signal, measureRegion) => {
        const restore = await this.prepareBackgroundSurface(tab, view, signal, assertOwner)
        const overlay = tab.pointerOverlay
        signal.addEventListener('abort', restore, { once: true })
        try {
          await overlay?.setCaptureHidden(true)
          // A hidden tab needs a paint for both the overlay change and IntersectionObserver.
          const [region] = await Promise.all([
            measureRegion?.(),
            (overlay || measureRegion) && requestHiddenFrame(contents),
          ])
          signal.throwIfAborted()
          assertOwner()
          const { width, height } = view.getBounds()
          let bounds = { x: 0, y: 0, width, height }
          if (region) {
            const scale = contents.getZoomFactor() * this.emulationScale(tab)
            const clip = visibleScreenshotRegion(region, width / scale, height / scale)
            const x = Math.round(clip.x * scale), y = Math.round(clip.y * scale)
            bounds = { x, y, width: Math.round((clip.x + clip.width) * scale) - x, height: Math.round((clip.y + clip.height) * scale) - y }
            if (!bounds.width || !bounds.height) throw new Error('browser_action_target_outside_viewport')
          }
          const image = await contents.capturePage(bounds, { stayHidden: true, stayAwake: true })
          if (image.isEmpty()) throw new Error('browser_capture_image_empty')
          return encodeAutomationScreenshotDataUrl(image, bounds)
        } finally {
          await overlay?.setCaptureHidden(false).catch(() => {})
          signal.removeEventListener('abort', restore)
          restore()
        }
      },
    })
    let result: BrowserWorkbenchActionResult
    try {
      result = await tab.automation.run(request, assertDocument, signal, assertAuthorized, authorize)
    } finally {
      void tab.pointerOverlay?.expireAgentInputWindow()
    }
    if (request.action !== 'snapshot' || request.locator || !result.ok || result.snapshot?.trim() || result.content?.text.trim()) return result
    try {
      assertDocument()
      const mainFrame = contents.mainFrame
      const documentUrl = mainFrame.url.split('#', 1)[0]
      const pdf = mainFrame.frames.some(frame => frame.origin === CHROMIUM_PDF_VIEWER_ORIGIN
        && frame.frames.some(child => child.url.split('#', 1)[0] === documentUrl))
      return pdf ? { ...result, documentType: 'pdf' } : result
    } catch { return result }
  }

  private async prepareBackgroundSurface(tab: BrowserTab, view: WebContentsView, signal: BrowserAutomationSignal, assertCurrent: () => void, pointer = false): Promise<() => void> {
    signal.throwIfAborted()
    assertCurrent()
    const contents = view.webContents
    // A long-lived capture already presents this tab. Inputs must not reparent it.
    if (tab.automationSurface) {
      await tab.automationSurface.ready(pointer)
      signal.throwIfAborted()
      assertCurrent()
      return () => {}
    }
    const initialBounds = view.getBounds(), owner = this.ownerWindow
    const control = tab.state.control
    const epoch = tab.navigationEpoch
    let surfaceWindow: BrowserWindow | undefined
    let hosted = false
    let released = false
    let awaitingPointer = false
    // A hidden page can run animation frames at 1 Hz even with timer
    // throttling disabled. Let Chromium paint until the real stability check
    // permits input. Keep one tiny request in flight, never a video subscription.
    const paintUntilInput = async () => {
      awaitingPointer = true
      while (awaitingPointer && hosted && !released && !signal.aborted && tab.navigationEpoch === epoch && !contents.isDestroyed()) {
        if ((await requestHiddenFrame(contents)).isEmpty()) return
        await yieldToInput()
      }
    }
    let painting: Promise<unknown> = Promise.resolve()
    let finishPainting!: () => void
    const paintingReleased = new Promise<void>(resolve => { finishPainting = resolve })
    const currentBounds = () => this.viewportBounds.width > 0 && this.viewportBounds.height > 0 ? this.viewportBounds : initialBounds
    const surface = {
      present: (visible: boolean) => {
        if (released || !this.isOwned(tab, view) || contents.isDestroyed() || !owner || owner.isDestroyed()) return
        const before = view.getBounds(), wasHosted = hosted, wasVisible = view.getVisible()
        const bounds = currentBounds()
        if (visible) {
          if (hosted) {
            surfaceWindow!.contentView.removeChildView(view)
            owner.contentView.addChildView(view)
            hosted = false
          }
          view.setBounds(bounds)
        } else {
          // The lease follows presentation for the whole input operation. Keep
          // the same rendered page when a user reveals, hides or reselects it.
          if (!surfaceWindow && tab.idleInputWindow) {
            if (!tab.idleInputWindow.isDestroyed()) surfaceWindow = tab.idleInputWindow
            tab.idleInputWindow = undefined
          }
          surfaceWindow ??= new BrowserWindow({
            show: false, focusable: false, skipTaskbar: true, useContentSize: true, width: bounds.width, height: bounds.height,
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
          })
          if (!hosted) {
            owner.contentView.removeChildView(view)
            surfaceWindow.contentView.addChildView(view)
            hosted = true
          }
          const [width, height] = surfaceWindow.getContentSize()
          if (width !== bounds.width || height !== bounds.height) surfaceWindow.setContentSize(bounds.width, bounds.height)
          view.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height })
        }
        view.setVisible(true)
        const after = view.getBounds()
        if (wasHosted !== hosted || !wasVisible || before.x !== after.x || before.y !== after.y || before.width !== after.width || before.height !== after.height) {
          // Ask the compositor for a hidden frame directly. Waiting for its
          // throttled animation callbacks first can use up the input deadline.
          painting = hosted || !owner.isVisible()
            ? requestHiddenFrame(contents)
            : contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
          // A view can close before the next input waits for this repaint.
          void painting.catch(() => {})
        }
      },
      ready: async (requestFrame: boolean) => {
        awaitingPointer = false
        while (!released) {
          const pending = painting
          await Promise.race([pending, paintingReleased])
          if (pending === painting) break
        }
        // A dispatched mouse move may itself wait for a paint.
        if (hosted && !released && requestFrame) void requestHiddenFrame(contents).catch(() => {})
      },
      release: () => {
        if (released) return
        released = true
        finishPainting()
        if (tab.automationSurface === surface) tab.automationSurface = undefined
        try {
          if (hosted && surfaceWindow && !surfaceWindow.isDestroyed()) surfaceWindow.contentView.removeChildView(view)
          if (this.isOwned(tab, view) && !contents.isDestroyed() && owner && !owner.isDestroyed()) {
            if (hosted) owner.contentView.addChildView(view)
            view.setBounds(currentBounds())
            this.applyVisibility()
          }
          // Only the empty, non-focusable shell is reusable. Always restore
          // the actual view and its visibility before returning from an action.
          if (surfaceWindow && !surfaceWindow.isDestroyed() && !surfaceWindow.contentView.children.length
            && control?.phase === 'running' && tab.state.control === control && tab.navigationEpoch === epoch
            && this.isOwned(tab, view) && !contents.isDestroyed() && !tab.idleInputWindow) {
            tab.idleInputWindow = surfaceWindow
            surfaceWindow = undefined
          }
        } finally { if (surfaceWindow && !surfaceWindow.isDestroyed()) surfaceWindow.destroy() }
      },
    }
    tab.automationSurface = surface
    signal.addEventListener('abort', surface.release, { once: true })
    try {
      this.applyVisibility()
      await surface.ready(false)
      signal.throwIfAborted()
      assertCurrent()
      if (pointer && hosted) void paintUntilInput().catch(() => {})
      return surface.release
    } catch (error) { surface.release(); throw error }
    finally { signal.removeEventListener('abort', surface.release) }
  }

  private isEnabled(): boolean { return this.availability.isEnabled?.() ?? true }
  private assertEnabled(): void { if (!this.isEnabled()) throw new Error('browser_module_disabled') }
  private annotations(): BrowserAnnotationStore { return this.annotationStore ??= new BrowserAnnotationStore(path.join(app.getPath('userData'), 'browser-review')) }

  getState(): BrowserWorkbenchState {
    const tab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined
    const state = tab?.state
    const active = Boolean(tab?.view?.webContents && !tab.view.webContents.isDestroyed() && state?.url)
    const enabled = this.isEnabled()
    return {
      companion: enabled ? currentBrowserCompanion()?.state() : undefined,
      presentations: this.presentations.list(),
      enabled,
      devToolsAvailable: app.isPackaged === false,
      controlSessions: listBrowserControlActivities(),
      tabs: [...this.tabs.values()].map((item) => ({ ...item.state })),
      activeTabId: state?.id ?? null,
      revision: this.revision,
      active,
      visible: active && this.viewportVisible && enabled,
      loading: state?.loading ?? false,
      zoomFactor: state?.zoomFactor ?? 1,
      sessionId: state?.sessionId ?? null,
      workspaceId: state?.workspaceId ?? null,
      url: state?.url ?? null,
      title: state?.title ?? null,
      canGoBack: state?.canGoBack ?? false,
      canGoForward: state?.canGoForward ?? false,
      lastError: state?.lastError ?? null,
      updatedAt: this.updatedAt,
    }
  }

  publishControlActivity(): void { this.presentations.invalidate(); this.publish() }
  hasPage(target: BrowserPageTarget): boolean {
    if (target.engine === 'companion') return Boolean(currentBrowserCompanion()?.tab(target))
    return target.engine === 'embedded' ? this.tabs.has(target.tabId)
      : listBrowserControlActivities().some(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId && session.connected && session.capabilities?.stablePages && session.tabs.some(tab => tab.id === target.tabId))
  }
  presentPage(request: Omit<BrowserPresentationRequest, 'id'>, signal?: AbortSignal) { this.assertEnabled(); return this.presentations.request(request, signal) }
  settlePresentation(id: string, reason: BrowserPresentationReceipt['reason']): void {
    const request = this.presentations.list().find(value => value.id === id)
    if (reason === 'displayed' && request?.target.engine === 'embedded' && (!this.getState().visible || this.activeTabId !== request.target.tabId)) throw new Error('browser_presentation_not_visible')
    this.presentations.settle(id, reason)
  }
  subscribeState(listener: (state: BrowserWorkbenchState) => void): () => void { this.stateListeners.add(listener); return () => { this.stateListeners.delete(listener) } }
  subscribeReview(listener: (state: BrowserReviewState) => void): () => void { this.reviewListeners.add(listener); return () => { this.reviewListeners.delete(listener) } }

  private publish(): BrowserWorkbenchState {
    this.revision += 1
    this.updatedAt = Date.now()
    const state = this.getState()
    const win = this.windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed?.()) win.webContents.send('browser-workbench:state-changed', state)
    for (const listener of this.stateListeners) listener(state)
    return state
  }

  private isOwned(tab: BrowserTab, view?: WebContentsView): boolean {
    return this.tabs.get(tab.state.id) === tab && (!view || tab.view === view)
  }

  private recordAuthBrokerHop(tab: BrowserTab, previousUrl: string | null | undefined, nextUrl: string | null | undefined): void {
    if (!nextUrl || !/^https?:\/\//iu.test(nextUrl) || isRestrictedEmbeddedIdpUrl(nextUrl)) return
    try {
      const nextParsed = new URL(nextUrl)
      const nextHost = nextParsed.hostname.toLowerCase()
      const nextSite = resolveRegistrableSiteDomain(nextHost)
      const prevCandidate = normalizeAuthReferrerCandidate(previousUrl)
      const prevSite = prevCandidate ? resolveRegistrableSiteDomain(new URL(prevCandidate).hostname) : null
      const nextIsBroker = isAuthBrokerUrl(nextUrl)

      if (nextIsBroker) {
        if (!tab.authOriginUrl && prevCandidate && !isAuthBrokerUrl(prevCandidate) && prevSite && prevSite !== nextSite) {
          tab.authOriginUrl = prevCandidate
        }
        if (tab.authOriginUrl || (prevSite && prevSite !== nextSite)) {
          tab.authBrokerHosts ??= new Set()
          tab.authBrokerHosts.add(nextHost)
        }
        return
      }

      if (prevCandidate && prevSite && prevSite !== nextSite && tab.authOriginUrl) {
        const originSite = resolveRegistrableSiteDomain(new URL(tab.authOriginUrl).hostname)
        if (nextSite !== originSite) {
          tab.authOriginUrl = null
          tab.authBrokerHosts?.clear()
        }
      } else if (!tab.authOriginUrl) {
        tab.authBrokerHosts?.clear()
      }
      if (tab.popupBounceEligible && tab.state.openerTabId) {
        const opener = this.tabs.get(tab.state.openerTabId)
        const openerUrl = opener?.lastNonBounceUrl ?? opener?.addressUrl ?? opener?.state.url
        const openerSite = openerUrl ? resolveRegistrableSiteDomain(new URL(openerUrl).hostname) : null
        if (!openerSite || openerSite !== nextSite) {
          tab.popupBounceEligible = false
        }
      }
    } catch {
      // Ignore malformed URLs while tracking auth navigation trail.
    }
  }

  private resolveAuthReferrerForNavigation(
    tab: BrowserTab,
    nextUrl: string | null,
    previousUrl: string | null | undefined,
    explicitReferrer?: string | null,
  ): string | null {
    if (!nextUrl) return tab.state.authReferrerUrl ?? null
    if (isRestrictedEmbeddedIdpUrl(nextUrl)) {
      if (tab.state.authReferrerUrl) return tab.state.authReferrerUrl
      const fromAuthOrigin = normalizeAuthReferrerCandidate(tab.authOriginUrl)
      const fromExplicit = normalizeAuthReferrerCandidate(explicitReferrer)
      const fromPrevious = normalizeAuthReferrerCandidate(previousUrl)
      if (fromAuthOrigin && (isAuthBrokerUrl(fromExplicit) || isAuthBrokerUrl(fromPrevious))) {
        return fromAuthOrigin
      }
      if (fromExplicit && !isOAuthBounceUrl(fromExplicit)) return fromExplicit
      if (fromPrevious && !isOAuthBounceUrl(fromPrevious)) return fromPrevious
      const fromLastStable = normalizeAuthReferrerCandidate(tab.lastNonBounceUrl)
      if (fromLastStable) {
        const bounceReference = fromExplicit ?? fromPrevious
        if (!bounceReference || new URL(fromLastStable).origin === new URL(bounceReference).origin) {
          return fromLastStable
        }
      }
      if (fromAuthOrigin) return fromAuthOrigin
      if (fromExplicit) return fromExplicit
      if (fromPrevious) return fromPrevious
      const opener = tab.state.openerTabId ? this.tabs.get(tab.state.openerTabId) : undefined
      return normalizeAuthReferrerCandidate(opener?.authOriginUrl ?? opener?.lastNonBounceUrl ?? opener?.addressUrl ?? opener?.state.url)
    }
    return null
  }

  private update(tab: BrowserTab, updates: Partial<Omit<BrowserWorkbenchTabState, 'id'>>): BrowserWorkbenchState {
    if (!this.isOwned(tab)) return this.getState()
    if ('pointer' in updates && !updates.pointer) { const overlay = tab.pointerOverlay; tab.pointerOverlay = undefined; void overlay?.close() }
    const contents = tab.view?.webContents
    const live = contents && !contents.isDestroyed() ? contents : null
    const previousUrl = tab.addressUrl ?? tab.state.url
    if (updates.url !== undefined) {
      tab.addressUrl = updates.url && /^(https?:|file:)\/\//iu.test(updates.url) ? updates.url : this.publicUrl(updates.url)
      this.recordAuthBrokerHop(tab, previousUrl, tab.addressUrl)
      const stableCandidate = normalizeAuthReferrerCandidate(tab.addressUrl)
      if (stableCandidate && !isOAuthBounceUrl(stableCandidate)) {
        tab.lastNonBounceUrl = stableCandidate
      }
    }
    const authReferrerUrl = 'authReferrerUrl' in updates
      ? (updates.authReferrerUrl ?? null)
      : updates.url !== undefined
        ? this.resolveAuthReferrerForNavigation(tab, updates.url, previousUrl)
        : (tab.state.authReferrerUrl ?? null)
    let nextExternalAuth: BrowserWorkbenchExternalAuthState | undefined = 'externalAuth' in updates
      ? updates.externalAuth
      : tab.state.externalAuth
    if (!('externalAuth' in updates) && typeof updates.url === 'string' && updates.url && nextExternalAuth && nextExternalAuth.phase !== 'running') {
      try {
        const nextParsed = new URL(updates.url)
        const nextSite = resolveRegistrableSiteDomain(nextParsed.hostname)
        const authSite = resolveRegistrableSiteDomain(nextExternalAuth.targetHost)
        if (!isRestrictedEmbeddedIdpUrl(updates.url) && !isOAuthBounceUrl(updates.url) && nextSite !== authSite) {
          this.clearExternalAuthTimer(tab.state.id)
          nextExternalAuth = undefined
        }
      } catch {
        // Keep existing state on non-URL updates.
      }
    }
    tab.state = {
      ...tab.state, ...updates,
      authReferrerUrl,
      url: updates.url !== undefined ? this.publicUrl(updates.url) : tab.state.url,
      title: updates.title !== undefined ? title(updates.title) : tab.state.title,
      canGoBack: live?.navigationHistory.canGoBack() ?? false,
      canGoForward: live?.navigationHistory.canGoForward() ?? false,
      updatedAt: Date.now(),
    }
    // Public tool results are JSON snapshots: clearing an optional view field
    // removes it rather than exposing an undefined value to the Host boundary.
    if ('pointer' in updates && updates.pointer === undefined) delete tab.state.pointer
    if ('faviconUrl' in updates && updates.faviconUrl === undefined) delete tab.state.faviconUrl
    if (nextExternalAuth === undefined) delete tab.state.externalAuth
    else tab.state.externalAuth = nextExternalAuth
    return this.publish()
  }

  private clearExternalAuthTimer(tabId: string): void {
    const timer = this.externalAuthClearTimers.get(tabId)
    if (timer) {
      clearTimeout(timer)
      this.externalAuthClearTimers.delete(tabId)
    }
  }

  stageExternalAuthLocalStorage(origins: readonly ExternalAuthOriginLocalStorage[]): number {
    const tab = this.activeExternalAuthTabId ? this.tabs.get(this.activeExternalAuthTabId) : undefined
    if (!tab || !this.isOwned(tab) || origins.length === 0) return 0
    tab.pendingExternalAuthLocalStorage = origins
    return origins.reduce((total, item) => total + item.entries.length, 0)
  }

  private async openWithStagedLocalStorage(
    tab: BrowserTab,
    returnUrl: string,
    origins: readonly ExternalAuthOriginLocalStorage[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (origins.length === 0) {
      await this.open({ tabId: tab.state.id, url: returnUrl }, signal)
      return
    }
    const payload: Record<string, ReadonlyArray<readonly [string, string]>> = {}
    for (const item of origins) {
      if (item.origin && item.entries.length > 0) {
        payload[item.origin] = item.entries
      }
    }
    if (Object.keys(payload).length === 0) {
      await this.open({ tabId: tab.state.id, url: returnUrl }, signal)
      return
    }

    let lease: BrowserDebuggerLease | null = null
    let scriptId: string | null = null
    try {
      signal?.throwIfAborted()
      this.ensureView(tab)
      lease = await this.debuggerFor(tab).acquire()
      signal?.throwIfAborted()
      await lease.send('Page.enable')
      const source = `(() => {
        const data = ${JSON.stringify(payload)};
        const entries = Object.prototype.hasOwnProperty.call(data, window.location.origin) ? data[window.location.origin] : null;
        if (!entries) return;
        try {
          for (const [key, value] of entries) {
            window.localStorage.setItem(key, value);
          }
        } catch {}
      })();`
      const added = await lease.send('Page.addScriptToEvaluateOnNewDocument', { source }) as { identifier?: unknown } | undefined
      if (typeof added?.identifier === 'string') {
        scriptId = added.identifier
      }
    } catch {
      if (lease) {
        await lease.release().catch(() => {})
        lease = null
      }
      scriptId = null
    }

    try {
      await this.open({ tabId: tab.state.id, url: returnUrl }, signal)
    } finally {
      if (lease) {
        if (scriptId) {
          await lease.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }).catch(() => {})
        }
        await lease.release().catch(() => {})
      }
    }
  }

  async runExternalAuthHandoff(
    tabId: string,
    options?: {
      provider?: 'Google' | 'Apple'
      currentUrl?: string | null
      authReferrerUrl?: string | null
      relatedHosts?: readonly string[]
      runner?: BrowserWorkbenchAvailability['externalAuthHandoff']
      signal?: AbortSignal
    },
  ): Promise<ExternalAuthHandoffResult> {
    this.assertEnabled()
    const tab = this.resolveTab(tabId)!
    const runner = options?.runner ?? this.availability.externalAuthHandoff
    if (!runner) throw new Error('browser_method_unsupported')
    if (this.activeExternalAuthTabId) {
      throw new Error('已有外部 Chrome 登录窗口正在进行，请先完成或关闭该窗口。')
    }

    const effectiveCurrentUrl = options?.currentUrl ?? tab.addressUrl ?? tab.state.url ?? null
    const effectiveReferrer = options?.authReferrerUrl !== undefined
      ? options.authReferrerUrl
      : (tab.state.authReferrerUrl ?? tab.authOriginUrl ?? null)
    const resolved = resolveExternalAuthHandoffUrls({
      currentUrl: effectiveCurrentUrl,
      authReferrerUrl: effectiveReferrer,
    })
    const provider = options?.provider ?? getRestrictedEmbeddedIdpProvider(effectiveCurrentUrl) ?? 'Google'
    const collectedRelatedHosts = [...new Set([
      ...(options?.relatedHosts ?? []),
      ...(tab.authBrokerHosts ? [...tab.authBrokerHosts] : []),
    ].map(host => host.trim().toLowerCase()).filter(host => host && host !== resolved.targetHost))]

    this.activeExternalAuthTabId = tab.state.id
    tab.pendingExternalAuthLocalStorage = undefined
    this.clearExternalAuthTimer(tab.state.id)
    this.update(tab, {
      loading: false,
      authReferrerUrl: effectiveReferrer,
      externalAuth: {
        provider,
        phase: 'running',
        targetHost: resolved.targetHost,
        updatedAt: Date.now(),
      },
    })

    try {
      const handoff = await runner(
        {
          currentUrl: effectiveCurrentUrl,
          authReferrerUrl: effectiveReferrer,
          ...(collectedRelatedHosts.length > 0 ? { relatedHosts: collectedRelatedHosts } : {}),
        },
        options?.signal,
      )
      options?.signal?.throwIfAborted()
      if (handoff.status === 'synced') {
        const syncedAt = Date.now()
        if (this.isOwned(tab)) {
          const stagedLocalStorage = tab.pendingExternalAuthLocalStorage ?? []
          tab.pendingExternalAuthLocalStorage = undefined
          this.clearExternalAuthTimer(tab.state.id)
          this.update(tab, {
            externalAuth: {
              provider,
              phase: 'synced',
              targetHost: handoff.targetHost,
              importedCookies: handoff.importedCookies,
              updatedAt: syncedAt,
            },
          })
          const timer = setTimeout(() => {
            this.externalAuthClearTimers.delete(tab.state.id)
            if (this.isOwned(tab) && tab.state.externalAuth?.updatedAt === syncedAt) {
              this.update(tab, { externalAuth: undefined })
            }
          }, 4_000)
          timer.unref?.()
          this.externalAuthClearTimers.set(tab.state.id, timer)
          await this.openWithStagedLocalStorage(tab, handoff.returnUrl, stagedLocalStorage, options?.signal)
        }
        this.focusOwnerWindow()
      } else {
        if (this.isOwned(tab)) {
          tab.pendingExternalAuthLocalStorage = undefined
          this.clearExternalAuthTimer(tab.state.id)
          this.update(tab, {
            authReferrerUrl: effectiveReferrer,
            externalAuth: {
              provider,
              phase: 'no_cookies',
              targetHost: handoff.targetHost,
              updatedAt: Date.now(),
            },
          })
        }
        this.focusOwnerWindow()
      }
      return handoff
    } catch (error) {
      if (this.isOwned(tab)) {
        tab.pendingExternalAuthLocalStorage = undefined
        this.clearExternalAuthTimer(tab.state.id)
        this.update(tab, {
          authReferrerUrl: effectiveReferrer,
          externalAuth: {
            provider,
            phase: 'error',
            targetHost: resolved.targetHost,
            message: error instanceof Error ? error.message : String(error),
            updatedAt: Date.now(),
          },
        })
      }
      throw error
    } finally {
      tab.pendingExternalAuthLocalStorage = undefined
      if (this.activeExternalAuthTabId === tab.state.id) {
        this.activeExternalAuthTabId = null
      }
    }
  }

  private tryAutoInterceptRestrictedAuth(
    tab: BrowserTab,
    targetUrl: string,
    explicitReferrer?: string | null,
  ): boolean {
    if (!this.availability.externalAuthHandoff || !this.isEnabled() || !this.isOwned(tab)) return false
    if (isPassiveRestrictedIdpUrl(targetUrl)) return false
    const provider = getRestrictedEmbeddedIdpProvider(targetUrl)
    if (!provider) return false
    if (tab.state.control && ['running', 'waiting', 'pausing'].includes(tab.state.control.phase)) {
      return false
    }

    const tabCurrent = tab.addressUrl ?? tab.state.url
    const opener = tab.state.openerTabId ? this.tabs.get(tab.state.openerTabId) : undefined
    let handoffTab = tab
    let closeBouncePopup = false
    const extraRelatedHosts = new Set<string>()
    if (tab.authBrokerHosts) {
      for (const host of tab.authBrokerHosts) extraRelatedHosts.add(host)
    }

    if (
      opener
      && this.isOwned(opener)
      && (!tabCurrent || tabCurrent === 'about:blank' || isOAuthBounceUrl(tabCurrent) || isAuthBrokerUrl(tabCurrent) || isRestrictedEmbeddedIdpUrl(tabCurrent))
    ) {
      const openerUrl = opener.authOriginUrl ?? opener.lastNonBounceUrl ?? opener.addressUrl ?? opener.state.url
      if (openerUrl && !isRestrictedEmbeddedIdpUrl(openerUrl) && !isSearchEngineResultUrl(openerUrl)) {
        let canReturnToOpener = Boolean(tab.popupBounceEligible)
          || !tabCurrent
          || tabCurrent === 'about:blank'
          || isRestrictedEmbeddedIdpUrl(tabCurrent)
        if (!canReturnToOpener && tabCurrent) {
          try {
            canReturnToOpener = resolveRegistrableSiteDomain(new URL(tabCurrent).hostname)
              === resolveRegistrableSiteDomain(new URL(openerUrl).hostname)
          } catch {
            canReturnToOpener = false
          }
        }
        if (canReturnToOpener) {
          if (tabCurrent && /^https?:\/\//iu.test(tabCurrent) && !isRestrictedEmbeddedIdpUrl(tabCurrent)) {
            try {
              extraRelatedHosts.add(new URL(tabCurrent).hostname.toLowerCase())
            } catch { /* ignore */ }
          }
          handoffTab = opener
          closeBouncePopup = true
        }
      }
    }

    const candidateReferrer = handoffTab !== tab
      ? (
        normalizeAuthReferrerCandidate(handoffTab.authOriginUrl)
        ?? (isAuthBrokerUrl(explicitReferrer) ? null : normalizeAuthReferrerCandidate(explicitReferrer))
        ?? normalizeAuthReferrerCandidate(handoffTab.lastNonBounceUrl)
        ?? normalizeAuthReferrerCandidate(handoffTab.addressUrl ?? handoffTab.state.url)
      )
      : this.resolveAuthReferrerForNavigation(tab, targetUrl, tabCurrent, explicitReferrer)

    const handoffTabCurrent = handoffTab.addressUrl ?? handoffTab.state.url ?? null
    const useTargetIdpAsCurrent = !candidateReferrer
      || isSearchEngineResultUrl(handoffTabCurrent)
      || (() => {
        try {
          return isGoogleAccountPropertyHost(new URL(candidateReferrer).hostname)
        } catch {
          return false
        }
      })()
    const effectiveCurrentUrl = useTargetIdpAsCurrent ? targetUrl : handoffTabCurrent

    let resolved: ReturnType<typeof resolveExternalAuthHandoffUrls>
    try {
      resolved = resolveExternalAuthHandoffUrls({
        currentUrl: effectiveCurrentUrl,
        authReferrerUrl: candidateReferrer,
      })
    } catch {
      return false
    }

    if (handoffTabCurrent && /^https?:\/\//iu.test(handoffTabCurrent) && !isRestrictedEmbeddedIdpUrl(handoffTabCurrent) && !isSearchEngineResultUrl(handoffTabCurrent)) {
      try {
        const currentHost = new URL(handoffTabCurrent).hostname.toLowerCase()
        if (currentHost !== resolved.targetHost) extraRelatedHosts.add(currentHost)
      } catch { /* ignore */ }
    }
    if (handoffTab.authBrokerHosts) {
      for (const host of handoffTab.authBrokerHosts) {
        if (host !== resolved.targetHost) extraRelatedHosts.add(host)
      }
    }
    extraRelatedHosts.delete(resolved.targetHost)

    if (this.activeExternalAuthTabId) {
      if (closeBouncePopup && this.isOwned(tab)) {
        queueMicrotask(() => {
          if (this.isOwned(tab)) this.closeTab(tab.state.id)
        })
      }
      return true
    }

    if (closeBouncePopup) {
      this.selectTab(handoffTab.state.id)
      queueMicrotask(() => {
        if (this.isOwned(tab)) this.closeTab(tab.state.id)
      })
    } else if (isOAuthBounceUrl(handoffTab.addressUrl)) {
      queueMicrotask(() => {
        const contents = handoffTab.view?.webContents
        if (
          this.isOwned(handoffTab)
          && isOAuthBounceUrl(handoffTab.addressUrl)
          && contents
          && !contents.isDestroyed()
          && contents.navigationHistory.canGoBack()
        ) {
          contents.navigationHistory.goBack()
        }
      })
    }

    void this.runExternalAuthHandoff(handoffTab.state.id, {
      provider,
      ...(useTargetIdpAsCurrent ? { currentUrl: effectiveCurrentUrl } : {}),
      authReferrerUrl: candidateReferrer,
      ...(extraRelatedHosts.size > 0 ? { relatedHosts: [...extraRelatedHosts] } : {}),
    }).catch(() => {})
    return true
  }

  private ensureOwner(): BrowserWindow {
    const win = this.windowGetter()
    if (!win || win.isDestroyed()) throw new Error('browser_workbench_window_unavailable')
    if (this.ownerWindow !== win) {
      if (this.ownerWindow) this.releaseOwner()
      this.ownerWindow = win
      this.ownerWindowFocused = typeof win.isFocused === 'function' ? win.isFocused() : true
      void this.browserExtensions?.resume().catch(error => console.error('[browser-extensions] Resume failed:', error))
      this.detachEnabled = this.availability.subscribeEnabled?.(() => {
        if (!this.isEnabled()) {
          this.browserExtensions?.suspend()
          this.viewportVisible = false
          this.nativeDownloads?.cancelActive()
          for (const tab of this.tabs.values()) { void this.stopInspection(tab); void this.stopAutomation(tab.state.id); void tab.privateMonitor?.close().catch(() => {}); tab.privateMonitor = undefined; tab.mobileEmulationLease = null; tab.mobileEmulationEpoch = (tab.mobileEmulationEpoch ?? 0) + 1; tab.debugger?.dispose('browser_module_disabled'); tab.debugger = null }
          for (const download of this.downloads) download.abort(new Error('browser_module_disabled'))
        } else { void this.browserExtensions?.resume().catch(error => console.error('[browser-extensions] Resume failed:', error)); for (const tab of this.tabs.values()) if (tab.view && this.isOwned(tab)) { this.monitorPrivateForms(tab, tab.view); void tab.privateMonitor?.install().catch(() => {}) } }
        this.applyVisibility()
        this.publish()
      }) ?? null
      this.detachOverlaySettings = onBrowserControlOverlaySettingsChanged(() => {
        this.syncActivePointerOverlays()
      })
      const onHostContentsFocus = () => {
        if (this.ownerWindowFocused) {
          this.embeddedWebContentsFocused = false
          this.restoreEmbeddedFocusOnWindowFocus = false
        }
      }
      const onWindowBlur = () => {
        this.ownerWindowFocused = false
        this.restoreEmbeddedFocusOnWindowFocus = this.embeddedWebContentsFocused || this.overlayClaimedEmbeddedFocus
      }
      const onWindowFocus = () => {
        this.ownerWindowFocused = true
        if (this.restoreEmbeddedFocusOnWindowFocus) {
          this.restoreEmbeddedFocusOnWindowFocus = false
          this.restoreActiveEmbeddedFocus()
        }
      }
      if (typeof win.on === 'function') {
        win.on('blur', onWindowBlur)
        win.on('focus', onWindowFocus)
      }
      if (typeof win.webContents?.on === 'function') {
        win.webContents.on('focus', onHostContentsFocus)
      }
      const release = () => { if (this.ownerWindow === win) this.releaseOwner() }
      win.once('closed', release)
      this.detachWindow = () => {
        if (win.isDestroyed()) return
        if (typeof win.off === 'function') {
          win.off('closed', release)
          win.off('blur', onWindowBlur)
          win.off('focus', onWindowFocus)
        }
        try {
          if (win.webContents && !win.webContents.isDestroyed?.() && typeof win.webContents.off === 'function') {
            win.webContents.off('focus', onHostContentsFocus)
          }
        } catch {
          // Ignore teardown races when BrowserWindow.webContents is already destroyed.
        }
      }
    }
    return win
  }

  private releaseOwner(): void {
    this.historyStore?.flushSync()
    this.browserExtensions?.suspend()
    this.nativeDownloads?.cancelActive()
    for (const download of this.downloads) download.abort(new Error('browser_owner_closed'))
    const tabs = [...this.tabs.values()]
    const owner = this.ownerWindow
    this.tabs.clear()
    this.userWaitCountBySession.clear()
    this.presentations.close()
    this.activeTabId = null
    this.detachWindow?.()
    this.detachWindow = null
    this.detachEnabled?.()
    this.detachEnabled = null
    this.detachOverlaySettings?.()
    this.detachOverlaySettings = null
    this.ownerWindow = null
    this.viewportVisible = false
    this.embeddedWebContentsFocused = false
    this.overlayClaimedEmbeddedFocus = false
    this.restoreEmbeddedFocusOnWindowFocus = false
    this.ownerWindowFocused = false
    this.pendingFocusTabId = null
    this.lastKnownViewportBounds = null
    for (const tab of tabs) this.destroyView(tab, owner)
    try { this.publish() }
    catch (error) { console.error('[browser-workbench] Could not publish closed-window state:', error) }
  }

  private isInteractivePromptAllowed(): boolean {
    if (this.availability.allowInteractivePermissionPrompts !== undefined) {
      return this.availability.allowInteractivePermissionPrompts
    }
    return !process.env.VITEST && process.env.NODE_ENV !== 'test' && !process.env.CI
  }

  private isUnattendedAutomationTab(tab: BrowserTab): boolean {
    if (tab.automation?.isBusy()) return true
    const phase = tab.state.control?.phase
    return phase === 'running' || phase === 'waiting' || phase === 'pausing'
  }

  private confirmExternalAppLaunch(tab: BrowserTab, external: { protocol: string; url: string }): void {
    if (this.isUnattendedAutomationTab(tab) || this.externalProtocolPromptOpen) return
    const win = this.windowGetter()
    if (!win || win.isDestroyed() || typeof dialog?.showMessageBox !== 'function') return
    const truncatedUrl = external.url.length > 240 ? `${external.url.slice(0, 240)}…` : external.url
    const english = typeof app?.getLocale === 'function' && app.getLocale().startsWith('en')
    this.externalProtocolPromptOpen = true
    const restoreEmbedded = this.embeddedWebContentsFocused
    let openedExternal = false
    void Promise.resolve(dialog.showMessageBox(win, {
      type: 'question',
      title: english ? 'Open external application' : '打开外部应用',
      message: english
        ? `Open link with external app (${external.protocol})?`
        : `是否允许打开外部应用（${external.protocol}）？`,
      detail: truncatedUrl,
      buttons: english ? ['Cancel', 'Open'] : ['取消', '打开'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })).then((result) => {
      if (result?.response === 1 && this.isEnabled() && this.isOwned(tab) && !win.isDestroyed()) {
        openedExternal = true
        void shell.openExternal(external.url).catch(() => undefined)
      }
    }).catch(() => undefined).finally(() => {
      this.externalProtocolPromptOpen = false
      if (!openedExternal && !win.isDestroyed()) {
        win.focus()
        if (restoreEmbedded) this.restoreActiveEmbeddedFocus()
      }
    })
  }

  private configurePartition(): Electron.Session {
    if (this.configuredPartition) return this.configuredPartition
    const browserSession = electronSession.fromPartition(BROWSER_PARTITION, { cache: true })
    if (typeof app?.userAgentFallback === 'string' && app.userAgentFallback) {
      app.userAgentFallback = sanitizeBrowserUserAgent(app.userAgentFallback)
    }
    const userAgent = sanitizeBrowserUserAgent(browserSession.getUserAgent())
    browserSession.setUserAgent(userAgent)
    const isAllowedBrowserWebPermission = (permission: string, origin?: string, capabilityCheck = false): boolean => {
      if (!origin) return false
      try {
        const parsed = new URL(origin)
        if (!['http:', 'https:'].includes(parsed.protocol) || !this.websiteAllowed(parsed.origin)) return false
        if (['clipboard-sanitized-write', 'fullscreen', 'storage-access', 'top-level-storage-access'].includes(permission)) return true
        const secure = parsed.protocol === 'https:' || parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
        return secure && (['identity-credentials-get', 'publickey-credentials-get', 'publickey-credentials-create', 'mediaKeySystem'].includes(permission)
          || capabilityCheck && permission === 'hid')
      } catch { return false }
    }
    const resolveInteractiveHttpsOrigin = (origin?: string): string | null => {
      if (!origin) return null
      try {
        const parsed = new URL(origin)
        if (parsed.protocol !== 'https:' || !parsed.origin || parsed.origin === 'null' || parsed.username || parsed.password) {
          return null
        }
        return this.websiteAllowed(parsed.origin) ? parsed.origin : null
      } catch {
        return null
      }
    }
    browserSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
      if (isAllowedBrowserWebPermission(permission, details?.requestingUrl)) {
        callback(true)
        return
      }
      if (!INTERACTIVE_HTTPS_PERMISSIONS.has(permission)) {
        callback(false)
        return
      }
      const origin = resolveInteractiveHttpsOrigin(details?.requestingUrl)
      if (!origin) {
        callback(false)
        return
      }
      const grantKey = `${origin}::${permission}`
      if (this.sessionPermissionGrants.has(grantKey)) {
        callback(this.sessionPermissionGrants.get(grantKey) === true)
        return
      }
      const win = this.windowGetter()
      if (!this.isInteractivePromptAllowed() || !win || win.isDestroyed() || typeof dialog?.showMessageBox !== 'function') {
        callback(false)
        return
      }
      const existingPrompt = this.pendingPermissionPrompts.get(grantKey)
      if (existingPrompt) {
        void existingPrompt.then(callback, () => callback(false))
        return
      }
      const promptPromise = new Promise<boolean>((resolve) => {
        const run = async () => {
          if (this.sessionPermissionGrants.has(grantKey)) {
            resolve(this.sessionPermissionGrants.get(grantKey) === true)
            return
          }
          const currentWin = this.windowGetter()
          if (!currentWin || currentWin.isDestroyed()) {
            resolve(false)
            return
          }
          const english = typeof app?.getLocale === 'function' && app.getLocale().startsWith('en')
          const permissionLabel = describeInteractivePermission(permission, english)
          const restoreEmbedded = this.embeddedWebContentsFocused
          const choice = await dialog.showMessageBox(currentWin, {
            type: 'question',
            title: english ? 'Site permission request' : '网站权限请求',
            message: english
              ? `Allow ${origin} to access ${permissionLabel}?`
              : `是否允许 ${origin} 使用${permissionLabel}？`,
            detail: english
              ? 'This choice applies only to the current browsing session.'
              : '该选择仅在本次会话期间有效。',
            buttons: english ? ['Deny', 'Allow for this session'] : ['拒绝', '允许本次会话'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          })
          const allowed = !currentWin.isDestroyed() && choice?.response === 1
          this.sessionPermissionGrants.set(grantKey, allowed)
          if (!currentWin.isDestroyed()) {
            currentWin.focus()
            if (restoreEmbedded) this.restoreActiveEmbeddedFocus()
          }
          resolve(allowed)
        }
        this.permissionPromptQueue = this.permissionPromptQueue
          .catch(() => {})
          .then(() => run().catch(() => { resolve(false) }))
      }).finally(() => {
        this.pendingPermissionPrompts.delete(grantKey)
      })
      this.pendingPermissionPrompts.set(grantKey, promptPromise)
      void promptPromise.then(callback, () => callback(false))
    })
    browserSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) => {
      if (isAllowedBrowserWebPermission(permission, requestingOrigin, true)) return true
      if (INTERACTIVE_HTTPS_PERMISSIONS.has(permission)) {
        const origin = resolveInteractiveHttpsOrigin(requestingOrigin)
        if (origin && this.sessionPermissionGrants.get(`${origin}::${permission}`) === true) {
          return true
        }
      }
      return false
    })
    browserSession.on('select-webauthn-account', (_event, details, callback) => {
      const frame = details.frame, owner = this.windowGetter()
      const ownsFrame = () => {
        if (!frame || frame.isDestroyed() || frame.detached || !frame.top) return false
        const sourceTab = [...this.tabs.values()].find(item => {
          const contents = item.view?.webContents
          return contents && !contents.isDestroyed() && contents.mainFrame === frame.top
        })
        const active = this.resolveTab()
        if (!sourceTab || !active) return false
        if (!sourceTab.view?.webContents || sourceTab.view.webContents.isDestroyed()) return false
        if (!active.view?.webContents || active.view.webContents.isDestroyed()) return false
        const visitedFromSource = new Set<string>()
        let cursor: BrowserTab | undefined = sourceTab
        while (cursor && cursor.view?.webContents && !cursor.view.webContents.isDestroyed()) {
          if (cursor === active) return true
          if (visitedFromSource.has(cursor.state.id)) break
          visitedFromSource.add(cursor.state.id)
          cursor = cursor.state.openerTabId ? this.tabs.get(cursor.state.openerTabId) : undefined
        }
        const visitedFromActive = new Set<string>()
        cursor = active
        while (cursor && cursor.view?.webContents && !cursor.view.webContents.isDestroyed()) {
          if (cursor === sourceTab) return true
          if (visitedFromActive.has(cursor.state.id)) break
          visitedFromActive.add(cursor.state.id)
          cursor = cursor.state.openerTabId ? this.tabs.get(cursor.state.openerTabId) : undefined
        }
        return false
      }
      const chooseAccount = async () => {
        if (!owner || owner.isDestroyed() || !ownsFrame() || !details.accounts.length) return
        const english = app.getLocale().startsWith('en')
        const buttons = details.accounts.map((account, index) => account.displayName || account.name || `${english ? 'Account' : '账号'} ${index + 1}`)
        const cancelId = buttons.push(english ? 'Cancel' : '取消') - 1
        const restoreEmbedded = this.embeddedWebContentsFocused
        owner.focus()
        const { response } = await dialog.showMessageBox(owner, { type: 'question', message: english ? 'Choose a passkey' : '选择通行密钥', detail: details.relyingPartyId, buttons, cancelId, noLink: true })
        if (!owner.isDestroyed()) {
          owner.focus()
          if (restoreEmbedded) this.restoreActiveEmbeddedFocus()
        }
        return !owner.isDestroyed() && ownsFrame() ? details.accounts[response]?.credentialId : undefined
      }
      void chooseAccount().then(callback, () => callback())
    })
    browserSession.webRequest.onBeforeRequest({ urls: ['<all_urls>', 'chrome-extension://*/*'] }, (details, callback) => {
      const allowed = (url: string) => {
        try { return this.requestAllowed({ ...details, url }) } catch { return false }
      }
      if (!allowed(details.url)) return callback({ cancel: true })
      const network = this.browserExtensions?.runtime?.network
      if (!network || !/^(?:https?|wss?|chrome-extension):/u.test(details.url)) return callback({ cancel: false })
      // Extension rules can narrow access. A redirect can never grant a
      // destination forbidden by the current Host policy.
      void network.before(details).then(result => {
        if (!allowed(details.url) || result.redirectURL && !allowed(result.redirectURL)) callback({ cancel: true })
        else callback(result)
      }, () => callback({ cancel: true }))
    })
    browserSession.on('will-download', (event, item, contents) => {
      if (this.isEnabled() && this.browserExtensions?.runtime?.receiveDownload(item, contents)) return
      const tab = [...this.tabs.values()].find((candidate) => candidate.view?.webContents === contents)
      if (!tab || !this.isEnabled()) { event.preventDefault(); item.cancel(); return }
      try { const preferences = this.preferences().downloads(); this.downloadStore().add(item, { tabId: tab.state.id, sessionId: tab.state.sessionId }, { directory: preferences.downloadDirectory ?? app.getPath('downloads'), ask: preferences.askBeforeDownload === true }) }
      catch (error) { event.preventDefault(); item.cancel(); this.update(tab, { lastError: String(error) }) }
    })
    this.configuredPartition = browserSession
    if (browserSession.extensions && fs.existsSync(this.availability.extensionPreload ?? path.join(__dirname, 'browser-extension-preload.js'))) {
      const extensions = this.ensureExtensions()
      this.partitionReady = extensions.ready
    } else if (!this.preferences().retainSession()) this.partitionReady = this.clearBrowsingData()
    return browserSession
  }
  private requestAllowed(details: Electron.OnBeforeRequestListenerDetails) {
    if (!this.isEnabled() || !this.ownerWindow || this.ownerWindow.isDestroyed()) return false
    const url = new URL(details.url)
    if (url.username || url.password) return false
    const origin = resolveHttpPolicyOrigin(url)
    if (origin !== null) return this.websiteAllowed(origin)
    if (url.protocol === 'data:' || url.protocol === 'blob:') return details.resourceType !== 'mainFrame'
    if (url.protocol === 'file:') {
      if (this.browserExtensions?.permitsFileOrigin(details.initiatorOrigin)) return true
      const directory = details.webContentsId === undefined ? undefined : this.localDirectories.get(details.webContentsId)
      return !!directory && this.localPathAllowed(details.url, directory)
    }
    if (isPdfViewerRequest(url, details)) return details.webContentsId !== undefined
      && [...this.tabs.values()].some(tab => tab.view?.webContents.id === details.webContentsId)
    return this.browserExtensions?.permitsUrl(details.url, details.webContentsId) === true
  }

  private newTab(input: BrowserWorkbenchCreateTabRequest, activate = true): BrowserTab {
    this.ensureOwner()
    const tab: BrowserTab = {
      state: { id: randomUUID(), loading: false, zoomFactor: 1, sessionId: identifier(input.sessionId), workspaceId: identifier(input.workspaceId), url: null, title: null, canGoBack: false, canGoForward: false, lastError: null, authReferrerUrl: null, updatedAt: Date.now() },
      view: null, navigationEpoch: 0, openRequestEpoch: 0, inspector: null, debugger: null, automation: null, automationClosing: Promise.resolve(), reviewMode: 'browse', capture: null, capturePageKey: null, selectedAnnotationId: null, reviewError: null, detach: () => {},
    }
    this.tabs.set(tab.state.id, tab)
    if (activate) {
      this.browserExtensions?.runtime?.closePopup()
      this.activeTabId = tab.state.id
    }
    this.applyVisibility()
    this.publish()
    return tab
  }

  private resolveTab(tabId?: string): BrowserTab | null {
    const id = tabId ?? this.activeTabId
    const tab = id ? this.tabs.get(id) : undefined
    if (tabId && !tab) throw new Error('browser_tab_not_found')
    return tab ?? null
  }

  private ensureView(tab: BrowserTab, popupOptions?: BrowserWindowConstructorOptions): WebContentsView {
    const win = this.ensureOwner()
    if (!this.isOwned(tab)) throw new Error('browser_tab_closed')
    if (tab.view && !tab.view.webContents.isDestroyed()) return tab.view
    const partition = this.configurePartition()
    const popupContents = (popupOptions as { webContents?: WebContents } | undefined)?.webContents
    const view = new WebContentsView({ ...(popupContents ? { webContents: popupContents } : {}), webPreferences: { ...popupOptions?.webPreferences, partition: BROWSER_PARTITION, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true, sandbox: true, ...(this.browserExtensions ? { preload: this.availability.extensionPreload ?? path.join(__dirname, 'browser-extension-preload.js') } : {}) } })
    const contents = view.webContents
    contents.setWebRTCIPHandlingPolicy('default_public_interface_only')
    contents.setUserAgent(partition.getUserAgent())
    tab.view = view
    contents.on('focus', () => {
      if (!this.isOwned(tab, view)) return
      this.embeddedWebContentsFocused = true
      this.overlayClaimedEmbeddedFocus = false
      this.restoreEmbeddedFocusOnWindowFocus = false
    })
    this.browserExtensions?.runtime?.addTab(contents)
    this.monitorPrivateForms(tab, view)
    contents.on('before-input-event', (event, input) => {
      if (!this.isEnabled() || !this.isOwned(tab, view)) return
      if ((tab.syntheticKeyDepth ?? 0) > 0) return
      if (!this.isTabInputShieldActive(tab)) {
        if (app.isPackaged === false && input.type === 'keyDown') {
          const key = typeof input.key === 'string' ? input.key : ''
          const isF12 = key === 'F12' && !input.control && !input.alt && !input.shift && !input.meta
          const isDevToolsChord = key.toLowerCase() === 'i' && (
            process.platform === 'darwin'
              ? Boolean(input.meta && input.alt && !input.control && !input.shift)
              : Boolean(input.control && input.shift && !input.alt && !input.meta)
          )
          if (isF12 || isDevToolsChord) {
            event.preventDefault()
            if (contents.isDevToolsOpened()) {
              contents.closeDevTools()
            } else {
              void this.openDevTools({ tabId: tab.state.id, mode: 'detach' }).catch(() => undefined)
            }
            return
          }
        }
        if (this.browserExtensions?.runtime?.handleInput(contents, input)) event.preventDefault()
        return
      }
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault()
        void this.controlPage(tab.state.id, 'pause').catch(() => {})
        return
      }
      event.preventDefault()
      if (input.type === 'keyDown') {
        void tab.pointerOverlay?.notifyBlockedInput()
      }
    })
    contents.on('context-menu', (event, parameters) => {
      if (!this.isEnabled() || !this.isOwned(tab, view)) return
      if (this.isTabInputShieldActive(tab)) {
        event.preventDefault()
        void tab.pointerOverlay?.notifyBlockedInput()
        return
      }
      tab.contextPoint = { x: parameters.x, y: parameters.y, revision: tab.navigationEpoch }
      if (!this.contextMenuListeners.size) return
      event.preventDefault()
      const actions = new Map<string, () => void>()
      const projectMenu = (items: Electron.MenuItem[], parentEnabled = true): BrowserExtensionContextMenuItem[] => items.filter(item => item.visible).map(item => {
        const id = randomUUID(), enabled = parentEnabled && item.enabled
        if (enabled && !item.submenu && item.type !== 'separator') actions.set(id, () => item.click(item, this.ownerWindow, { triggeredByAccelerator: false }))
        return { id, label: item.label, type: item.type === 'checkbox' || item.type === 'radio' || item.type === 'separator' ? item.type : 'normal', enabled, checked: item.checked, ...(item.submenu ? { children: projectMenu(item.submenu.items, enabled) } : {}) }
      })
      const extensionItems = projectMenu(this.browserExtensions?.runtime?.getContextMenuItems(contents, parameters) ?? [])
      tab.contextMenuActions = actions
      tab.contextImage = undefined; tab.contextElement = undefined
      const point = tab.contextPoint
      const assertCurrent = () => { if (!this.isOwned(tab, view) || tab.contextPoint !== point || tab.navigationEpoch !== point.revision) throw new Error('browser_capture_page_changed') }
      const inspector = new BrowserPageInspector(contents, this.debuggerFor(tab), { assertCurrent, viewportScale: () => this.emulationScale(tab), picked: async () => {}, region: async () => {}, cancelled: () => {}, failed: () => {} })
      void Promise.all([contents.capturePage(), inspector.capturePoint(point)]).then(([image, element]) => {
        if (!this.isOwned(tab, view) || tab.contextPoint !== point || tab.navigationEpoch !== point.revision) return
        tab.contextImage = image.isEmpty() ? undefined : image
        tab.contextElement = element
        for (const listener of this.contextMenuListeners) listener({ tabId: tab.state.id, x: parameters.x, y: parameters.y, selection: Boolean(parameters.selectionText), extensionItems })
      }).catch(() => { if (this.isOwned(tab, view) && tab.contextPoint === point) { tab.contextElement = undefined; for (const listener of this.contextMenuListeners) listener({ tabId: tab.state.id, x: parameters.x, y: parameters.y, selection: Boolean(parameters.selectionText), extensionItems }) } }).finally(() => { void inspector.dispose() })
    })
    view.setBackgroundColor('#ffffff')
    const [width, height] = win.getContentSize()
    view.setVisible(false)
    view.webContents.setWindowOpenHandler((details) => {
      if (!this.isEnabled() || !this.isOwned(tab, view)) return { action: 'deny' }
      if (!this.navigationAllowed(tab, details.url)) {
        const external = parseSafeExternalAppProtocol(details.url)
        if (external) this.confirmExternalAppLaunch(tab, external)
        return { action: 'deny' }
      }
      if (this.tryAutoInterceptRestrictedAuth(tab, details.url, details.referrer?.url)) {
        return { action: 'deny' }
      }
      return {
        action: 'allow', outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences: { partition: BROWSER_PARTITION, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true, sandbox: true, ...(this.browserExtensions ? { preload: this.availability.extensionPreload ?? path.join(__dirname, 'browser-extension-preload.js') } : {}) } },
        createWindow: (options) => {
          this.assertEnabled()
          if (!this.isOwned(tab, view)) throw new Error('browser_popup_opener_closed')
          const controlled = tab.state.control && ['running', 'waiting', 'pausing'].includes(tab.state.control.phase)
          const activate = !controlled && details.disposition !== 'background-tab'
          const popup = this.newTab({ sessionId: tab.state.sessionId, workspaceId: tab.state.workspaceId }, activate)
          popup.state.openerTabId = tab.state.id
          const openerUrlForPopup = tab.authOriginUrl ?? tab.lastNonBounceUrl ?? tab.addressUrl ?? tab.state.url
          popup.popupBounceEligible = !details.url
            || details.url === 'about:blank'
            || isOAuthBounceUrl(details.url)
            || isAuthBrokerUrl(details.url)
            || isRestrictedEmbeddedIdpUrl(details.url)
            || (() => {
              if (!openerUrlForPopup) return false
              try {
                return resolveRegistrableSiteDomain(new URL(details.url).hostname)
                  === resolveRegistrableSiteDomain(new URL(openerUrlForPopup).hostname)
              } catch {
                return false
              }
            })()
          popup.controlledPrivateLogin = tab.controlledPrivateLogin
          popup.privateAutofill = tab.privateAutofill
          popup.state.privatePage = tab.privateAutofill
          popup.localDirectory = tab.localDirectory
          const child = this.ensureView(popup, options)
          this.browserExtensions?.runtime?.createdNavigationTarget(contents, child.webContents, details.url, details.referrer?.url ?? '')
          if (popup.localDirectory) this.localDirectories.set(child.webContents.id, popup.localDirectory)
          const authReferrerUrl = this.resolveAuthReferrerForNavigation(
            popup,
            details.url,
            null,
            details.referrer?.url || tab.addressUrl || tab.state.url,
          )
          if (activate) {
            this.activeTabId = popup.state.id
            this.browserExtensions?.runtime?.selectTab(child.webContents)
            this.applyPageZoom(popup, true)
          }
          this.update(popup, { url: details.url, openerTabId: tab.state.id, authReferrerUrl })
          this.applyVisibility()
          if (activate) {
            this.publishReview(popup)
            if (typeof child.getVisible === 'function' && child.getVisible() && typeof child.webContents.focus === 'function') {
              child.webContents.focus()
            }
          }
          // Background tabs can arrive without pre-created WebContents in Electron.
          if (!(options as { webContents?: WebContents }).webContents) void child.webContents.loadURL(details.url).catch((error: unknown) => this.update(popup, { lastError: String(error) }))
          return child.webContents
        },
      }
    })
    const update = (changes: Partial<Omit<BrowserWorkbenchTabState, 'id'>>) => {
      if (!this.isOwned(tab, view)) return
      try { this.update(tab, changes) }
      catch (error) { console.error('[browser-workbench] Could not publish page state:', error) }
    }
    const guardNavigation = (event: { preventDefault: () => void }, url: string, reason: string, pdfViewerFrame = false): boolean => {
      try {
        const enabled = this.isEnabled()
        if (!enabled || (!pdfViewerFrame && !this.navigationAllowed(tab, url))) {
          event.preventDefault()
          update({ lastError: enabled ? reason : 'browser_module_disabled' })
          return false
        }
        return true
      } catch (error) {
        event.preventDefault()
        console.error('[browser-workbench] Module state is unavailable:', error)
        return false
      }
    }
    view.webContents.on('will-navigate', (event, url, isInPlace, isMainFrame) => {
      if (this.isEnabled() && this.isOwned(tab, view)) {
        const external = parseSafeExternalAppProtocol(url)
        if (external) {
          event.preventDefault()
          this.confirmExternalAppLaunch(tab, external)
          return
        }
      }
      if (!guardNavigation(event, url, 'browser_navigation_scheme_blocked')) return
      const inPlace = (event as { isInPlace?: boolean }).isInPlace ?? isInPlace
      const mainFrame = (event as { isMainFrame?: boolean }).isMainFrame ?? isMainFrame
      if (!inPlace && mainFrame !== false && this.tryAutoInterceptRestrictedAuth(tab, url)) {
        event.preventDefault()
      }
    })
    view.webContents.on('will-redirect', (event, url, isInPlace, isMainFrame) => {
      if (!guardNavigation(event, url, 'browser_redirect_scheme_blocked')) return
      const inPlace = (event as { isInPlace?: boolean }).isInPlace ?? isInPlace
      const mainFrame = (event as { isMainFrame?: boolean }).isMainFrame ?? isMainFrame
      if (!inPlace && mainFrame !== false) {
        if (this.tryAutoInterceptRestrictedAuth(tab, url)) {
          event.preventDefault()
          return
        }
        this.recordAuthBrokerHop(tab, tab.addressUrl ?? tab.state.url, url)
      }
    })
    view.webContents.on('will-frame-navigate', (event) => {
      if (event.isMainFrame || /^about:(?:blank|srcdoc)(?:[?#]|$)/iu.test(event.url)) return
      if (event.url.startsWith('blob:')) {
        const blobInnerUrl = event.url.slice('blob:'.length)
        if (this.isEnabled() && this.navigationAllowed(tab, blobInnerUrl)) return
      }
      const pdfViewerFrame = event.url.startsWith(`${CHROMIUM_PDF_VIEWER_ORIGIN}/`) && event.initiator?.origin === CHROMIUM_PDF_VIEWER_ORIGIN
      try {
        const enabled = this.isEnabled()
        if (!enabled) {
          event.preventDefault()
          update({ lastError: 'browser_module_disabled' })
          return
        }
        // Block disallowed subframe navigations (e.g. site desktop-app scheme probes)
        // without polluting the healthy main tab's lastError state.
        if (!pdfViewerFrame && !this.navigationAllowed(tab, event.url)) {
          event.preventDefault()
        }
      } catch (error) {
        event.preventDefault()
        console.error('[browser-workbench] Module state is unavailable:', error)
      }
    })
    view.webContents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
      if (isMainFrame === false || !this.isOwned(tab, view)) return
      tab.navigationEpoch += 1
      this.discardInputWindow(tab)
      if (!inPlace) { this.clearPageLayoutTimer(tab); tab.pageLayout = undefined; this.applyPageZoom(tab) }
      if (!inPlace) tab.iconRequest = (tab.iconRequest ?? 0) + 1
      // Retain the physical cursor's viewport position across documents, while
      // invalidating every input target through the separate navigation epoch.
      if (!inPlace) { const overlay = tab.pointerOverlay; tab.pointerOverlay = undefined; void overlay?.close() }
      const pointer = tab.state.pointer ? { ...tab.state.pointer, documentRevision: tab.navigationEpoch,
        sequence: tab.pointerSequence = (tab.pointerSequence ?? 0) + 1, action: 'move' as const } : undefined
      update({ documentRevision: tab.navigationEpoch, pointer, ...(!inPlace ? { faviconUrl: undefined } : {}) })
      if (pointer && inPlace) void tab.pointerOverlay?.show(pointer)
      this.stopInspection(tab)
      tab.automation?.documentChanged()
      tab.selectedAnnotationId = null
      this.publishReview(tab)
    })
    view.webContents.on('did-start-loading', () => update({ loading: true, lastError: null }))
    view.webContents.on('did-stop-loading', () => update({ loading: false }))
    view.webContents.on('dom-ready', () => { if (this.isOwned(tab, view)) { this.restoreControlPointer(tab); this.monitorPrivateForms(tab, view); void tab.privateMonitor?.install().catch(() => {}) } })
    view.webContents.on('did-frame-finish-load', (_event, isMainFrame) => {
      if (!isMainFrame && this.isOwned(tab, view)) for (const listener of this.privateFormTransitionListeners) listener({ engine: 'embedded', tabId: tab.state.id })
    })
    view.webContents.on('did-finish-load', () => {
      if (!this.isOwned(tab, view) || contents.isDestroyed()) return
      // Chromium may share native zoom by origin. Reapply only the selected tab's stored zoom.
      this.applyEmulation(tab)
      void tab.privateMonitor?.install().catch(() => {})
      if (this.activeTabId === tab.state.id) this.applyPageZoom(tab, true)
      this.refreshPageLayout(tab, true)
      for (const listener of this.formUiListeners) listener({ type: 'forms', tabId: tab.state.id })
      for (const listener of this.privateFormTransitionListeners) listener({ engine: 'embedded', tabId: tab.state.id })
    })
    view.webContents.on('page-title-updated', (_event, value) => {
      update({ title: value })
      if (tab.historyId && !tab.privateAutofill) { try { if (this.history().title(tab.historyId, value === tab.addressUrl ? tab.state.url ?? '' : title(value) ?? '')) this.publishLibrary() } catch (error) { update({ lastError: `浏览历史未保存：${String(error)}` }) } }
    })
    view.webContents.on('page-favicon-updated', (_event, urls: string[]) => {
      const candidates = urls.filter(value => this.navigationAllowed(tab, value)), iconRequest = tab.iconRequest = (tab.iconRequest ?? 0) + 1
      void (async () => {
        for (const url of candidates) {
          const faviconUrl = await readBrowserFavicon(url, (input, options) => contents.session.fetch(input instanceof URL ? input.href : input, options))
          if (!this.isOwned(tab, view) || contents.isDestroyed() || tab.iconRequest !== iconRequest) return
          if (faviconUrl) {
            update({ faviconUrl })
            if (!tab.privateAutofill) {
              try {
                let changed = false
                if (tab.historyId && this.history().favicon(tab.historyId, faviconUrl)) changed = true
                const parsed = tab.state.url ? URL.parse(tab.state.url) : null
                if (parsed && !isLoopbackHostname(parsed.hostname) && this.history().faviconForHost(parsed.hostname, faviconUrl)) changed = true
                if (changed) this.publishLibrary()
              } catch {
                // Ignore non-critical history favicon update errors
              }
            }
            return
          }
        }
      })()
    })
    view.webContents.on('did-navigate', (_event, url) => {
      try { if (tab.draftLogin && new URL(url).origin !== tab.draftLogin.origin) tab.draftLogin = undefined } catch { tab.draftLogin = undefined }
      if (!this.isOwned(tab, view)) return
      tab.formFrame = undefined; tab.observedFrames?.clear(); tab.translationApplied = false
      if (!tab.controlledPrivateLogin) tab.privateAutofill = false
      update({ url, lastError: null, privatePage: Boolean(tab.privateAutofill) }); this.recordHistory(tab, url); this.publishReview(tab)
      for (const listener of this.privateFormTransitionListeners) listener({ engine: 'embedded', tabId: tab.state.id })
    })
    view.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame !== false) {
        update({ url, lastError: null }); this.recordHistory(tab, url); this.publishReview(tab)
        for (const listener of this.formUiListeners) listener({ type: 'forms', tabId: tab.state.id })
        for (const listener of this.privateFormTransitionListeners) listener({ engine: 'embedded', tabId: tab.state.id })
      }
    })
    view.webContents.on('did-fail-load', (_event, errorCode, description, url, isMainFrame) => { if (isMainFrame && errorCode !== -3) update({ loading: false, url, lastError: description || 'browser_load_failed' }) })
    view.webContents.on('render-process-gone', (_event, details) => {
      if (!this.isOwned(tab, view)) return
      void this.stopInspection(tab)
      void this.stopAutomation(tab.state.id)
      void tab.privateMonitor?.close().catch(() => {}); tab.privateMonitor = undefined
      tab.mobileEmulationLease = null; tab.mobileEmulationEpoch = (tab.mobileEmulationEpoch ?? 0) + 1
      tab.debugger?.dispose('browser_renderer_gone'); tab.debugger = null
      update({ loading: false, lastError: `browser_renderer_${details.reason}` })
    })
    view.webContents.on('zoom-changed', (event, direction) => {
      event.preventDefault()
      try { if (this.isEnabled() && this.isOwned(tab, view)) this.setZoomFactor(direction === 'in' ? tab.state.zoomFactor * ZOOM_STEP : tab.state.zoomFactor / ZOOM_STEP, tab.state.id) }
      catch (error) { console.error('[browser-workbench] Could not update page zoom:', error) }
    })
    const destroyed = () => {
      if (!this.isOwned(tab, view)) return
      try { this.closeTab(tab.state.id) }
      catch (error) { console.error('[browser-workbench] Could not publish destroyed-tab state:', error) }
    }
    view.webContents.once('destroyed', destroyed)
    tab.detach = () => contents.off('destroyed', destroyed)
    win.contentView.addChildView(view)
    view.setBounds({ ...this.viewportBounds, width: this.viewportBounds.width || width, height: this.viewportBounds.height || height })
    this.applyVisibility()
    return view
  }

  private monitorPrivateForms(tab: BrowserTab, view: WebContentsView) {
    let focusRevision = 0
    tab.privateMonitor ??= new BrowserPrivatePageMonitor(view.webContents, this.debuggerFor(tab), () => this.isOwned(tab, view) && this.isEnabled(), (event, frame) => {
      if (!this.isOwned(tab, view) || !this.isEnabled()) return
      const child = frame && frame !== view.webContents.mainFrame ? frame : undefined
      if (child && (event.type === 'field-focus' || event.type === 'private' || event.type === 'submitted' || event.type === 'forms-updated')) (tab.observedFrames ??= new Set()).add(child)
      if (event.type === 'field-focus') tab.formFrame = child
      const target: BrowserPageTarget = { engine: 'embedded', tabId: tab.state.id }
      if (event.type === 'private') {
        void this.protectAutofillPage(tab.state.id).catch(() => {})
        return
      }
      if (event.type === 'draft-username') {
        tab.draftLogin = { origin: event.origin, username: event.username }
        return
      }
      if (event.type === 'changed') {
        for (const listener of this.privateFormTransitionListeners) listener(target)
        return
      }
      if (event.type === 'forms-updated') {
        for (const listener of this.privateFormTransitionListeners) listener(target)
        for (const listener of this.formUiListeners) listener({ type: 'forms', tabId: tab.state.id })
        return
      }
      if (event.type === 'field-focus') {
        const focus = ++focusRevision, navigation = tab.navigationEpoch
        const publish = (offset: { x: number; y: number }) => {
          if (focus !== focusRevision || navigation !== tab.navigationEpoch || !this.isOwned(tab, view) || !this.isEnabled()) return
          const scale = view.webContents.getZoomFactor() || 1
          const rect = {
            x: Math.round((event.rect.x + offset.x) * scale),
            y: Math.round((event.rect.y + offset.y) * scale),
            width: Math.round(event.rect.width * scale),
            height: Math.round(event.rect.height * scale),
          }
          for (const listener of this.formUiListeners) {
            listener({
              type: 'autofill-anchor', tabId: tab.state.id, formId: event.formId, kind: event.kind,
              fieldName: event.fieldName, empty: event.empty, rect,
              ...(event.isNewPassword ? { isNewPassword: true } : {}),
              ...(event.explicit ? { explicit: true } : {}),
            })
          }
        }
        if (child) void this.frameOffset(view.webContents, child).then(publish).catch(() => {})
        else publish({ x: 0, y: 0 })
        return
      }
      const capture = event.capture
      if (capture.kind === 'account' && !capture.values.username && tab.draftLogin?.origin === capture.origin) {
        capture.values = { ...capture.values, username: tab.draftLogin.username }
      }
      if (capture.kind !== 'address') void this.protectAutofillPage(tab.state.id).catch(() => {})
      for (const listener of this.privateFormListeners) listener({ target, capture })
    }, Boolean(this.browserExtensions))
  }

  private destroyView(tab: BrowserTab, owner = this.ownerWindow): void {
    this.clearPageLayoutTimer(tab)
    this.clearExternalAuthTimer(tab.state.id)
    tab.pendingExternalAuthLocalStorage = undefined
    if (this.pendingFocusTabId === tab.state.id) this.pendingFocusTabId = null
    if (this.activeTabId === tab.state.id) this.embeddedWebContentsFocused = false
    tab.draftLogin = undefined
    void tab.privateMonitor?.close().catch(() => {}); tab.privateMonitor = undefined
    tab.navigationEpoch += 1
    tab.openRequestEpoch += 1
    this.stopInspection(tab)
    void tab.automation?.close()
    tab.automation = null
    tab.automationSurface?.release()
    this.discardInputWindow(tab)
    void tab.pointerOverlay?.close()
    tab.pointerOverlay = undefined
    tab.mobileEmulationLease = null
    tab.mobileEmulationEpoch = (tab.mobileEmulationEpoch ?? 0) + 1
    tab.debugger?.dispose('browser_tab_closed')
    tab.debugger = null
    const view = tab.view
    // Electron can clear WebContentsView.webContents before a destroyed callback finishes.
    const contents = view?.webContents
    if (contents && !contents.isDestroyed()) this.browserExtensions?.runtime?.removeTab(contents)
    if (contents) this.localDirectories.delete(contents.id)
    tab.view = null
    tab.detach()
    tab.detach = () => {}
    if (!view) return
    if (owner && !owner.isDestroyed()) owner.contentView.removeChildView(view)
    if (contents && !contents.isDestroyed()) contents.close()
  }

  private applyVisibility(): void {
    const enabled = this.isEnabled()
    this.browserExtensions?.runtime?.sidePanels.sync()
    for (const tab of this.tabs.values()) {
      const view = tab.view
      if (!view?.webContents || view.webContents.isDestroyed()) continue
      const visible = enabled && this.viewportVisible && tab.state.id === this.activeTabId && Boolean(tab.state.url)
      if (!visible) this.clearPageLayoutTimer(tab)
      if (visible) { if (!tab.automationSurface) view.setBounds(this.viewportBounds); this.applyPageZoom(tab) }
      this.applyEmulation(tab)
      if (tab.automationSurface) tab.automationSurface.present(visible)
      else view.setVisible(visible)
      if (visible) {
        if (this.pendingFocusTabId === tab.state.id) {
          this.pendingFocusTabId = null
          this.restoreActiveEmbeddedFocus()
        }
        this.refreshPageLayout(tab)
      }
    }
  }

  setBounds(bounds: BrowserWorkbenchBounds | null | undefined, options?: { focus?: boolean }): BrowserWorkbenchState {
    const previousVisible = this.getState().visible
    if (!bounds) {
      this.browserExtensions?.runtime?.closePopup()
      this.viewportVisible = false
      for (const tab of this.tabs.values()) {
        this.clearPageLayoutTimer(tab)
        this.stopInspection(tab)
      }
      // Presentation cleanup does not depend on reading module configuration.
      for (const tab of this.tabs.values()) if (tab.view?.webContents && !tab.view.webContents.isDestroyed()) {
        if (tab.automationSurface) tab.automationSurface.present(false)
        else tab.view.setVisible(false)
      }
      if (this.embeddedWebContentsFocused) {
        this.embeddedWebContentsFocused = false
        this.overlayClaimedEmbeddedFocus = true
        this.focusOwnerWebContents()
      }
      return this.getState().visible === previousVisible ? this.getState() : this.publish()
    }
    const win = this.ensureOwner()
    const [width, height] = win.getContentSize()
    const hostZoom = win.webContents.getZoomFactor()
    const visible = Boolean(bounds && finite(bounds.width) > 0 && finite(bounds.height) > 0)
    if (bounds) {
      const x = Math.min(width, Math.max(0, Math.round(finite(bounds.x) * hostZoom)))
      const y = Math.min(height, Math.max(0, Math.round(finite(bounds.y) * hostZoom)))
      this.viewportBounds = { x, y, width: Math.max(0, Math.min(Math.round(finite(bounds.width) * hostZoom), width - x)), height: Math.max(0, Math.min(Math.round(finite(bounds.height) * hostZoom), height - y)) }
      if (this.viewportBounds.width > 0 && this.viewportBounds.height > 0) {
        this.lastKnownViewportBounds = { ...this.viewportBounds }
      }
    }
    const wasViewportVisible = this.viewportVisible
    this.viewportVisible = this.isEnabled() && visible && this.viewportBounds.width > 0 && this.viewportBounds.height > 0
    if (this.viewportVisible) {
      this.overlayClaimedEmbeddedFocus = false
    }
    const tab = this.resolveTab()
    if (this.pendingFocusTabId && this.pendingFocusTabId !== tab?.state.id) {
      this.pendingFocusTabId = null
    }
    if (wasViewportVisible && this.viewportVisible && tab?.view && Boolean(tab.state.url) && !tab.view.webContents.isDestroyed()) {
      this.browserExtensions?.runtime?.sidePanels.sync()
      if (tab.automationSurface) tab.automationSurface.present(true)
      else tab.view.setBounds(this.viewportBounds)
      this.schedulePageLayout(tab)
    } else this.applyVisibility()
    if (this.viewportVisible && (options?.focus === true || (tab && this.pendingFocusTabId === tab.state.id))) {
      this.pendingFocusTabId = null
      this.restoreActiveEmbeddedFocus()
    }
    return this.getState().visible === previousVisible ? this.getState() : this.publish()
  }

  setZoomFactor(value: unknown, tabId?: string): BrowserWorkbenchState {
    this.assertEnabled()
    const tab = this.resolveTab(tabId)
    if (!tab) return this.getState()
    return this.updateTabZoom(tab, zoom(value))
  }

  private updateTabZoom(tab: BrowserTab, zoomFactor: number, applyToContents = false): BrowserWorkbenchState {
    const state = this.update(tab, { zoomFactor })
    if (tab.view) this.browserExtensions?.runtime?.zoomChanged(tab.view.webContents)
    if (applyToContents || tab.state.id === this.activeTabId) this.applyPageZoom(tab, applyToContents)
    this.refreshPageLayout(tab)
    return state
  }

  async createTab(input: BrowserWorkbenchCreateTabRequest = {}): Promise<BrowserWorkbenchState> {
    this.assertEnabled()
    const url = input.url === 'about:blank' || input.url && this.browserExtensions?.permitsUrl(input.url) ? input.url : input.url ? normalizeHttpUrl(input.url) : undefined
    const tab = this.newTab(input)
    if (input.bounds !== undefined) this.setBounds(input.bounds)
    return url ? this.open({ ...input, url, tabId: tab.state.id }) : this.getState()
  }

  selectTab(tabId: string): BrowserWorkbenchState {
    this.assertEnabled()
    const tab = this.resolveTab(tabId)!
    const previous = this.resolveTab()
    if (previous && previous !== tab) this.stopInspection(previous)
    this.activeTabId = tab.state.id
    if (tab.view) this.browserExtensions?.runtime?.selectTab(tab.view.webContents)
    else this.browserExtensions?.runtime?.closePopup()
    this.applyPageZoom(tab, true)
    this.applyVisibility()
    this.publishReview(tab)
    return this.publish()
  }

  closeTab(tabId?: string): BrowserWorkbenchState {
    const id = tabId ?? this.activeTabId
    const tab = id ? this.tabs.get(id) : undefined
    if (!tab) return this.getState()
    const order = [...this.tabs.keys()]
    const index = order.indexOf(tab.state.id)
    const contents = tab.view?.webContents
    if (contents && !contents.isDestroyed() && !tab.privateAutofill && !tab.controlledPrivateLogin && this.isEnabled()) {
      const url = this.publicUrl(contents.getURL())
      if (url && !isRedactedWebSourceUrl(url)) this.browserExtensions?.runtime?.rememberClosed(contents, url)
    }
    this.tabs.delete(tab.state.id)
    this.presentations.invalidate()
    this.destroyView(tab)
    if (this.activeTabId === tab.state.id) {
      const remaining = [...this.tabs.keys()]
      const openerId = tab.state.openerTabId && this.tabs.has(tab.state.openerTabId) ? tab.state.openerTabId : null
      this.activeTabId = openerId ?? remaining[Math.min(index, remaining.length - 1)] ?? null
      const next = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined
      if (next) this.applyPageZoom(next, true)
      if (next?.view) this.browserExtensions?.runtime?.selectTab(next.view.webContents)
    }
    this.applyVisibility()
    this.publishReview(this.resolveTab())
    return this.publish()
  }

  private interruptNavigation(tab: BrowserTab): void {
    // Revoke both a load already sent to Chromium and one still awaiting local
    // preparation. Merely stopping the current page cannot cancel the latter.
    tab.openRequestEpoch += 1
    if (tab.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.stop()
  }

  async open(input: BrowserWorkbenchOpenRequest, signal?: AbortSignal): Promise<BrowserWorkbenchState> {
    this.assertEnabled()
    signal?.throwIfAborted()
    const requestedLocal = input.url.startsWith('file:') ? path.resolve(fileURLToPath(input.url)) : null
    if (requestedLocal && !this.preferences().hasLocalFile(requestedLocal)) throw new Error('browser_local_file_not_selected')
    const local = requestedLocal ? fs.realpathSync.native(requestedLocal) : null
    if (local && !this.preferences().hasLocalFile(local)) throw new Error('browser_local_file_not_selected')
    const url = local ? pathToFileURL(local).href : input.url === 'about:blank' || this.browserExtensions?.permitsUrl(input.url) ? input.url : normalizeHttpUrl(input.url)
    const tab = this.resolveTab(input.tabId) ?? this.newTab(input)
    tab.localDirectory = local ? path.dirname(local) : undefined
    if (!this.navigationAllowed(tab, url)) throw new Error('该站点不在允许访问的站点列表中。')
    const view = this.ensureView(tab)
    const epoch = ++tab.openRequestEpoch
    await this.stopAutomation(tab.state.id)
    signal?.throwIfAborted()
    if (!this.isOwned(tab, view) || tab.openRequestEpoch !== epoch) throw new Error('browser_navigation_interrupted')
    if (tab.localDirectory) this.localDirectories.set(view.webContents.id, tab.localDirectory)
    else this.localDirectories.delete(view.webContents.id)
    const cancel = () => { if (this.isOwned(tab, view) && tab.openRequestEpoch === epoch && !view.webContents.isDestroyed()) view.webContents.stop() }
    signal?.addEventListener('abort', cancel, { once: true })
    tab.navigationEpoch += 1
    tab.authOriginUrl = null
    tab.authBrokerHosts?.clear()
    tab.popupBounceEligible = false
    this.stopInspection(tab)
    if (input.bounds !== undefined && tab.state.id === this.activeTabId) this.setBounds(input.bounds)
    this.update(tab, { documentRevision: tab.navigationEpoch, loading: true, url, title: null, lastError: null, sessionId: input.sessionId === undefined ? tab.state.sessionId : identifier(input.sessionId), workspaceId: input.workspaceId === undefined ? tab.state.workspaceId : identifier(input.workspaceId) })
    this.applyVisibility()
    try { await this.partitionReady; await this.browserExtensions?.runtime?.readyForTab(view.webContents); signal?.throwIfAborted(); if (!this.isOwned(tab, view) || tab.openRequestEpoch !== epoch) throw new Error('browser_navigation_interrupted'); await view.webContents.loadURL(url) }
    catch (error) {
      if (this.isOwned(tab, view) && tab.openRequestEpoch === epoch) {
        const err = error as { code?: unknown; errno?: unknown; message?: unknown } | null
        const benignAbort = !signal?.aborted && Boolean(err && (err.code === 'ERR_ABORTED' || err.errno === -3 || typeof err.message === 'string' && /\bERR_ABORTED\b|\(-3\)/u.test(err.message)))
        if (benignAbort) {
          const loading = !view.webContents.isDestroyed() && typeof (view.webContents as { isLoading?: () => boolean }).isLoading === 'function' ? view.webContents.isLoading() : false
          this.update(tab, { loading, url: (!view.webContents.isDestroyed() && view.webContents.getURL()) || tab.state.url || url, lastError: null })
        } else {
          this.update(tab, { loading: false, lastError: error instanceof Error ? error.message : 'browser_load_failed' })
        }
      }
    }
    finally { signal?.removeEventListener('abort', cancel) }
    signal?.throwIfAborted()
    if (!this.isOwned(tab, view) || tab.openRequestEpoch !== epoch) throw new Error('browser_navigation_interrupted')
    if (input.annotationId && this.isOwned(tab, view) && tab.openRequestEpoch === epoch) {
      try {
        if (this.annotations().matches(input.annotationId, browserReviewPageKey(view.webContents.getURL()))) tab.selectedAnnotationId = input.annotationId
      } catch (error) { tab.reviewError = String(error) }
      this.publishReview(tab)
    }
    return this.getState()
  }

  search(input: BrowserWorkbenchSearchRequest, signal?: AbortSignal): Promise<BrowserWorkbenchState> {
    const engine = input.engine ?? this.getUserPreferences().searchEngine
    return this.open({ ...input, url: createBrowserSearchUrl({ ...input, engine }) }, signal)
  }

  navigate(action: 'back' | 'forward' | 'reload', tabId?: string): BrowserWorkbenchState {
    return this.tryNavigate(action, tabId) ?? this.getState()
  }

  tryNavigate(action: 'back' | 'forward' | 'reload', tabId?: string): BrowserWorkbenchState | null {
    this.assertEnabled()
    const tab = this.resolveTab(tabId)
    const contents = tab?.view?.webContents
    if (!tab || !contents || contents.isDestroyed()) return null
    const history = contents.navigationHistory
    if (action === 'back' && !history.canGoBack() || action === 'forward' && !history.canGoForward()) return null
    this.interruptNavigation(tab)
    void this.stopAutomation(tab.state.id)
    if (action === 'back') history.goBack()
    if (action === 'forward') history.goForward()
    if (action === 'reload') contents.reload()
    return this.update(tab, {})
  }

  async openDevTools(input?: BrowserWorkbenchOpenDevToolsRequest): Promise<null> {
    this.assertEnabled()
    if (app.isPackaged !== false) throw new Error('browser_permission_denied')
    const tab = input?.tabId !== undefined ? this.tabs.get(input.tabId) ?? null : this.resolveTab()
    if (!tab || !tab.view || tab.view.webContents.isDestroyed()) {
      throw new Error('browser_no_active_page')
    }
    await this.stopInspection(tab)
    if (!this.isOwned(tab) || !tab.view || tab.view.webContents.isDestroyed()) {
      throw new Error('browser_no_active_page')
    }
    const mode = input?.mode === 'right' || input?.mode === 'bottom' || input?.mode === 'detach' ? input.mode : 'detach'
    let point: { x: number; y: number } | null = null
    if (typeof input?.x === 'number' && Number.isFinite(input.x) && typeof input?.y === 'number' && Number.isFinite(input.y)) {
      point = { x: input.x, y: input.y }
    } else if (input?.useContextPoint === true && tab.contextPoint) {
      point = { x: tab.contextPoint.x, y: tab.contextPoint.y }
    }
    const contents = tab.view.webContents
    if (point) {
      if (!contents.isDevToolsOpened()) {
        contents.openDevTools({ mode, activate: true })
      }
      contents.inspectElement(Math.round(point.x), Math.round(point.y))
      contents.devToolsWebContents?.focus()
    } else if (contents.isDevToolsOpened()) {
      contents.devToolsWebContents?.focus()
    } else {
      contents.openDevTools({ mode, activate: true })
    }
    return null
  }

  // Automation and extension paints can overlap and finish in either order.
  // Capture the policy once, even when the view moves to another window.
  private keepAwake(contents: WebContents) {
    let lease = this.wakeLeases.get(contents)
    if (!lease) {
      lease = { count: 0, throttled: contents.getBackgroundThrottling() }
      if (lease.throttled) contents.setBackgroundThrottling(false)
      this.wakeLeases.set(contents, lease)
    }
    lease.count++
    let released = false
    return () => {
      if (released) return
      released = true
      lease.count--
      if (lease.count > 0) return
      this.wakeLeases.delete(contents)
      if (lease.throttled && !contents.isDestroyed()) contents.setBackgroundThrottling(true)
    }
  }

  private waitForExtensionPaint(tab: BrowserTab, contents: WebContents) {
    const pending = this.extensionPaints.get(contents)
    if (pending) return pending
    // An active WebContentsView may not have submitted a compositor frame
    // yet. Window occlusion can suspend animation frames even on the selected
    // tab. Share one paint request and restore its previous policy on exit.
    const release = this.keepAwake(contents)
    const paint = Promise.resolve()
      .then(() => this.executeMainIsolatedWorld(tab, contents,
        'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'))
      .then(() => {}).finally(() => {
        this.extensionPaints.delete(contents)
        release()
      })
    this.extensionPaints.set(contents, paint)
    return paint
  }

  private async assertPublicPage(tab: BrowserTab) {
    if ((await this.userPageContent(tab.state.id, { action: 'privacy' }) as { populated: boolean }).populated) {
      await this.protectAutofillPage(tab.state.id)
      throw new Error('browser_private_login_waiting_user')
    }
  }

  async captureSnapshot(payload?: BrowserWorkbenchSnapshotRequest): Promise<BrowserWorkbenchSnapshot> {
    this.assertEnabled()
    if (payload?.storeScreenshot) throw new Error('browser_snapshot_storage_unavailable')
    const tab = this.resolveTab(payload?.tabId)
    if (tab?.privateAutofill) throw new Error('browser_private_login_waiting_user')
    const view = tab?.view
    if (!tab || !view || view.webContents.isDestroyed()) return { url: null, title: null, capturedAt: Date.now(), text: '', screenshotDataUrl: null, screenshotRef: null, screenshotArtifact: null }
    await this.assertPublicPage(tab)
    const epoch = tab.navigationEpoch
    const innerTextExpr = 'document.body?.innerText || document.documentElement?.innerText || ""'
    const rawText = await (
      tab.translationApplied && typeof view.webContents.executeJavaScriptInIsolatedWorld === 'function'
        ? this.executeMainIsolatedWorld(tab, view.webContents, wrapWithOriginalPageTextScript(innerTextExpr), true)
        : view.webContents.executeJavaScript(innerTextExpr, true)
    ).catch(() => '')
    if (tab.privateAutofill) throw new Error('browser_private_login_waiting_user')
    if (!this.isOwned(tab, view) || tab.navigationEpoch !== epoch || view.webContents.isDestroyed()) throw new Error('browser_snapshot_page_changed')
    this.assertEnabled()
    const redacted = redactBrowserSnapshot({ url: view.webContents.getURL(), title: view.webContents.getTitle(), text: typeof rawText === 'string' ? rawText : '' })
    const snapshot: BrowserWorkbenchSnapshot = { url: redacted.url, title: title(redacted.title), capturedAt: Date.now(), text: redacted.text, screenshotDataUrl: null, screenshotRef: null, screenshotArtifact: null }
    if (payload?.includeScreenshot && payload.returnScreenshotDataUrl !== false) {
      const image = await view.webContents.capturePage()
      if (!this.isOwned(tab, view) || tab.navigationEpoch !== epoch || view.webContents.isDestroyed()) throw new Error('browser_snapshot_page_changed')
      this.assertEnabled()
      snapshot.screenshotDataUrl = image.toDataURL({ scaleFactor: Math.max(...image.getScaleFactors()) })
    }
    return snapshot
  }

  async capturePageFrame(tabId: string) {
    this.assertEnabled()
    const tab = this.resolveTab(tabId)!, view = tab.view, revision = tab.navigationEpoch
    if (!view || view.webContents.isDestroyed()) return null
    const image = await view.webContents.capturePage()
    this.assertEnabled()
    if (!this.isOwned(tab, view) || tab.navigationEpoch !== revision || view.webContents.isDestroyed()) throw new Error('browser_snapshot_page_changed')
    if (image.isEmpty()) return null
    return this.presentFrame(tab, view, revision, image.getSize(), `data:image/jpeg;base64,${image.toJPEG(90).toString('base64')}`)
  }

  async capturePublicPageFrame(tabId: string) {
    const tab = this.resolveTab(tabId)!, revision = tab.navigationEpoch, view = tab.view
    const snapshot = await this.captureSnapshot({ tabId, includeScreenshot: true })
    if (!view || !snapshot.screenshotDataUrl) return null
    if (tab.privateAutofill || !this.isOwned(tab, view) || revision !== tab.navigationEpoch) throw new Error('browser_snapshot_page_changed')
    return this.presentFrame(tab, view, revision, nativeImage.createFromDataURL(snapshot.screenshotDataUrl).getSize(), snapshot.screenshotDataUrl)
  }

  private presentFrame(tab: BrowserTab, view: WebContentsView, revision: number, pixels: Electron.Size, dataUrl: string) {
    const tabId = tab.state.id
    const bounds = view.getBounds(), win = this.ensureOwner()
    const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor, pixelsPerCssPixel = scale * win.webContents.getZoomFactor()
    // The native widget is DIP-aligned; its captured bitmap is physical-pixel
    // aligned. Preserve both instead of stretching it into a fractional CSS box.
    const presentation = { x: Math.round(bounds.x * scale) / pixelsPerCssPixel, y: Math.round(bounds.y * scale) / pixelsPerCssPixel, width: pixels.width / pixelsPerCssPixel, height: pixels.height / pixelsPerCssPixel }
    return { target: { engine: 'embedded' as const, tabId }, dataUrl, capturedAt: Date.now(), width: bounds.width, height: bounds.height, documentRevision: revision, presentation }
  }

  async observePage(payload?: BrowserWorkbenchObserveRequest): Promise<BrowserWorkbenchObserveResult> {
    this.assertEnabled()
    const tab = this.resolveTab(payload?.tabId)
    if (tab?.privateAutofill) throw new Error('browser_private_login_waiting_user')
    const view = tab?.view
    if (!tab || !view || view.webContents.isDestroyed()) return { url: null, title: null, capturedAt: Date.now(), viewport: { width: 0, height: 0 }, scroll: { x: 0, y: 0 }, elements: [], redaction: { status: 'none', findings: [] } }
    const maxElements = Math.min(MAX_OBSERVED_ELEMENTS, Math.max(1, Math.trunc(finite(payload?.maxElements, MAX_OBSERVED_ELEMENTS))))
    const epoch = tab.navigationEpoch
    const observeExpr = createBrowserWorkbenchObserveScript({ maxElements, includeHidden: payload?.includeHidden === true })
    const raw = await (
      tab.translationApplied && typeof view.webContents.executeJavaScriptInIsolatedWorld === 'function'
        ? this.executeMainIsolatedWorld(tab, view.webContents, wrapWithOriginalPageTextScript(observeExpr), true)
        : view.webContents.executeJavaScript(observeExpr, true)
    ).catch(() => null)
    if (!this.isOwned(tab, view) || tab.navigationEpoch !== epoch) throw new Error('browser_snapshot_page_changed')
    this.assertEnabled()
    return normalizeBrowserWorkbenchObserveResult(raw, { nowMs: Date.now(), maxElements })
  }

  getReview(tabId?: string): BrowserReviewState {
    const tab = this.resolveTab(tabId)
    let annotations: BrowserReviewState['annotations'] = []
    let error = tab?.reviewError ?? null
    const url = tab?.view?.webContents && !tab.view.webContents.isDestroyed() ? tab.view.webContents.getURL() : null
    try {
      const snapshot = this.annotations().snapshot(url ? browserReviewPageKey(url) : null)
      annotations = snapshot.annotations
      error ??= snapshot.issue ?? null
    } catch (failure) { error = String(failure) }
    return { tabId: tab?.state.id ?? null, revision: this.reviewRevision, mode: tab?.reviewMode ?? 'browse', capture: tab?.capture ?? null, annotations, selectedAnnotationId: tab?.selectedAnnotationId ?? null, error }
  }
  private publishReview(tab: BrowserTab | null): BrowserReviewState {
    this.reviewRevision += 1
    const state = this.getReview(tab && this.isOwned(tab) ? tab.state.id : undefined)
    const win = this.windowGetter()
    try {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed?.()) win.webContents.send('browser-workbench:review-changed', state)
    } catch (error) { console.warn('[browser] Review notification failed:', error) }
    for (const listener of this.reviewListeners) {
      try { listener(state) } catch (error) { console.warn('[browser] Review subscriber failed:', error) }
    }
    return state
  }
  private stopInspection(tab: BrowserTab): Promise<void> {
    const changed = tab.reviewMode !== 'browse'
    const disposed = tab.inspector?.dispose() ?? Promise.resolve()
    tab.inspector = null
    tab.reviewMode = 'browse'
    if (changed && this.isOwned(tab)) this.publishReview(tab)
    return disposed
  }
  private reviewTarget(tabId: string, assertAuthorized?: () => void) {
    this.assertEnabled()
    assertAuthorized?.()
    const tab = this.resolveTab(tabId)!
    const view = tab.view
    if (!view?.webContents || view.webContents.isDestroyed() || !tab.state.url) throw new Error('browser_page_unavailable')
    const epoch = tab.navigationEpoch
    const assertCurrent = () => {
      this.assertEnabled()
      assertAuthorized?.()
      if (!this.isOwned(tab, view) || tab.navigationEpoch !== epoch || view.webContents.isDestroyed()) throw new Error('browser_capture_page_changed')
    }
    return { tab, view, assertCurrent }
  }
  private async reviewScreenshot(view: WebContentsView, assertCurrent: () => void, rectangle?: BrowserWorkbenchBounds, cached?: NativeImage) {
    const tab = [...this.tabs.values()].find((candidate) => candidate.view === view)
    const factor = view.webContents.getZoomFactor() * (tab ? this.emulationScale(tab) : 1)
    const bounds = view.getBounds()
    const image = cached ?? await view.webContents.capturePage()
    assertCurrent()
    if (image.isEmpty()) throw new Error('browser_capture_image_empty')
    const imageScale = image.getSize().width / bounds.width
    const scale = factor * imageScale
    const clip = rectangle ? { x: Math.max(0, Math.round(rectangle.x * scale)), y: Math.max(0, Math.round(rectangle.y * scale)), width: Math.max(0, Math.min(Math.round((rectangle.x + rectangle.width) * scale), image.getSize().width) - Math.max(0, Math.round(rectangle.x * scale))), height: Math.max(0, Math.min(Math.round((rectangle.y + rectangle.height) * scale), image.getSize().height) - Math.max(0, Math.round(rectangle.y * scale))) } : undefined
    if (clip && (!clip.width || !clip.height)) throw new Error('browser_selection_outside_viewport')
    return { screenshot: { type: 'image' as const, name: `网页选取-${Date.now()}.png`, mimeType: 'image/png', content: (clip ? image.crop(clip) : image).toPNG().toString('base64') }, pagePreview: image.toDataURL(), pagePreviewSize: { width: bounds.width, height: bounds.height }, ...(rectangle ? { previewRect: { x: rectangle.x * factor, y: rectangle.y * factor, width: rectangle.width * factor, height: rectangle.height * factor } } : {}) }
  }
  private async acceptCapture(target: ReturnType<BrowserWorkbenchService['reviewTarget']>, input: Pick<BrowserReviewCapture, 'kind' | 'text' | 'element'> & { selector?: string; rect?: BrowserWorkbenchBounds }, cached?: NativeImage) {
    const { tab, view, assertCurrent } = target
    assertCurrent()
    const sourceUrl = projectChatWebReferenceUrl(view.webContents.getURL())
    const pageKey = browserReviewPageKey(view.webContents.getURL())
    if (!sourceUrl) throw new Error('browser_source_url_unavailable')
    const source = { kind: 'web' as const, url: sourceUrl, title: view.webContents.getTitle(), capturedAt: Date.now(), ...(input.selector ? { selector: input.selector } : {}), ...(input.rect ? { rect: input.rect } : {}) }
    const images = await this.reviewScreenshot(view, assertCurrent, input.rect, cached)
    assertCurrent()
    tab.capture = { id: randomUUID(), tabId: tab.state.id, source, kind: input.kind, purpose: tab.reviewMode === 'annotate' || tab.reviewMode === 'region' ? 'annotation' : 'reference', text: input.text || input.element?.name || input.selector || (input.kind === 'region' ? '网页区域截图' : '网页截图'), ...(input.element ? { element: input.element } : {}), ...images }
    tab.capturePageKey = pageKey
    tab.reviewMode = 'browse'
    tab.reviewError = null
    tab.selectedAnnotationId = null
    return this.publishReview(tab)
  }
  private inspector(target: ReturnType<BrowserWorkbenchService['reviewTarget']>): BrowserPageInspector {
    const { tab, view, assertCurrent } = target
    if (!tab.inspector) tab.inspector = new BrowserPageInspector(view.webContents, this.debuggerFor(tab), {
      assertCurrent: () => { assertCurrent(); if (tab.state.id !== this.activeTabId || !this.viewportVisible) throw new Error('browser_page_not_visible') },
      viewportScale: () => this.emulationScale(tab),
      picked: async (element) => { await this.acceptCapture(target, { kind: 'element', ...element }) },
      region: async (rectangle) => { await this.acceptCapture(target, { kind: 'region', text: '', rect: rectangle }) },
      cancelled: () => { try { assertCurrent() } catch { return }; tab.reviewMode = 'browse'; this.publishReview(tab) },
      failed: (error) => { try { assertCurrent() } catch { return }; tab.reviewMode = 'browse'; tab.reviewError = String(error); this.publishReview(tab) },
    })
    return tab.inspector
  }
  async captureContextMenu(tabId: string, purpose: 'reference' | 'annotation', assertAuthorized: () => void) {
    const target = this.reviewTarget(tabId, assertAuthorized), { tab, view } = target, point = tab.contextPoint
    if (!point || point.revision !== tab.navigationEpoch || !tab.contextElement) throw new Error('browser_capture_page_changed')
    tab.reviewMode = purpose === 'annotation' ? 'annotate' : 'inspect'
    return this.acceptCapture(target, { kind: 'element', ...tab.contextElement }, tab.contextImage)
  }
  async setReviewMode(tabId: string, mode: BrowserReviewMode, assertAuthorized?: () => void): Promise<BrowserReviewState> {
    assertAuthorized?.()
    if (mode === 'browse') { const tab = this.resolveTab(tabId)!; await this.stopInspection(tab); return this.publishReview(tab) }
    const target = this.reviewTarget(tabId, assertAuthorized)
    const { tab, assertCurrent } = target
    // Installed views carry revocable authority. Do not reuse an inspector
    // whose callbacks still belong to a different, possibly retired document.
    if (assertAuthorized) { await this.stopInspection(tab); assertCurrent() }
    if (tab.state.id !== this.activeTabId || !this.viewportVisible) throw new Error('browser_page_not_visible')
    if (tab.automation?.isBusy()) await this.stopAutomation(tabId)
    assertCurrent()
    const inspector = this.inspector(target)
    try { await inspector.setMode(mode); assertCurrent() }
    catch (error) {
      if (tab.inspector === inspector) await this.stopInspection(tab)
      throw error
    }
    tab.reviewMode = mode
    tab.reviewError = null
    return this.publishReview(tab)
  }
  async captureReview(tabId: string, kind: 'selection' | 'viewport', assertAuthorized?: () => void): Promise<BrowserReviewState> {
    const target = this.reviewTarget(tabId, assertAuthorized)
    const { tab, assertCurrent } = target
    await this.stopInspection(tab)
    assertCurrent()
    if (kind === 'viewport') return this.acceptCapture(target, { kind, text: '' })
    const inspector = this.inspector(target)
    try {
      const selection = await inspector.selection()
      assertCurrent()
      return await this.acceptCapture(target, { kind, ...selection })
    } finally { if (tab.inspector === inspector) await this.stopInspection(tab) }
  }
  annotationAttachmentTarget(tabId: string, selection: { captureId: string } | { annotationId: string }, assertAuthorized: () => void) {
    const { tab, view, assertCurrent } = this.reviewTarget(tabId, assertAuthorized)
    const pageKey = browserReviewPageKey(view.webContents.getURL())
    if ('captureId' in selection) {
      const check = () => {
        assertCurrent()
        if (tab.capture?.id !== selection.captureId || tab.capturePageKey !== pageKey) throw new Error('browser_capture_not_found')
      }
      check()
      return { key: JSON.stringify([tabId, tab.navigationEpoch, 'capture', selection.captureId]), assertCurrent: check }
    }
    if (!this.annotations().matches(selection.annotationId, pageKey)) throw new Error('browser_annotation_not_owned')
    return { key: JSON.stringify([tabId, tab.navigationEpoch, 'annotation', selection.annotationId]), assertCurrent }
  }
  mutateAnnotation(tabId: string, mutation: BrowserAnnotationMutation, retained: readonly StoredBrowserAnnotationAttachment[] = [], commitOriginals?: () => void): BrowserReviewState {
    this.assertEnabled()
    if ('attachmentDraftIds' in mutation && new Set(mutation.attachmentDraftIds).size !== retained.length) throw new Error('browser_annotation_attachment_draft_not_owned')
    const tab = this.resolveTab(tabId)!
    if (!tab.state.url) throw new Error('browser_page_unavailable')
    const pageKey = mutation.action === 'create' ? tab.capturePageKey : tab.view?.webContents && !tab.view.webContents.isDestroyed() ? browserReviewPageKey(tab.view.webContents.getURL()) : null
    if (!pageKey) throw new Error('browser_capture_not_found')
    tab.selectedAnnotationId = this.annotations().mutate(pageKey, mutation, tab.capture ?? undefined, retained)
    commitOriginals?.()
    if (mutation.action === 'create') { tab.capture = null; tab.capturePageKey = null }
    return this.publishReview(tab)
  }
  readAnnotationAttachment(annotationId: string, attachmentId: string, options?: { retainOriginal?: boolean; signal?: AbortSignal }) { return this.annotations().attachment(annotationId, attachmentId, options) }
  getAnnotationAttachment(annotationId: string, attachmentId: string) { return this.annotations().attachmentInfo(annotationId, attachmentId) }
  saveAnnotationAttachment(annotationId: string, attachmentId: string, filename: string, assertCurrent: () => void, signal: AbortSignal) {
    return this.annotations().saveAttachment(annotationId, attachmentId, filename, assertCurrent, signal)
  }
}
