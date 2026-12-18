// SPDX-License-Identifier: MPL-2.0
import { appRequest, browserClient, notify } from './bridge'
import { usePrototypeText } from './environment'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal, flushSync } from 'react-dom'
import type { BrowserWorkbenchState } from './types'
import type { HbsBrowserExternalAuthResult, HbsBrowserPageFrame } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserDevServer, BrowserDevServerStartResult, BrowserUserPreferences } from './types'
import { useBrowserEnvironment } from './environment'
import { browserWorkbenchGoBack, browserWorkbenchGoForward, browserWorkbenchReload, createBrowserWorkbenchTab, openBrowserWorkbench } from './browserApi'
import { watchBrowserDevelopmentPreview } from './browserDevelopmentPreview'
import { BrowserControlActivityView } from './BrowserControlActivityView'
import { useNativeSurfaceOverlay, useNativeSurfacePreparation } from './environment'
import { WorkbenchSurfaceTemplate, type WorkbenchSurfaceTemplateValues } from './WorkbenchSurfaceTemplate'
import { SourcesTemplate } from './SourcesTemplate'
import { BrowserInspectionTemplate } from './BrowserInspectionTemplate'
import { ConfigurationTemplate } from './ConfigurationTemplate'
import { useBrowserUserServices } from './BrowserUserServices'
import { WorkbenchAnnotation } from './WorkbenchAnnotation'
import { useWorkbenchBrowserController } from './useWorkbenchBrowserController'
import { useWorkbenchBrowserReview } from './useWorkbenchBrowserReview'
import { HeadlessBrowserPage } from './HeadlessBrowserPage'
import { CompanionBrowserPage } from './CompanionBrowserPage'
import { BrowserToolbarMenus } from './BrowserToolbarMenus'
import { BrowserExtensionSidePanel } from './BrowserExtensionSidePanel'
import { usePrototypeModalFocus } from '../../shared/usePrototypeModalFocus'

export interface WorkbenchBrowserUserApi {
  openExternal(input: { tabId: string; preferAuthReferrer?: boolean }): Promise<void>
  externalAuthHandoff?(input: { tabId: string }): Promise<HbsBrowserExternalAuthResult>
  openDevTools?(input?: { tabId?: string; x?: number; y?: number; useContextPoint?: boolean; mode?: 'detach' | 'right' | 'bottom' }): Promise<void>
  getPreferences(): Promise<BrowserUserPreferences>
  setPreferences(input: Partial<Omit<BrowserUserPreferences, 'downloadDirectory' | 'unavailable'>>): Promise<BrowserUserPreferences>
  setViewport(input: { tabId: string; width?: number; height?: number; mobile?: boolean }): Promise<void>
  openLocalFile(input: { tabId?: string }): Promise<BrowserWorkbenchState | null>
  saveScreenshot(input: { tabId?: string }): Promise<{ path: string } | null>
  clearBrowsingData(): Promise<void>
  listDevServers(input: { workspacePath: string }): Promise<BrowserDevServer[]>
  startDevServer(input: { workspacePath: string; id: string }): Promise<BrowserDevServerStartResult>
}
const PRESETS = [
  { id: 'auto', name: '自适应', width: undefined, height: undefined, mobile: false },
  { id: 'desktop', name: '桌面 1280', width: 1280, height: undefined, mobile: false },
  { id: 'tablet', name: '平板 768×1024', width: 768, height: 1024, mobile: false },
  { id: 'phone', name: '手机 375×812', width: 375, height: 812, mobile: true },
] as const
/** Only the toggle and its open popup count as inside; toolbar and page whitespace dismiss the menu. */
export const BROWSER_MENU_REGION = '[data-browser-surface] [data-web-pop]:has(> [data-anchored-popup])'
const menuButton: CSSProperties = { display: 'flex', alignItems: 'center', width: '100%', minHeight: 30, padding: '0 9px', borderRadius: 7, fontSize: 12, color: 'var(--text-primary)', textAlign: 'left' }

const GOOGLE_EMBEDDED_SIGNIN_RE = /^https:\/\/accounts\.google\.com\/(?:(?:v\d+\/)?(?:signin|o\/oauth2|oauth|gsi|ServiceLogin|accountchooser|addsession|chooser|interactivelogin|interactive|lifecycle|checkcookie)(?:[/?#]|$)|$)/iu
const APPLE_EMBEDDED_SIGNIN_RE = /^https:\/\/appleid\.apple\.com\/auth(?:[/?#]|$)/iu

function getRestrictedAuthProvider(url: string | null | undefined): 'Google' | 'Apple' | null {
  if (!url) return null
  if (GOOGLE_EMBEDDED_SIGNIN_RE.test(url)) return 'Google'
  if (APPLE_EMBEDDED_SIGNIN_RE.test(url)) return 'Apple'
  return null
}

export function WorkbenchBrowserSurface({ visible, layoutKey, userApi, onOpenAllowedSites }: { visible: boolean; layoutKey: string; userApi: WorkbenchBrowserUserApi; onOpenAllowedSites?: () => void }) {
  const uiText = usePrototypeText()
  const { pageTarget } = useBrowserEnvironment()
  const engine = pageTarget?.engine ?? 'embedded'
  const remoteEngine = engine === 'headless' || engine === 'companion'
  const [preferences, setPreferences] = useState<BrowserUserPreferences | null>(null)
  const controller = useWorkbenchBrowserController({ visible: visible && engine === 'embedded', layoutKey: `${layoutKey}:${engine}`, searchEngine: preferences?.searchEngine })
  const { browser } = controller
  const headless = browser?.controlSessions?.find(entry => pageTarget?.engine === 'headless' ? entry.sessionId === pageTarget.sessionId && entry.connectionId === pageTarget.connectionId : entry.sessionId === controller.sessionId)
  const companionProfile = pageTarget?.engine === 'companion'
    ? browser?.companion?.profiles.find(item => item.profileId === pageTarget.profileId)
    : undefined
  const companionTab = pageTarget?.engine === 'companion'
    ? companionProfile?.tabs.find(item => item.target.tabId === pageTarget.tabId)
    : undefined
  const review = useWorkbenchBrowserReview(browser, visible && engine === 'embedded', controller.nativeReady)
  const { workspacePath: boundWorkspacePath } = useBrowserEnvironment()
  const workspacePath = boundWorkspacePath ?? ''
  const root = useRef<HTMLDivElement>(null)
  const surfaceBody = useRef<HTMLDivElement>(null)
  const developmentPreview = useRef<(() => void) | null>(null)
  useEffect(() => () => developmentPreview.current?.(), [])
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [dismissedAuthKeys, setDismissedAuthKeys] = useState<Record<string, boolean>>({})
  const [externalAuthTabId, setExternalAuthTabId] = useState<string | null>(null)
  const lastNotifiedAuthSync = useRef<string | null>(null)
  const [devServerList, setDevServerList] = useState<{ workspacePath: string; servers: BrowserDevServer[] } | null>(null)
  const [allowedSites, setAllowedSites] = useState<string | null>(null)
  const [allowedBusy, setAllowedBusy] = useState(false)
  const [preset, setPreset] = useState<typeof PRESETS[number]>(PRESETS[0])
  const [viewportMenu, setViewportMenu] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [clearConfirm, setClearConfirm] = useState(false)
  const clearFocus = usePrototypeModalFocus(clearConfirm)
  const [submenu, setSubmenu] = useState<'dev' | 'keep' | null>(null)
  const [preview, setPreview] = useState<{ key: string; url: string; geometry?: CSSProperties; unavailable?: boolean }>()
  const previewKey = `${browser?.activeTabId}:${browser?.tabs.find(tab => tab.id === browser.activeTabId)?.documentRevision}`
  const pagePreview = preview?.key === previewKey ? preview.url : null
  const latestPreviewKey = useRef(previewKey); latestPreviewKey.current = previewKey
  const previewImage = useRef<HTMLImageElement>(null)
  const [liveView, setLiveView] = useState(true), [frameRefresh, setFrameRefresh] = useState(0)
  const narrow = size.width > 0 && size.width < 520
  const showPreview = (frame: HbsBrowserPageFrame) => {
    const viewport = controller.viewport.current?.getBoundingClientRect(), placement = frame.presentation
    const geometry = placement && viewport ? { left: placement.x - viewport.left, top: placement.y - viewport.top, width: placement.width, height: placement.height } : undefined
    setPreview({ key: previewKey, url: frame.dataUrl, geometry })
  }
  const prepareOverlay = async (isCurrent: () => boolean) => {
    const tabId = browser?.activeTabId
    if (!visible || !tabId || remoteEngine) return true
    const current = () => isCurrent() && !!root.current && previewKey === latestPreviewKey.current
    const capture = () => browserClient.request('getPageFrame', { target: { engine: 'embedded', tabId } })
    const previous = pagePreview && previewImage.current?.naturalWidth ? preview : undefined
    try {
      const frame = await capture().catch(error => {
        if (current() && error instanceof Error && (error.message.includes('browser_snapshot_page_changed') || ('code' in error && error.code === 'browser_snapshot_page_changed'))) return capture()
        throw error
      })
      if (!current()) return false
      if (frame?.dataUrl) {
        flushSync(() => showPreview(frame))
        if (!previewImage.current) throw new Error('browser_preview_unavailable')
        await previewImage.current.decode()
      } else {
        flushSync(() => setPreview({ key: previewKey, url: '' }))
      }
    } catch {
      if (!current()) return false
      flushSync(() => setPreview(previous ?? { key: previewKey, url: '', unavailable: true }))
    }
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    return current()
  }
  useNativeSurfacePreparation(prepareOverlay, previewKey)
  useNativeSurfaceOverlay(moreOpen || allowedSites !== null || clearConfirm)
  useEffect(() => {
    const node = surfaceBody.current ?? root.current
    if (!node) return
    const read = () => { if (node) setSize({ width: node.clientWidth, height: node.clientHeight }) }
    read()
    const observer = new ResizeObserver(read)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!visible) return
    let disposed = false
    void userApi.getPreferences().then((next) => { if (!disposed) setPreferences(next) }).catch((failure) => { if (!disposed) controller.setError(String(failure)) })
    return () => { disposed = true }
  }, [controller.setError, userApi, visible])
  useEffect(() => {
    if (!visible || !moreOpen || !workspacePath || remoteEngine) return
    let disposed = false
    void userApi.listDevServers({ workspacePath }).then((servers) => {
      if (!disposed) setDevServerList({ workspacePath, servers })
    }).catch((failure) => {
      if (disposed) return
      setDevServerList(null)
      controller.setError(String(failure))
    })
    return () => { disposed = true }
  }, [controller.setError, engine, moreOpen, userApi, visible, workspacePath])
  useEffect(() => {
    if (remoteEngine || controller.displayable || preview?.key === previewKey || !visible || !browser?.activeTabId) return
    let disposed = false
    const key = previewKey
    void browserClient.request('getPageFrame', { target: { engine: 'embedded', tabId: browser.activeTabId } }).then(frame => { if (!disposed && frame && key === latestPreviewKey.current) showPreview(frame) }).catch(() => {})
    return () => { disposed = true }
  }, [browser?.active, browser?.activeTabId, controller.displayable, engine, visible])
  const lastLiveSize = useRef<{ width: number; height: number } | null>(null)
  useEffect(() => {
    const previous = lastLiveSize.current
    lastLiveSize.current = size
    if (!previous || (previous.width === size.width && previous.height === size.height)) return
    if (controller.displayable && controller.nativeReady) {
      setPreview(undefined)
    }
  }, [controller.displayable, controller.nativeReady, size.height, size.width])
  useEffect(() => {
    if (!moreOpen && !viewportMenu) return
    // 原来判的是 root——整个浏览器面。面板里的空白全算「里面」，所以点空白永远关不掉菜单。
    // 真正该保住的只有「开关钮 + 它的弹层」：母版把这两个放进同一个 position:relative 的小包裹，
    // 弹层是钮的下一个兄弟，只在展开时存在。不挂 hbs-workbenchsurface-12/14：那串编号按模板里的
    // 出现顺序生成，母版一改就挪位；这个构造才是稳定的那一面。
    const close = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest(BROWSER_MENU_REGION)) return
      setMoreOpen(false); setViewportMenu(false); setSubmenu(null)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [moreOpen, viewportMenu])
  useEffect(() => {
    if (!review.open) return
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') review.setCard(null) }
    document.addEventListener('keydown', close)
    return () => document.removeEventListener('keydown', close)
  }, [review.open, review.setCard])
  const runUserAction = async (action: () => Promise<unknown>) => {
    controller.setError(null)
    try { await action() } catch (failure) { controller.setError(failure instanceof Error ? failure.message : String(failure)) }
  }
  const updatePreferences = (input: Parameters<WorkbenchBrowserUserApi['setPreferences']>[0]) => { void runUserAction(async () => { setPreferences(await userApi.setPreferences(input)); setMoreOpen(false); setSubmenu(null) }) }
  const selectPreset = (value: typeof PRESETS[number]) => {
    if (!browser?.activeTabId) return
    void runUserAction(async () => { await userApi.setViewport({ tabId: browser.activeTabId!, width: value.width, height: value.height, mobile: value.mobile }); setPreset(value); setViewportMenu(false); setMoreOpen(false) })
  }
  const mode = (id: 'browse' | 'inspect' | 'annotate', name: string) => ({ title: name, click: () => { if (browser?.active) review.setMode(id) } })
  const closeMenus = () => { setMoreOpen(false); setViewportMenu(false); setSubmenu(null) }
  const openSettings = (section: 'general' | 'downloads' | 'history') => { closeMenus(); void runUserAction(() => appRequest('workbench:action', { action: { type: 'open-browser-settings', section } })) }
  useEffect(() => {
    if (!visible || (review.review?.mode ?? 'browse') === 'browse') return
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) { review.setMode('browse'); review.setCard(null) } }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [visible, review.review?.mode, review.setMode, review.setCard])
  const error = controller.error || browser?.lastError || review.error
  const controlTarget = pageTarget ?? (browser?.activeTabId ? { engine: 'embedded' as const, tabId: browser.activeTabId } : undefined)
  const currentPage = engine === 'headless'
    ? headless?.tabs.find(tab => tab.id === pageTarget?.tabId)
    : engine === 'companion'
      ? companionTab
      : browser?.tabs.find(tab => tab.id === browser.activeTabId)
  const userServices = useBrowserUserServices({ target: engine === 'companion' ? undefined : controlTarget, privatePage: engine === 'companion' ? undefined : (currentPage as { privatePage?: boolean } | undefined)?.privatePage, url: browser?.url ?? null, revision: currentPage?.documentRevision ?? 0, visible, viewport: controller.viewport, canGoBack: browser?.canGoBack, canGoForward: browser?.canGoForward, back: () => { if (browser?.canGoBack) void controller.run(() => browserWorkbenchGoBack(browser.activeTabId ?? undefined)) }, forward: () => { if (browser?.canGoForward) void controller.run(() => browserWorkbenchGoForward(browser.activeTabId ?? undefined)) }, reload: () => { void controller.run(() => browserWorkbenchReload(browser?.activeTabId ?? undefined)) }, inspect: () => review.setMode('inspect'), annotate: () => review.capture('selection') })
  const control = engine === 'headless' ? headless?.control : engine === 'companion' ? companionTab?.control : browser?.tabs.find(tab => tab.id === browser.activeTabId)?.control
  const controlAction = (action: 'pause' | 'takeover' | 'resume' | 'finish') => { if (controlTarget) void runUserAction(async () => { const next = await browserClient.request('controlPage', { target: controlTarget, action }); controller.acceptState(next); if (action === 'takeover') setLiveView(true); setMoreOpen(false) }) }
  const status = Boolean(error)
  const canvasOn = preset.id !== 'auto'
  const canvasWidth = canvasOn ? Math.min(preset.width ?? size.width, Math.max(1, size.width - 24)) : size.width
  const canvasHeight = Math.max(1, Math.min(preset.height ?? Infinity, size.height - 34 - 2 - (status ? 24 : 0) - (canvasOn ? 43 : 0)))
  const devServers = devServerList?.workspacePath === workspacePath ? devServerList.servers : []
  const values: WorkbenchSurfaceTemplateValues = {
    isWeb: true, headless: remoteEngine, navigationDisabled: engine === 'companion' ? true : engine === 'headless' && (!liveView || control?.phase !== 'human'), setBrowserViewport: controller.viewport, setBrowserAddressInput: controller.addressInput, webWide: !narrow, webNarrowUi: narrow,
    canOpenDefaultBrowser: Boolean((browser?.activeTabId || remoteEngine) && browser?.url && /^https?:\/\//u.test(browser.url)),
    openDefaultBrowser: () => { if (pageTarget?.engine === 'headless' || pageTarget?.engine === 'companion') void runUserAction(() => browserClient.request('openPageExternal', { target: pageTarget })); else if (browser?.activeTabId) void runUserAction(() => userApi.openExternal({ tabId: browser.activeTabId! })) },
    webBack: () => { if (engine === 'headless') void controller.navigateHeadless('back'); else if (browser?.canGoBack) void controller.run(() => browserWorkbenchGoBack(browser.activeTabId ?? undefined)) },
    webBackDisabled: engine === 'embedded' ? (!browser?.active || !browser?.canGoBack) : false,
    webForward: () => { if (engine === 'headless') void controller.navigateHeadless('forward'); else if (browser?.canGoForward) void controller.run(() => browserWorkbenchGoForward(browser.activeTabId ?? undefined)) },
    webForwardDisabled: engine === 'embedded' ? (!browser?.active || !browser?.canGoForward) : false,
    webReload: () => { if (engine === 'headless') void controller.navigateHeadless('reload'); else if (browser?.active) void controller.run(() => browserWorkbenchReload(browser.activeTabId ?? undefined)); else if (controller.address.trim()) controller.submit() },
    webAddr: controller.address, webAddressInput: (event) => controller.updateAddress((event.currentTarget as HTMLInputElement).value), webAddressKey: (event) => { const native = event.nativeEvent as KeyboardEvent; if (native.key === 'Enter' && !native.isComposing) { event.preventDefault(); controller.submit() } }, webSecure: Boolean(browser?.url?.startsWith('https://')),
    mBrowse: mode('browse', uiText("浏览")), mInspect: mode('inspect', uiText("检查")), mAnno: mode('annotate', uiText("批注")),
    vpName: uiText(preset.name), vpPad: narrow ? '0 6px' : '0 5px 0 8px', vpOpen: viewportMenu, vpBtnBg: viewportMenu ? 'var(--selected)' : 'transparent', toggleVp: () => { setViewportMenu(!viewportMenu); setSubmenu(null) },
    vps: PRESETS.map((value) => ({ name: uiText(value.name), on: preset.id === value.id, bg: preset.id === value.id ? 'var(--selected)' : 'transparent', click: () => selectPreset(value) })),
    moreOpen, moreBtnBg: moreOpen ? 'var(--selected)' : 'transparent', toggleMore: () => { if (!moreOpen) setDevServerList(null); setMoreOpen(!moreOpen); setViewportMenu(false); setSubmenu(null) },
    mnOpenFile: () => { void runUserAction(async () => { const next = await userApi.openLocalFile({ tabId: browser?.activeTabId ?? undefined }); if (next) controller.acceptState(next); setMoreOpen(false) }) },
    mnShot: () => { void runUserAction(async () => { const result = await userApi.saveScreenshot({ tabId: browser?.activeTabId ?? undefined }); if (result) notify({ type: 'success', message: uiText('截图已保存到 {{path}}', { path: result.path }) }); setMoreOpen(false) }) },
    subDev: () => { setSubmenu(submenu === 'dev' ? null : 'dev'); setViewportMenu(false) }, subKeep: () => { setSubmenu(submenu === 'keep' ? null : 'keep'); setViewportMenu(false) }, subIsDev: submenu === 'dev', subIsKeep: submenu === 'keep', subDevBg: submenu === 'dev' ? 'var(--hover)' : 'transparent', subKeepBg: submenu === 'keep' ? 'var(--hover)' : 'transparent',
    subArrow: size.width >= 440 ? 'rotate(0deg)' : 'rotate(90deg)', subBox: size.width >= 440 ? { position: 'absolute', right: '100%', top: -5, marginRight: 6, width: 172, background: 'var(--surface-elevated)', border: '1px solid var(--border-subtle)', borderRadius: 11, boxShadow: 'var(--shadow-pop)', padding: 5, zIndex: 70 } : { width: '100%', margin: '1px 0 3px', padding: '0 0 0 9px' },
    devServers: devServers.map((server) => ({ name: server.status === 'running' ? uiText('{{name}} · 运行中', { name: server.name }) : server.name, port: server.port ? `:${server.port}` : '', run: () => { void runUserAction(async () => {
      const tabId = browser?.activeTabId ?? undefined
      const started = await userApi.startDevServer({ workspacePath, id: server.id })
      developmentPreview.current?.()
      developmentPreview.current = watchBrowserDevelopmentPreview({ terminalId: started.terminalId, onError: controller.setError, onReady: (url) => { void controller.run(() => openBrowserWorkbench({ url, tabId, sessionId: controller.sessionId, workspaceId: controller.workspaceId, bounds: controller.bounds() })) } })
      setMoreOpen(false)
    }) } })),
    openInPanel: preferences?.openLinksInPanel, toggleOpenInPanel: () => { if (preferences) updatePreferences({ openLinksInPanel: !preferences.openLinksInPanel }) }, mnAllow: () => { setMoreOpen(false); if (onOpenAllowedSites) onOpenAllowedSites(); else setAllowedSites(preferences?.allowedOrigins.join('\n') ?? '') },
    keepName: preferences ? preferences.retainSession ? uiText("保留") : uiText("不保留") : uiText("正在读取…"), keeps: [
      { name: uiText("不保留"), note: uiText("关闭应用后清除登录状态与 Cookie"), on: preferences?.retainSession === false, click: () => updatePreferences({ retainSession: false }) },
      { name: uiText("保留"), note: uiText("在本机保留登录状态与 Cookie，网站过期后仍需重新登录"), on: preferences?.retainSession === true, click: () => updatePreferences({ retainSession: true }) },
    ], mnClear: () => { closeMenus(); setClearConfirm(true) },
    webHasPage: Boolean(browser?.active), webIsEmpty: !browser?.active, showStatusBar: status, barText: error,
    loadPct: '100%', loadIndeterminate: browser?.loading, canvasOn, canvasW: canvasOn ? `${canvasWidth}px` : '100%', canvasH: `${canvasHeight}px`, canvasOverflow: 'hidden', canvasLabel: preset.width ? `${preset.width}${preset.height ? ` × ${preset.height}` : uiText(" 宽")}` : '', canvasDisplay: canvasOn ? 'inline-block' : 'block', canvasBorder: canvasOn ? '1px solid var(--border-subtle)' : 'none', pageOuterBg: canvasOn ? 'var(--app-bg)' : 'var(--surface-1)', pageOuterPad: canvasOn ? '12px' : '0', pageAlign: canvasOn ? 'center' : 'left', docPad: 0,
  }
  const overlay = Object.entries(review.cards).map(([tabId, card]) => {
    if (!card) return null
    const own = review.reviews[tabId]
    const capture = (card.kind === 'capture' || card.kind === 'inspect') && own?.capture?.id === card.id ? own.capture : null
    const annotation = card.kind === 'annotation' ? own?.annotations.find((item) => item.id === card.id) : null
    const viewport = controller.viewport.current?.getBoundingClientRect()
    const rootBounds = root.current?.getBoundingClientRect()
    const viewportTop = viewport && rootBounds ? viewport.top - rootBounds.top : 34 + (status ? 24 : 0) + 2
    const viewportLeft = viewport && rootBounds ? viewport.left - rootBounds.left : 0
    const viewportWidth = viewport?.width || size.width
    const viewportHeight = viewport?.height || size.height - viewportTop
    const previewScale = capture?.pagePreviewSize?.width ? viewportWidth / capture.pagePreviewSize.width : 1
    const sourceRect = capture?.previewRect ?? capture?.source.rect ?? annotation?.source.rect
    const rect = sourceRect ? { x: sourceRect.x * previewScale, y: sourceRect.y * previewScale, width: sourceRect.width * previewScale, height: sourceRect.height * previewScale } : undefined
    return <div key={tabId} hidden={!review.open || tabId !== browser?.activeTabId} style={{ position: 'absolute', top: viewportTop, left: viewportLeft, width: viewportWidth, height: viewportHeight, zIndex: 45 }} onKeyDown={(event) => { if (event.key === 'Escape') review.setCard(null) }}>
      {(capture?.pagePreview || pagePreview) && <img src={capture?.pagePreview || pagePreview || ''} alt={uiText("选取时的网页")} style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />}
      <button type="button" aria-label={uiText("关闭网页选取")} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 0, padding: 0, background: 'transparent' }} onClick={() => review.setCard(null)} />
      <div style={{ position: 'absolute', left: Math.max(8, Math.min(rect?.x ?? 12, viewportWidth - 308)), top: Math.max(8, Math.min((rect?.y ?? 0) + (rect?.height ?? 0) + 8, viewportHeight - 140)), maxWidth: 'calc(100% - 16px)' }}>
        {capture && card.kind === 'capture' ? <WorkbenchAnnotation key={capture.id} tabId={tabId} attachmentTarget={{ captureId: capture.id }} mode="compose" quote={capture.text} busy={review.busy} error={review.error} onClose={() => review.setCard(null)} onSave={(input) => review.mutate({ action: 'create', captureId: capture.id, note: input.note, attachmentDraftIds: input.attachmentDraftIds }, tabId)} />
          : capture && card.kind === 'inspect' ? <BrowserInspectionTemplate values={{ b: { cardTop: '0px', cardTf: 'none', sel: capture.source.selector, dim: rect ? `${Math.round(rect.width)} × ${Math.round(rect.height)}` : '—', aName: capture.element?.name || '—', aRole: capture.element?.role || '—', aFocus: capture.element?.focusable ? '✓' : '✕' } }} />
          : annotation && card.kind === 'annotation' && card.editing ? <WorkbenchAnnotation key={annotation.id + ":edit"} tabId={tabId} attachmentTarget={{ annotationId: annotation.id }} mode="compose" quote={annotation.quote} note={annotation.note} attachments={annotation.attachments} allowEmpty busy={review.busy} error={review.error} onClose={() => review.setCard({ kind: 'annotation', id: annotation.id })} onSave={input => review.mutate({ action: 'update', annotationId: annotation.id, ...input }, tabId)} />
          : annotation ? <WorkbenchAnnotation key={annotation.id} tabId={tabId} attachmentTarget={{ annotationId: annotation.id }} mode="thread" onEdit={() => review.setCard({ kind: 'annotation', id: annotation.id, editing: true })} quote={annotation.quote} note={annotation.note} createdAt={annotation.createdAt} attachments={annotation.attachments} replies={annotation.replies} resolved={annotation.resolved} busy={review.busy} error={review.error} onClose={() => review.setCard(null)} onSave={(input) => review.mutate({ action: 'reply', annotationId: annotation.id, note: input.note, attachmentDraftIds: input.attachmentDraftIds }, tabId)} onResolve={() => { void review.mutate({ action: 'resolve', annotationId: annotation.id, resolved: true }, tabId) }} readAttachment={(attachmentId) => browserClient.request('readAnnotationAttachment', { tabId, annotationId: annotation.id, attachmentId })} saveAttachment={(attachmentId) => browserClient.request('saveAnnotationAttachment', { tabId, annotationId: annotation.id, attachmentId })} />
          : card.kind === 'list' ? <div style={{ width: 300, background: 'var(--surface-elevated)', border: '1px solid var(--border-subtle)', borderRadius: 11, boxShadow: 'var(--shadow-pop)', padding: 5 }}>{own?.annotations.map((item, index) => <div key={item.id} style={{ display: 'flex' }}><button type="button" style={{ ...menuButton, minWidth: 0, flex: 1 }} onClick={() => review.setCard({ kind: 'annotation', id: item.id })}>{index + 1} · {item.note || item.quote}{item.resolved ? uiText(" · 已解决") : ''}</button><button type="button" aria-label={uiText('加入会话草稿')} onClick={() => { void review.sendAnnotations([item]) }} style={{ ...menuButton, width: 'auto', flex: 'none' }}>＋</button></div>)}</div> : null}
      </div>
    </div>
  })
  const activeEmbeddedTab = engine === 'embedded' && browser?.activeTabId
    ? browser.tabs.find(tab => tab.id === browser.activeTabId)
    : undefined
  const tabExternalAuth = activeEmbeddedTab?.externalAuth
  const restrictedAuthProvider = engine === 'embedded' && browser?.activeTabId
    ? (tabExternalAuth?.provider ?? getRestrictedAuthProvider(browser.url))
    : null
  const authBannerKey = browser?.activeTabId && restrictedAuthProvider
    ? `${browser.activeTabId}:${tabExternalAuth ? `${tabExternalAuth.phase}:${tabExternalAuth.updatedAt}` : 'restricted'}`
    : null
  const showAuthBanner = Boolean(authBannerKey && !dismissedAuthKeys[authBannerKey])
  const externalAuthAnyBusy = Boolean(
    externalAuthTabId
    || browser?.tabs.some(tab => tab.externalAuth?.phase === 'running'),
  )
  const externalAuthBusy = Boolean(
    (externalAuthTabId && browser?.activeTabId === externalAuthTabId)
    || tabExternalAuth?.phase === 'running',
  )
  useEffect(() => {
    if (!tabExternalAuth || tabExternalAuth.phase !== 'synced' || !activeEmbeddedTab) return
    const syncKey = `${activeEmbeddedTab.id}:${tabExternalAuth.updatedAt}`
    if (lastNotifiedAuthSync.current === syncKey) return
    lastNotifiedAuthSync.current = syncKey
    const cookieCount = tabExternalAuth.importedCookies ?? 0
    notify({
      type: 'success',
      message: cookieCount > 0
        ? uiText('已同步 {{host}} 登录状态（{{n}} 项 Cookie），正在回到页面', {
          host: tabExternalAuth.targetHost,
          n: String(cookieCount),
        })
        : uiText('已同步 {{host}} 登录状态，正在回到页面', {
          host: tabExternalAuth.targetHost,
        }),
    })
  }, [activeEmbeddedTab, tabExternalAuth, uiText])
  const startExternalAuthHandoff = () => {
    const tabId = browser?.activeTabId
    if (!tabId || externalAuthAnyBusy) return
    setExternalAuthTabId(tabId)
    void runUserAction(async () => {
      await (userApi.externalAuthHandoff
        ? userApi.externalAuthHandoff({ tabId })
        : browserClient.request('externalAuthHandoff', { tabId }))
    }).finally(() => {
      setExternalAuthTabId(current => (current === tabId ? null : current))
    })
  }
  const authBannerText = externalAuthBusy
    ? uiText('已打开外部 Chrome 登录窗口{{host}}：请在其中完成登录后直接关闭该窗口，HBS 将自动同步目标站登录态并回到页面…', {
      host: tabExternalAuth?.targetHost ? `（${tabExternalAuth.targetHost}）` : '',
    })
    : tabExternalAuth?.phase === 'synced'
      ? (tabExternalAuth.importedCookies ?? 0) > 0
        ? uiText('已同步 {{host}} 登录状态（{{n}} 项 Cookie），正在回到页面', {
          host: tabExternalAuth.targetHost,
          n: String(tabExternalAuth.importedCookies ?? 0),
        })
        : uiText('已同步 {{host}} 登录状态，正在回到页面', {
          host: tabExternalAuth.targetHost,
        })
      : tabExternalAuth?.phase === 'no_cookies'
        ? uiText('未检测到 {{host}} 的新登录状态；如需登录请重新在外部 Chrome 完成后关闭窗口', {
          host: tabExternalAuth.targetHost,
        })
        : tabExternalAuth?.phase === 'error'
          ? (tabExternalAuth.message || uiText('外部 Chrome 登录同步失败，请重试'))
          : uiText(
            restrictedAuthProvider === 'Apple'
              ? 'Apple 限制在内嵌视图直接登录，可一键在外部 Chrome 窗口完成登录并自动同步回此页'
              : 'Google 限制在内嵌视图直接登录，可一键在外部 Chrome 窗口完成登录并自动同步回此页',
          )
  return <div ref={root} data-browser-surface="1" style={{ height: '100%', minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>
    {userServices.popup}
    {clearConfirm && <div className="hbs-browser-confirm-backdrop" ref={clearFocus.rootRef} onKeyDown={clearFocus.onKeyDown} onKeyDownCapture={clearFocus.onKeyDownCapture}><section role="alertdialog" aria-modal="true" aria-labelledby="hbs-browser-clear-title" className="hbs-browser-confirm"><h3 id="hbs-browser-clear-title">{uiText('清除浏览数据？')}</h3><p>{uiText('将清除 Cookie、网站数据和缓存，需要重新登录网站。下载文件、浏览历史和保存的账号将保留。')}</p>{error && <p role="alert" className="hbs-browser-download-error">{error}</p>}<footer><button type="button" ref={clearFocus.closeRef} autoFocus onClick={() => setClearConfirm(false)}>{uiText('取消')}</button><button type="button" onClick={() => { void runUserAction(async () => { await userApi.clearBrowsingData(); setClearConfirm(false) }) }}>{uiText('清除')}</button></footer></section></div>}
    {showAuthBanner && authBannerKey && (
      <div className="hbs-browser-auth-handoff" role="status">
        <span className="hbs-browser-auth-handoff-text">{authBannerText}</span>
        <div className="hbs-browser-auth-handoff-actions">
          {tabExternalAuth?.phase !== 'synced' && (
            <button
              type="button"
              className="hbs-browser-auth-handoff-btn is-primary"
              disabled={externalAuthAnyBusy}
              onClick={startExternalAuthHandoff}
            >
              {uiText(externalAuthBusy ? '等待外部窗口关闭…' : '外部 Chrome 登录并返回')}
            </button>
          )}
          <button type="button" className="hbs-browser-auth-handoff-close" aria-label={uiText('关闭提示')} onClick={() => setDismissedAuthKeys(prev => ({ ...prev, [authBannerKey]: true }))}>×</button>
        </div>
      </div>
    )}
    <div ref={surfaceBody} style={{ flex: 1, minHeight: 0 }}>
    <WorkbenchSurfaceTemplate values={values} slots={{ BrowserSidePanel: engine === 'embedded' ? <BrowserExtensionSidePanel visible={visible} /> : null, BrowserSiteInfo: engine === 'companion' ? <span style={{ fontSize: 11, color: 'var(--text-secondary)', padding: '0 6px', whiteSpace: 'nowrap' }}>{uiText((companionTab?.browser ?? companionProfile?.browser) === 'edge' ? 'Edge 伴侣' : 'Chrome 伴侣')}</span> : userServices.siteButton, BrowserAddressActions: engine === 'companion' ? null : userServices.addressActions, Sources: () => <SourcesTemplate values={{ isIcon: true, showGlobe: true, px: '14px' }} />, BrowserPage: pageTarget?.engine === 'headless' ? <HeadlessBrowserPage onContextMenu={userServices.openContext} target={pageTarget} session={headless} visible={visible} live={liveView} refreshRequest={frameRefresh} presentations={browser?.presentations} /> : pageTarget?.engine === 'companion' ? <CompanionBrowserPage target={pageTarget} profile={companionProfile} tab={companionTab} visible={visible} refreshRequest={frameRefresh} presentations={browser?.presentations} onControl={controlAction} /> : pagePreview ? <img ref={previewImage} data-browser-page-preview src={pagePreview} alt={uiText("当前网页")} style={{ display: 'block', position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', ...preview?.geometry }} /> : preview?.key === previewKey && preview.unavailable ? <span role="status" className="hbs-browser-preview-unavailable">{uiText('网页预览暂不可用')}</span> : null, BrowserOverlay: overlay,
      BrowserTools: <BrowserToolbarMenus values={values} visible={visible} mode={review.review?.mode ?? 'browse'} disabled={!browser?.active} busy={review.busy} close={closeMenus}
        preferences={preferences} presetAuto={preset.id === 'auto'} onUpdatePreferences={updatePreferences}
        onExternalAuthHandoff={engine === 'embedded' && browser?.activeTabId && browser.url && /^https?:\/\//iu.test(browser.url) ? startExternalAuthHandoff : undefined}
        externalAuthDisabled={externalAuthAnyBusy}
        onOpenDevTools={engine === 'embedded' && browser?.devToolsAvailable && browser.activeTabId ? () => {
          const tabId = browser.activeTabId!
          void runUserAction(() => userApi.openDevTools
            ? userApi.openDevTools({ tabId, mode: 'detach' })
            : browserClient.request('openDevTools', { tabId, mode: 'detach' }))
        } : undefined}
        openSettings={() => openSettings('general')} extra={<>
        {pageTarget?.engine === 'headless' && <>
          <button type="button" role="menuitem" style={menuButton} onClick={() => { setLiveView(!liveView); setMoreOpen(false) }}>{uiText(liveView ? '仅查看最近截图' : '开启实时画面')}</button>
          <button type="button" role="menuitem" style={menuButton} onClick={() => { setFrameRefresh(value => value + 1); setMoreOpen(false) }}>{uiText('刷新画面')}</button>
          <button type="button" role="menuitem" style={menuButton} onClick={() => { void runUserAction(async () => { const result = await browserClient.request('savePageScreenshot', { target: pageTarget }); if (result) notify({ type: 'success', message: uiText('截图已保存到 {{path}}', { path: result.path }) }); setMoreOpen(false) }) }}>{uiText('保存截图')}</button>
          {control?.phase === 'ended' && headless?.connected && headless.capabilities?.input && <button type="button" role="menuitem" style={menuButton} onClick={() => controlAction('takeover')}>{uiText('接管页面')}</button>}
        </>}
        {pageTarget?.engine === 'companion' && <>
          <button type="button" role="menuitem" style={menuButton} disabled={!companionTab || ['running', 'paused', 'human'].includes(companionTab.phase)} onClick={() => { setFrameRefresh(value => value + 1); setMoreOpen(false) }}>{uiText('刷新画面')}</button>
          <button type="button" role="menuitem" style={menuButton} disabled={!companionTab || ['paused', 'human'].includes(companionTab.phase)} onClick={() => { void runUserAction(async () => { const result = await browserClient.request('savePageScreenshot', { target: pageTarget }); if (result) notify({ type: 'success', message: uiText('截图已保存到 {{path}}', { path: result.path }) }); setMoreOpen(false) }) }}>{uiText('保存截图')}</button>
        </>}
        {control && control.phase !== 'ended' && <>
          {['paused', 'human'].includes(control.phase) ? <button type="button" role="menuitem" style={menuButton} onClick={() => controlAction('resume')}>{uiText('继续 AI')}</button> : <>
            <button type="button" role="menuitem" style={menuButton} disabled={control.phase === 'pausing'} onClick={() => controlAction('pause')}>{uiText('暂停此浏览器任务')}</button>
            {(engine === 'embedded' || engine === 'companion' || headless?.capabilities?.handoff) && <button type="button" role="menuitem" style={menuButton} disabled={control.phase === 'pausing'} onClick={() => controlAction('takeover')}>{uiText('接管页面')}</button>}
          </>}
        </>}
        {engine === 'embedded' && <><button type="button" role="menuitem" style={menuButton} onClick={() => { void controller.run(() => createBrowserWorkbenchTab({ sessionId: controller.sessionId, workspaceId: controller.workspaceId, bounds: controller.bounds() })); setMoreOpen(false) }}>{uiText("新建标签页")}</button>
        </>}
      </>} />,
    }} />
    </div>
    {!pageTarget && !browser?.active && headless && !headless.capabilities?.stablePages && <BrowserControlActivityView session={headless} />}
    {error && !browser?.active && <div role="alert" style={{ position: 'absolute', left: 12, right: 12, bottom: 12, color: 'var(--danger)', fontSize: 12 }}>{error}</div>}
    {visible && allowedSites !== null && createPortal(<ConfigurationTemplate values={{ v: { edShow: true, edCrumb: uiText("允许访问的站点"), edTag: uiText("浏览器"), edClose: () => setAllowedSites(null), edShowMeta: true, edNote: uiText("每行填写一个完整来源，例如 https://example.com。留空允许所有 HTTP(S) 站点；填写后，页面与其网络资源都遵循该列表。本地文件仍由文件选择器授权。"), edShowDoc: true, edHasFoot: true, edFootHint: allowedBusy ? uiText("正在保存…") : error || (preferences?.unavailable?.includes('allowedOrigins') ? uiText("部分旧规则无法读取。当前仅允许有效来源。保存会替换现行规则。") : ''), edActs: [{ label: uiText("取消"), fg: 'var(--text-secondary)', bg: 'transparent', bd: '1px solid var(--border-strong)', click: () => setAllowedSites(null) }, { label: uiText("保存"), fg: 'white', bg: 'var(--accent)', bd: 'none', click: () => { if (allowedBusy) return; setAllowedBusy(true); void runUserAction(async () => { setPreferences(await userApi.setPreferences({ allowedOrigins: allowedSites.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean) })); setAllowedSites(null) }).finally(() => setAllowedBusy(false)) } }] } }} slots={{ EditorDocument: () => <textarea aria-label={uiText("允许访问的站点，每行一个")} value={allowedSites} onChange={(event) => setAllowedSites(event.currentTarget.value)} spellCheck={false} style={{ width: '100%', minHeight: 200, resize: 'vertical', padding: 14, color: 'var(--text-primary)', background: 'var(--surface-1)', border: '1px solid var(--border-subtle)', borderRadius: 8, fontFamily: "'Cascadia Code',Consolas,monospace", fontSize: 12 }} /> }} />, document.body)}
  </div>
}
