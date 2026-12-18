// SPDX-License-Identifier: MPL-2.0
import { WorkbenchScenePreview } from './WorkbenchScenePreview'
import { StoredDeliverySide } from '../content/SentMediaDeliveries'
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { manualRoute } from '../content/manualNavigation'
import { useBrowserControlPresence } from '@/features/browser/useBrowserControlPresence'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { getSessionExtensionAssistantApp } from '@shared/extensions/extensionAssistantApp'
import { useWorkbenchStore, resolveSelectedModelOption, type Workspace } from '@/store'
import { useI18n } from '@/i18n/I18nProvider'
import { resolveActiveSessionExecutionWorkspace } from '@/features/sessions/sessionWorkspaceSelectors'
import { normalizePathKey, resolveSessionBoundWorkspace } from '@/features/workspace/workspaceDisplayNames'
import { createConversationContext } from '@/features/chat/context/conversationContext'
import { selectWorkspaceAcrossSurfaces } from '@/features/workspace/workspaceSurfaceSync'
import { useChatRuntimeTaskController } from '@/features/chat/turn-control/useChatRuntimeTaskController'
import type { PrototypeComposer } from '@/features/chat/composer/PrototypeComposer'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { resolveInlinePreviewSource } from '@/features/files/components/fileViewerFormatting'
import { WorkbenchMinimizedTemplate } from '../templates/WorkbenchMinimizedTemplate'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { PrototypeLoading } from '../shell/PrototypeLoading'
import { prototypeSidebarLayoutValues, type PrototypeSidebarLayout } from '../shell/PrototypeSidebar'
import { useWorkbenchPanelModel } from './useWorkbenchPanelModel'
import { useWorkbenchPanelSession } from './useWorkbenchPanelSession'
import { useWorkbenchFilesModel } from './useWorkbenchFilesModel'
import { useWorkbenchGitModel } from './useWorkbenchGitModel'
import { WorkbenchMediaPreview } from './WorkbenchMediaPreview'
import { WorkbenchImagePreview } from './WorkbenchImagePreview'
import { PrototypeMarkdown } from '../content/PrototypeMarkdown'
import type { RuntimeTaskCenterModel } from '@/features/runtime/runtimeTaskCenterPresentation'
import type { WorkspaceCollection } from '@shared/workspace/workspaceCollections'
import { resolveFileWorkspace, resolveSessionFileWorkspaces } from '@/features/files/fileWorkspace'
import type { WorkbenchSurface } from '@/app/workbenchStoreTypes'
import { isExtensionWorkbenchSurface } from '@/features/extensions/extensionWorkbenchViews'
import { isGenUiWorkbenchSurface } from '@/features/gen-ui/genUiWorkbenchViews'
import { GenUiWorkbenchView } from '@/features/gen-ui/GenUiInstanceHost'
import { browserSurfaceTarget, isBrowserPageSurface } from '@/features/browser/browserPageSurface'
import { browserPageViews, useBrowserPageState } from '@/features/browser/browserPageState'
import { useTerminalSessionsSync } from '@/features/terminal/terminalSessionState'
import { isTerminalSessionSurface, terminalSurfaceSessionId } from '@/features/terminal/terminalSessionSurface'
import { DEFAULT_NEW_TAB_SURFACE, isNewTabWorkbenchSurface } from '@/features/workbench/newTabSurface'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'
import { WorkbenchNewTabSurface } from './WorkbenchNewTabSurface'

const WorkbenchDockTemplate = lazy(() => import('../templates/WorkbenchDockTemplate').then((module) => ({ default: module.WorkbenchDockTemplate })))
const WorkbenchFilesContent = lazy(() => import('../templates/WorkbenchDockTemplate').then((module) => ({ default: module.WorkbenchFilesContent })))
const WorkbenchPanelTabs = lazy(() => import('../templates/WorkbenchDockTemplate').then((module) => ({ default: module.WorkbenchPanelTabs })))
const WorkbenchFloatTemplate = lazy(() => import('../templates/WorkbenchFloatTemplate').then((module) => ({ default: module.WorkbenchFloatTemplate })))
const ConfigurationSidebarTemplate = lazy(() => import('../templates/ConfigurationSidebarTemplate').then((module) => ({ default: module.ConfigurationSidebarTemplate })))
const WorkbenchFileTree = lazy(() => import('./WorkbenchFileTree').then((module) => ({ default: module.WorkbenchFileTree })))
const WorkbenchFileOverlays = lazy(() => import('./WorkbenchFileOverlays').then((module) => ({ default: module.WorkbenchFileOverlays })))
const WorkbenchOfficeDocument = lazy(() => import('./WorkbenchOfficeDocument').then((module) => ({ default: module.WorkbenchOfficeDocument })))
const OfficePreviewSwitcher = lazy(() => import('@/features/files/components/OfficePreviewSwitcher').then(module => ({ default: module.OfficePreviewSwitcher })))
const WorkbenchSourceEditor = lazy(() => import('./WorkbenchSourceEditor').then(module => ({ default: module.WorkbenchSourceEditor })))
const WorkbenchStructuredPreview = lazy(() => import('./WorkbenchStructuredPreview').then(module => ({ default: module.WorkbenchStructuredPreview })))

const PackagedSurface = lazy(() => import('@/features/extensions/PackagedWorkbenchSurface').then((module) => ({ default: module.PackagedWorkbenchSurface })))
const SessionSurface = lazy(() => import('./WorkbenchSessionSurface').then((module) => ({ default: module.WorkbenchSessionSurface })))
const LedgerSurface = lazy(() => import('./WorkbenchLedgerSurface').then((module) => ({ default: module.WorkbenchLedgerSurface })))
const TasksSurface = lazy(() => import('./WorkbenchTasksSurface').then((module) => ({ default: module.WorkbenchTasksSurface })))
const ImageCanvasSurface = lazy(() => import('./WorkbenchImageCanvasSurface').then((module) => ({ default: module.WorkbenchImageCanvasSurface })))
const ExtensionSurface = lazy(() => import('@/features/extensions/ExtensionAppView').then((module) => ({ default: module.ExtensionWorkbenchView })))
const NO_COLLECTIONS: readonly WorkspaceCollection[] = []
const ManualPanel = lazy(() => import('../content/PrototypeHelpPage').then(module => ({ default: module.ManualPanel })))

type PersistentSurface = WorkbenchSurface

/** Reparenting one DOM host preserves the actual editor/PTY/composer instance across placements. */
const surfaceScrollPositions = new WeakMap<HTMLElement, { node: HTMLElement; top: number; left: number }[]>()
function saveSurfaceScroll(host: HTMLElement) {
  surfaceScrollPositions.set(host, [...host.querySelectorAll<HTMLElement>('[data-workbench-scroll]')].map(node => ({ node, top: node.scrollTop, left: node.scrollLeft })))
}
function moveSurfaceHost(host: HTMLElement, destination: HTMLDivElement) {
  // Atomic moves retain an iframe's browsing context across placements.
  if (host.isConnected && destination.isConnected && typeof destination.moveBefore === 'function') destination.moveBefore(host, null)
  else destination.appendChild(host)
}
function SurfaceMount({ element, parking }: { element: HTMLDivElement; parking: RefObject<HTMLDivElement | null> }) {
  const target = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const container = target.current!
    return () => {
      if (!parking.current) return
      for (const host of [...container.children] as HTMLElement[]) {
        if (!host.inert) saveSurfaceScroll(host)
        host.inert = true; host.setAttribute('aria-hidden', 'true'); host.style.contentVisibility = 'hidden'
        moveSurfaceHost(host, parking.current)
      }
    }
  }, [parking])
  useLayoutEffect(() => {
    const container = target.current!
    // Tabs share one placement. Keep inactive hosts here so their layout is
    // retained at the same size, with no reparent/reset cycle on every switch.
    for (const host of [...container.children] as HTMLElement[]) if (host !== element && !host.inert) {
      saveSurfaceScroll(host)
      host.inert = true; host.setAttribute('aria-hidden', 'true'); host.style.contentVisibility = 'hidden'
    }
    Object.assign(element.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', contentVisibility: 'visible' })
    element.inert = false; element.removeAttribute('aria-hidden')
    if (element.parentNode !== container) moveSurfaceHost(element, container)
    for (const { node, top, left } of surfaceScrollPositions.get(element) ?? []) {
      node.scrollTop = top; node.scrollLeft = left
    }
  }, [element, parking])
  return <div ref={target} style={{ position: 'relative', flex: 1, height: '100%', minHeight: 0, minWidth: 0 }} />
}

/**
 * 放大工作面的进出场。母版没定这段动效（zoomTab 直接换 view），真前端自己补：放大时叠层从停靠 / 悬浮面板的
 * 矩形长到整行，收回时缩回去——这 200ms 里底下的会话、侧栏一动不动，动画结束那一刻叠层落回文档流
 * （或换成停靠面板），矩形完全重合，所以看不到任何一帧跳变。
 */
type ZoomRect = { left: number; top: number; height: number; right: number }
const ZOOM_MS = 200
const motionAllowed = () => typeof window.matchMedia === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
const nextFrame = (callback: () => void) => { if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => callback()); else setTimeout(callback, 16) }
const zoomRectOf = (rect: DOMRect): ZoomRect => ({ left: rect.left, top: rect.top, height: rect.height, right: Math.max(0, window.innerWidth - rect.right) })
const zoomVars = (a: ZoomRect, b: ZoomRect) => ({ '--hbs-zoom-a-left': `${a.left}px`, '--hbs-zoom-a-top': `${a.top}px`, '--hbs-zoom-a-height': `${a.height}px`, '--hbs-zoom-a-right': `${a.right}px`, '--hbs-zoom-b-left': `${b.left}px`, '--hbs-zoom-b-top': `${b.top}px`, '--hbs-zoom-b-height': `${b.height}px`, '--hbs-zoom-b-right': `${b.right}px` }) as CSSProperties
/**
 * 一次布局切换里不许任何 .hbs-sidebar-motion 起过渡。收回面板时停靠面板是新挂上去的，它自带的
 * @starting-style 会让它从 0 宽长出来、把会话正文往左挤 200ms——就是那个「抖一下」。标记只留两帧：
 * 第一帧新元素按标记算样式（不起过渡），第二帧摘掉标记，之后再开关面板照旧有动画。
 */
function swapLayoutWithoutMotion(mutate: () => void) {
  document.body.dataset.hbsLayoutSwap = '1'
  mutate()
  nextFrame(() => nextFrame(() => { delete document.body.dataset.hbsLayoutSwap }))
}

export function usePrototypeWorkbench({ sidebarWidth, setSidebarWidth, sidebarLayout, onQuickOpen, composerOptions, taskCenter, workspaceCollections = NO_COLLECTIONS, productWorkspace = false, standalone = false, hostChatRoute = null }: {
  sidebarWidth: number
  setSidebarWidth: (width: number) => void
  sidebarLayout?: PrototypeSidebarLayout
  onQuickOpen: () => void
  composerOptions?: ComponentProps<typeof PrototypeComposer>
  taskCenter?: RuntimeTaskCenterModel
  workspaceCollections?: readonly WorkspaceCollection[]
  standalone?: boolean
  productWorkspace?: boolean
  hostChatRoute?: string | null
}) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const ui = usePrototypeUi()
  const location = useLocation()
  const navigate = useNavigate()
  const storedPanel = useWorkbenchStore((state) => state.workbenchPanel)
  const isGenerating = useWorkbenchStore((state) => state.messages.some(message => message.role === 'assistant' && message.isComplete === false))
  const browserBusy = useBrowserControlPresence()
  const browserState = useBrowserPageState()
  const browserPages = browserPageViews(browserState)
  const terminalState = useTerminalSessionsSync()
  const currentSessionId = useWorkbenchStore((state) => state.currentSessionId)
  const selectedModel = useWorkbenchStore((state) => state.selectedModel)
  const selectedBackendType = useWorkbenchStore((state) => state.selectedBackendType)
  const thinkingTier = useWorkbenchStore((state) => state.thinkingTier)
  const models = useWorkbenchStore((state) => state.availableModels)
  const connectionStatus = useWorkbenchStore((state) => state.connectionStatus)
  const addToast = useWorkbenchStore((state) => state.addToast)
  const workspace = useWorkbenchStore(resolveActiveSessionExecutionWorkspace)
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const activeSession = useWorkbenchStore(state => selectSessionById(state, state.currentSessionId))
  const currentWorkspace = useWorkbenchStore((state) => state.currentWorkspace)
  const sessionWorktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const useWorktree = useWorkbenchStore((state) => state.useWorktree)
  const execEnvironment = useWorkbenchStore((state) => state.execEnvironment)
  const preferredWorkspaceCollectionId = useWorkbenchStore((state) => state.preferredWorkspaceCollectionId)
  const filesWorksurface = useWorkbenchStore((state) => state.filesWorksurface)
  const fileRoots = useMemo(() => resolveSessionFileWorkspaces({
    currentSessionId, sessions: activeSession ? [activeSession] : [], currentWorkspace, workspaces,
    sessionWorktrees, useWorktree, execEnvironment, preferredWorkspaceCollectionId,
  }, workspaceCollections), [currentSessionId, activeSession, currentWorkspace, workspaces, sessionWorktrees, useWorktree, execEnvironment, preferredWorkspaceCollectionId, workspaceCollections])
  const fileRootRef = useRef(fileRoots); fileRootRef.current = fileRoots
  const browseWorkspace = (filesWorksurface.editor || filesWorksurface.independentWorkspace)
    ? resolveFileWorkspace({ currentWorkspace, workspaces, sessionWorktrees, filesWorksurface }, filesWorksurface.workspacePath)
    : fileRoots.find((root) => normalizePathKey(root.path) === normalizePathKey(filesWorksurface.workspacePath ?? '')) ?? fileRoots[0] ?? null
  const treeRootChoices = useMemo(() => {
    if (!browseWorkspace || fileRoots.some((root) => normalizePathKey(root.path) === normalizePathKey(browseWorkspace.path))) {
      return fileRoots
    }
    return [browseWorkspace, ...fileRoots]
  }, [browseWorkspace, fileRoots])
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed)
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false)
  const session = useWorkbenchPanelSession()
  const chatReturnPath = hostChatRoute ?? '/'
  const routeSurface = location.pathname === '/files' ? 'files' : location.pathname === '/diff' ? 'diff' : null
  const inWorkbench = !standalone && ((storedPanel.open && storedPanel.activeSurface === 'help' && location.pathname !== '/help') || productWorkspace || Boolean(hostChatRoute) || ['/', '/chat', '/files', '/diff'].includes(location.pathname))
  const storedExpanded = storedPanel.open && storedPanel.placement === 'expanded' ? storedPanel.expandedSurface ?? storedPanel.activeSurface : null
  const expandedKind = inWorkbench ? routeSurface ?? storedExpanded : null
  // 收回要走 returnToPanel（它还管动画与路由），而它要等缩放那几个 ref 先站住，所以这里先放一个门把手。
  const leaveExpanded = useRef<() => void>(() => undefined)
  const panel = useWorkbenchPanelModel({
    browserBusy,
    terminalState,
    confirmCloseTerminal: (termSession) => ui.confirm({
      title: uiText('关闭正在运行的终端？'),
      body: uiText('「{{title}}」当前仍有命令或程序正在运行，关闭标签页将终止该终端进程。', { title: termSession.title || uiText('终端') }),
      label: uiText('终止并关闭'),
    }),
    sidebarWidth,
    sidebarCollapsed: sidebarLayout?.collapsed,
    setSidebarWidth,
    onQuickOpen,
    tooltip: ui.tip,
    onSessionPick: session.openPicker,
    onOpenSessionInMain: () => { void session.openInMain() },
    expandedSurface: expandedKind,
    onLeaveExpanded: () => leaveExpanded.current(),
  })
  const panelVisible = storedPanel.open && (panel.placement !== 'floating' || !panel.minimized)
  const filesVisible = inWorkbench && (expandedKind === 'files' || panelVisible && !expandedKind && panel.activeSurface === 'files')
  const diffVisible = inWorkbench && (expandedKind === 'diff' || panelVisible && !expandedKind && panel.activeSurface === 'diff')
  // Chat owns its own Git observation. Only the panel tabs, files and full-page
  // surfaces need this one, including badges on a minimized floating panel.
  const diff = useWorkbenchGitModel({ visible: diffVisible, summaryVisible: inWorkbench && (storedPanel.open || Boolean(routeSurface)) })
  useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent).detail
      const activeFrame = document.querySelector<HTMLIFrameElement>('[data-workbench-persistent-surface="diff"] iframe')
      if (!diffVisible || !detail || !activeFrame || detail.documentUrl !== activeFrame.src
        || detail.workspaceId !== diff.activeWorkspace?.id || (detail.sessionId ?? null) !== currentSessionId) return
      if (detail.type === 'sidebar-hold') sidebarLayout?.hold()
      else if (detail.type === 'sidebar-release') sidebarLayout?.release()
    }
    const focusFrame = () => queueMicrotask(() => { if (document.activeElement instanceof HTMLIFrameElement) setWorkspaceMenuOpen(false) })
    window.addEventListener('hbs:extension-workbench-action', receive)
    window.addEventListener('blur', focusFrame)
    return () => { window.removeEventListener('hbs:extension-workbench-action', receive); window.removeEventListener('blur', focusFrame) }
  }, [currentSessionId, diff.activeWorkspace?.id, diff.openGitPopover, diffVisible, sidebarLayout])
  const files = useWorkbenchFilesModel({ visible: filesVisible, width: expandedKind === 'files' ? Math.max(320, window.innerWidth - 46) : panel.surfaceWidth, expanded: expandedKind === 'files', ensureSideSession: session.ensureSession, tooltip: ui.tip, gitFiles: diff.gitFiles, gitWorkspacePath: diff.gitWorkspacePath, browseWorkspace })
  useEffect(() => setWorkspaceMenuOpen(false), [currentSessionId])
  const chooseFileRoot = async (next: Workspace) => {
    if (!await files.controller.handleBeforeWorkspaceChange()) return
    const currentRoots = browseWorkspace && !fileRootRef.current.some((root) => normalizePathKey(root.path) === normalizePathKey(browseWorkspace.path))
      ? [browseWorkspace, ...fileRootRef.current]
      : fileRootRef.current
    if (useWorkbenchStore.getState().currentSessionId !== currentSessionId || !currentRoots.some((root) => root.id === next.id && root.path === next.path)) return
    const keepIndependent = !fileRootRef.current.some((root) => normalizePathKey(root.path) === normalizePathKey(next.path))
    useWorkbenchStore.setState({
      filesWorksurface: {
        workspacePath: next.path,
        selectedPath: '',
        ...(keepIndependent ? { independentWorkspace: true, fallbackWorkspace: next } : {}),
        source: 'files',
        openedAt: Date.now(),
      },
    })
    setWorkspaceMenuOpen(false)
  }
  useEffect(() => {
    if (!workspaceMenuOpen) return
    const close = (event: MouseEvent) => { if (event.target instanceof Element && !event.target.closest('[data-workbench-workspace-picker]')) setWorkspaceMenuOpen(false) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setWorkspaceMenuOpen(false) }
    document.addEventListener('mousedown', close); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key) }
  }, [workspaceMenuOpen])
  const chooseWorkspace = async (next: Workspace | null) => {
    if (!await files.controller.handleBeforeWorkspaceChange()) return
    await selectWorkspaceAcrossSurfaces(next, { persistSessionPreference: false })
    useWorkbenchStore.setState((state) => ({ filesWorksurface: { ...state.filesWorksurface, workspacePath: next?.path, selectedPath: '', openedAt: Date.now() }, diffWorksurface: { ...state.diffWorksurface, workspacePath: next?.path, selectedPath: '', openedAt: Date.now() } }))
    setWorkspaceMenuOpen(false)
  }
  const currentModel = resolveSelectedModelOption(models, selectedModel, selectedBackendType)
  const openAiTasks = useCallback(() => {
    useWorkbenchStore.getState().openWorkbenchSurface('tasks', { placement: 'docked' })
    navigate(chatReturnPath)
  }, [chatReturnPath, navigate])
  const runtime = useChatRuntimeTaskController({ visible: inWorkbench && !taskCenter, isGenerating, currentSessionId, workspacePath: workspace?.path, connectionStatus, addToast, t, selectedBackendType, selectedModel, currentModel, thinkingTier,
    getConversationContextBeforeSend: (input) => composerOptions?.getConversationContextBeforeSend?.(input) ?? null,
  })
  const tasks: RuntimeTaskCenterModel = taskCenter ?? { tasks: runtime.runtimeTaskCenterPanelTasks, outputStateByTaskKey: runtime.runtimeTaskCenterOutputStateByTaskKey, onToggleTask: runtime.handleRuntimeTaskCenterToggleTask, onLoadMore: (task) => { void runtime.loadRuntimeTaskCenterOutput(task) }, onCancel: runtime.cancelProviderNeutralTask, actionKey: runtime.providerNeutralTaskActionKey, busy: runtime.providerNeutralTaskHistoryClearBusy,
    onRemove: (task) => runtime.removeProviderNeutralTaskHistory([task]), onClear: (selected = []) => runtime.removeProviderNeutralTaskHistory(selected),
    confirmClear: () => ui.confirm({ title: uiText('移除历史记录'), body: uiText('从任务面移除这些历史记录，保留原始日志；不会终止进程或确认未知结果。'), label: uiText('移除') }),
  }
  const [hosts] = useState<Partial<Record<PersistentSurface, HTMLDivElement>>>({})
  // Hot refresh can retain a registry created before a surface existed. Fill it before mounting a portal.
  const hostFor = (surface: PersistentSurface) => {
    const existing = hosts[surface]
    if (existing) { if (surface === 'session') existing.dataset.hbsLinkSession = session.sessionId ?? ''; return existing }
    const element = document.createElement('div')
    element.style.height = '100%'; element.style.minHeight = '0'; element.style.minWidth = '0'
    if (surface === 'files') { element.style.display = 'flex'; element.style.flexDirection = 'column' }
    element.dataset.workbenchPersistentSurface = surface
    if (surface === 'session') element.dataset.hbsLinkSession = session.sessionId ?? ''
    hosts[surface] = element
    return element
  }
  const parking = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { for (const element of Object.values(hosts)) if (element && !element.parentNode) parking.current?.appendChild(element) })
  const visited = useRef(new Set<PersistentSurface>())
  for (const surface of storedPanel.tabs) visited.current.add(surface)
  if (expandedKind) visited.current.add(expandedKind)
  if (storedPanel.open && panel.activeSurface === DEFAULT_NEW_TAB_SURFACE) visited.current.add(DEFAULT_NEW_TAB_SURFACE)
  const isDynamicSurface = (key: string) => (
    isExtensionWorkbenchSurface(key)
    || isGenUiWorkbenchSurface(key)
    || isBrowserPageSurface(key)
    || isTerminalSessionSurface(key)
    || isNewTabWorkbenchSurface(key)
  )
  const keepDynamicSurface = (key: string) => (
    storedPanel.tabs.includes(key as WorkbenchSurface)
    || (storedPanel.open && panel.activeSurface === key)
  )
  for (const surface of visited.current) {
    if (isDynamicSurface(surface) && !keepDynamicSurface(surface)) visited.current.delete(surface)
  }
  useLayoutEffect(() => {
    for (const key of Object.keys(hosts)) {
      if (
        (isExtensionWorkbenchSurface(key) || isGenUiWorkbenchSurface(key) || isBrowserPageSurface(key) || isTerminalSessionSurface(key) || isNewTabWorkbenchSurface(key))
        && !storedPanel.tabs.includes(key as WorkbenchSurface)
        && !(storedPanel.open && panel.activeSurface === key)
      ) {
        hosts[key]?.remove()
        delete hosts[key]
      }
    }
  }, [hosts, panel.activeSurface, storedPanel.open, storedPanel.tabs])
  const shown = (surface: PersistentSurface) => inWorkbench && (expandedKind ? expandedKind === surface : storedPanel.open && panel.activeSurface === surface && (panel.placement !== 'floating' || !panel.minimized))
  const mount = (surface: PersistentSurface) => <SurfaceMount element={hostFor(surface)} parking={parking} />
  const dockRef = useRef<HTMLDivElement>(null)
  const zoomRef = useRef<HTMLDivElement>(null)
  /** 点「放大」那一刻停靠 / 悬浮面板的矩形与它所在那一行的几何：进场要从这里长出来。只在点击时量一次，不在每次提交时强制回流。 */
  const zoomOrigin = useRef<{ from: 'dock' | 'float'; panel: ZoomRect; row: DOMRect; rail: number } | null>(null)
  const [zoomSettled, setZoomSettled] = useState<string | null>(null)
  const [zoomLeave, setZoomLeave] = useState<{ a: ZoomRect; b: ZoomRect; go: boolean } | null>(null)
  const captureZoomOrigin = () => {
    const dock = dockRef.current
    const element = dock ?? document.querySelector<HTMLElement>('[data-screen-label="悬浮会话窗口"]')
    const row = document.querySelector<HTMLElement>('[data-screen-label="功能轨"]')?.parentElement
    if (!element || !row || !motionAllowed()) { zoomOrigin.current = null; return }
    zoomOrigin.current = { from: dock ? 'dock' : 'float', panel: zoomRectOf(element.getBoundingClientRect()), row: row.getBoundingClientRect(), rail: row.firstElementChild?.getBoundingClientRect().width ?? 0 }
  }
  const entering = Boolean(expandedKind) && zoomSettled !== expandedKind && zoomOrigin.current !== null
  const transitioning = entering || zoomLeave !== null
  useEffect(() => { if (!expandedKind) { setZoomSettled(null); setZoomLeave(null); zoomOrigin.current = null } }, [expandedKind])
  const finishReturn = () => {
    const state = useWorkbenchStore.getState()
    if (expandedKind && !state.workbenchPanel.tabs.includes(expandedKind)) state.openWorkbenchSurface(expandedKind, { placement: 'docked' })
    else { state.setWorkbenchPanelPlacement('docked'); state.setWorkbenchPanelOpen(true) }
    if (!productWorkspace && location.pathname !== chatReturnPath) navigate(chatReturnPath)
  }
  const settleZoom = () => {
    if (zoomLeave?.go) { setZoomLeave(null); swapLayoutWithoutMotion(finishReturn) }
    else if (entering) { zoomOrigin.current = null; setZoomSettled(expandedKind) }
  }
  const returnToPanel = () => {
    if (zoomLeave) return
    const element = zoomRef.current
    if (expandedKind && element && !entering && motionAllowed()) {
      // 先把叠层钉在现在的位置（leave-start，不起过渡），下一次提交再让它缩向停靠面板的矩形。
      const a = zoomRectOf(element.getBoundingClientRect())
      // During the existing zoom motion only Diff's main column moves. Its
      // sidebar joins the same iframe after settlement without shifting text.
      if (expandedKind === 'diff' && !(sidebarLayout?.collapsed ?? sidebarCollapsed) && sidebarLayout?.side !== 'right') {
        a.left += (sidebarLayout?.width ?? sidebarWidth) - 4
      }
      if (panel.dockSide === 'bottom') {
        const targetHeight = Math.min(a.height, panel.dockHeight)
        setZoomLeave({ a, b: { ...a, top: a.top + a.height - targetHeight, height: targetHeight }, go: false })
        return
      }
      const dockWidth = useWorkbenchStore.getState().workbenchPanel.dockWidth
      setZoomLeave({ a, b: { ...a, left: Math.max(a.left, window.innerWidth - a.right - dockWidth) }, go: false })
      return
    }
    swapLayoutWithoutMotion(finishReturn)
  }
  useLayoutEffect(() => {
    if (!zoomLeave || zoomLeave.go) return
    zoomRef.current?.getBoundingClientRect() // 强制把 leave-start 那份样式算出来，过渡才有起点。
    setZoomLeave({ ...zoomLeave, go: true })
  }, [zoomLeave])
  const settleRef = useRef(settleZoom); settleRef.current = settleZoom
  const leaveGo = zoomLeave?.go ?? false
  useEffect(() => {
    if (!entering && !leaveGo) return
    // transitionend 丢了（窗口在后台之类）也要收场。只随阶段切换挂一次，别让流式渲染把它一直往后推。
    const timer = setTimeout(() => settleRef.current(), ZOOM_MS + 80)
    return () => clearTimeout(timer)
  }, [entering, leaveGo])
  // 关掉铺满的最后一面：只回停靠，不走 returnToPanel——它会把刚关掉的那一面又开回来（那是路由进入时才要的）。
  leaveExpanded.current = () => swapLayoutWithoutMotion(() => { useWorkbenchStore.getState().setWorkbenchPanelPlacement('docked'); if (!productWorkspace && location.pathname !== chatReturnPath) navigate(chatReturnPath) })
  // 侧栏 Chat 键：工作面板铺满时先收回再回会话。只 navigate('/') 的话，展开状态存在 store 里，
  // 回到 '/' 又会把同一个全屏面板算出来，用户看到的是「点了没反应」。
  const goChat = () => {
    if (routeSurface || storedExpanded) {
      returnToPanel()
      if (productWorkspace || hostChatRoute) navigate('/')
      return
    }
    const state = useWorkbenchStore.getState()
    const current = selectSessionById(state, state.currentSessionId)
    // A host assistant may still need to restore a different main Chat session.
    // Otherwise record ownership on this navigation, avoiding a second route commit.
    navigate('/', current && !getSessionExtensionAssistantApp(current) ? { state: { hbsSessionId: current.id } } : undefined)
  }
  const icon = (props: { path?: unknown; size?: unknown }) => <FileTypeIcon path={typeof props.path === 'string' ? props.path : ''} size={Number(props.size) || 14} />
  const tree = () => <Suspense><WorkbenchFileTree values={files.treeValues(true)} workspace={files.controller.activeWorkspace?.name ?? uiText('选择工作区')} workspacePath={files.workspacePath || undefined} menuOpen={workspaceMenuOpen} onToggleMenu={() => setWorkspaceMenuOpen(!workspaceMenuOpen)}
    choices={treeRootChoices.map((entry) => ({ name: entry.name, path: entry.path, active: normalizePathKey(entry.path) === normalizePathKey(files.workspacePath), pick: () => { void chooseFileRoot(entry).catch((failure) => ui.notify(String(failure), 'error')) } }))}
    onNewFile={files.startNewFile} onImportExternal={() => { void files.importExternalFromPicker() }} onDropExternalFiles={(droppedFiles, targetParent) => { void files.dropExternalFiles(droppedFiles, targetParent) }} onMoveOrCopyEntry={files.moveOrCopyTreeEntry} filter={files.treeFilter} onFilterChange={files.setTreeFilter} filterNotice={files.filterNotice} onContextMenu={files.treeContextMenu} /></Suspense>
  const imageSource = files.file?.kind === 'image' ? resolveInlinePreviewSource(files.file) : null
  const fileSlots = {
    PreviewActions: <span ref={files.setPreviewControlsHost} style={{ display: 'flex', flex: 'none' }} />,
    FileIcon: icon,
    FileTree: tree,
    OfficePreview: ({ children }: { children: React.ReactNode }) => files.file ? <Suspense fallback={<PrototypeLoading />}><OfficePreviewSwitcher key={`${files.workspacePath}\n${files.file.path}`}
      ref={files.documentPreview} toolbarHost={files.previewControlsHost} contentActions={() => [{ label: uiText('重新加载'), click: files.office.reload }]}
      file={files.file} workspacePath={files.workspacePath} operationContext={files.controller.workspaceFileOperationContext} visible={filesVisible} onModeChange={files.clearSelection}
      content={() => files.office.data ? children : <div role={files.office.error ? 'alert' : 'status'} style={{ padding: 24 }}>{files.office.error || uiText('正在读取文件…')}</div>} /></Suspense> : children,
    Blocks: () => <div style={{ maxWidth: 720, margin: '0 auto', padding: '16px 14px 48px' }}>{files.office.data?.kind === 'document' ? <WorkbenchOfficeDocument nodes={files.office.data.nodes} warnings={files.office.data.warnings} /> : <PrototypeMarkdown content={files.markdownContent} workspaceRoot={files.workspacePath || undefined} relativePath={files.path} sessionId={currentSessionId ?? undefined} />}</div>,
    ImageStage: files.values.isImageState && files.file ? <WorkbenchImagePreview key={files.workspacePath} file={files.file} workspacePath={files.workspacePath} sessionId={currentSessionId} operationContext={files.controller.workspaceFileOperationContext} previewRef={files.documentPreview} treeNodes={files.controller.worksurfaceTree} onSelectSibling={files.selectFile} expanded={expandedKind === 'files'} onRefresh={async () => { await files.controller.loadFileContent(files.workspacePath, files.path || files.file!.path) }} /> : null,
    ImageContent: imageSource ? <img src={imageSource} alt={files.file?.path} style={{ width: '100%', height: '100%', objectFit: 'contain' }} /> : null,
    MediaContent: files.isScene && files.file ? <WorkbenchScenePreview key={JSON.stringify([files.workspacePath, files.file.path, currentSessionId])}
      treeNodes={files.controller.worksurfaceTree} onSelectSibling={files.selectFile}
      source={{ workspacePath: files.workspacePath, relativePath: files.file.path }}
      visible={filesVisible} context={files.controller.workspaceFileOperationContext} target={{ sessionId: currentSessionId, scope: 'main' }} />
      : files.file && (files.file.kind === 'pdf' || files.file.kind === 'audio' || files.file.kind === 'video') ? <WorkbenchMediaPreview key={`${files.workspacePath}\n${files.file.kind === 'pdf' ? `pdf:${files.file.path}` : files.file.kind}`} file={files.file} workspacePath={files.workspacePath} operationContext={files.controller.workspaceFileOperationContext} previewRef={files.documentPreview} treeNodes={files.controller.worksurfaceTree} onSelectSibling={files.selectFile} toolbarHost={files.previewControlsHost} visible={filesVisible} onRefresh={async () => { await files.controller.loadFileContent(files.workspacePath, files.path || files.file!.path) }} /> : null,
    StructuredContent: files.file && files.structuredKind ? <Suspense fallback={<PrototypeLoading />}><WorkbenchStructuredPreview key={`${files.workspacePath}\n${files.file.path}\n${files.structuredKind}`} kind={files.structuredKind} file={files.file} workspacePath={files.workspacePath} sessionId={currentSessionId} previewRef={files.documentPreview} /></Suspense> : null,
  }
  const panelValues = { ...panel.values, ...files.values, panelIsDiff: false, panelIsSurface: panel.values.panelIsSurface || panel.activeSurface === 'diff', panelTabs: panel.values.panelTabs?.map((tab) => tab.key === 'diff' ? { ...tab, hasBadge: Boolean(diff.diffCount), badge: diff.diffCount } : tab), quickOpen: onQuickOpen,
    zoomTab: () => { captureZoomOrigin(); panel.values.zoomTab() } }
  // A single mount location survives tab changes; only the owned DOM host moves.
  const activeSurface = expandedKind ?? panel.activeSurface
  const panelSlots = { ...fileSlots, SurfaceContent: activeSurface ? mount(activeSurface) : null }
  const interactions = (content: React.ReactNode) => <div onPointerUp={filesVisible ? files.captureSelection : undefined} onKeyUp={filesVisible ? files.captureSelection : undefined} style={{ display: 'contents' }}>{content}</div>
  // Files and changes can own the main route while the reader owns a separate dock.
  const manualAlongsideRoute = Boolean(routeSurface && storedPanel.open && storedPanel.activeSurface === 'help' && storedPanel.placement === 'docked')
  const canDisplayPanel = inWorkbench && (!expandedKind || manualAlongsideRoute)
  const dockSlots = manualAlongsideRoute ? { ...panelSlots, SurfaceContent: mount('help') } : panelSlots
  const dockValues = manualAlongsideRoute ? {
    ...panelValues, panelZoomed: false,
    panelTabs: panelValues.panelTabs?.filter(tab => tab.key === 'help').map(tab => ({
      ...tab, activeFlag: '1', showLabel: true, bg: 'var(--selected)', color: 'var(--text-primary)',
      click: () => {}, close: () => useWorkbenchStore.getState().closeWorkbenchSurface('help'),
    })),
    zoomTab: () => navigate(manualRoute(storedPanel.helpDocument?.path, storedPanel.helpDocument?.anchor)),
  } : panelValues
  const dockOpen = canDisplayPanel && storedPanel.open && panel.placement === 'docked'
  const dockVisited = useRef(false)
  if (dockOpen) dockVisited.current = true
  // 进出场期间底下的行要保持停靠时的布局：叠层盖住的是「会话 + 停靠面板」，所以面板的位置先用一块同宽的空位占着，
  // 动画结束换成真面板时矩形不变。从悬浮窗放大的那次底下本来就没有停靠面板，不占。
  const isBottomDock = panel.dockSide === 'bottom'
  const dock = transitioning ? (zoomLeave || zoomOrigin.current?.from === 'dock' ? <div data-workbench-dock-spacer style={isBottomDock ? { flex: 'none', width: '100%', height: panel.dockHeight } : { flex: 'none', width: storedPanel.dockWidth }} /> : null)
    : canDisplayPanel && panel.placement === 'docked' && dockVisited.current ? <div ref={dockRef} className="hbs-sidebar-motion hbs-workbench-dock-motion" data-dock-side={panel.dockSide} data-closed={!dockOpen || undefined} inert={!dockOpen} aria-hidden={!dockOpen || undefined} style={{ '--hbs-dock-width': `${storedPanel.dockWidth}px`, '--hbs-dock-height': `${panel.dockHeight}px` } as CSSProperties}>
    <Suspense fallback={<PrototypeLoading />}>{interactions(<WorkbenchDockTemplate values={{ ...dockValues, dockWidthPx: 'var(--hbs-dock-width)', dockHeightPx: 'var(--hbs-dock-height)' }} slots={dockSlots} />)}</Suspense>
  </div> : null
  // 放大态的头部一律是面板 tab 栏：Files / Diff 的全页也挂同一条（PROMPT-W5轮）。
  // 停靠是 44 + 32，放大也是 44 + 32（两张页的顶栏已经收成 32），所以收回时行数不变、正文不跳；
  // 收回钮就是「放大」那一颗原地换的图标钮，位置也不动。
  // 在 /files、/diff 这两条真路由上点别的 tab 不是死点击：openWorkbenchSurface 会把 activeView 置回 'chat'，
  // PrototypeNavigationSync 据此 navigate('/')，于是 expandedKind 从路由交回 store，铺满的那一面跟着换。
  const zoomedTabs = () => <Suspense fallback={<div style={{ flex: 'none', height: 44 }} />}><WorkbenchPanelTabs values={{ ...panelValues, panelZoomed: true, zoomTab: returnToPanel, tipZoom: ui.tip(uiText('收回工作面板')) }} /></Suspense>
  const layout = sidebarLayout ?? { width: sidebarWidth, collapsed: sidebarCollapsed, peek: false, hold: () => undefined, release: () => undefined }
  const viewedWorkspace = expandedKind === 'diff' ? diff.activeWorkspace : files.controller.activeWorkspace
  const diffInset = layout.collapsed || transitioning ? 0 : layout.width - 4
  const sidebar = null
  const diffPicker = expandedKind === 'diff' && !transitioning && (!layout.collapsed || layout.peek) ? <div data-diff-picker-overlay style={{ position:'absolute',left:0,top:0,bottom:0,width:layout.width-4,zIndex:30,pointerEvents:'none' }}>
    <style>{'[data-diff-picker-overlay] button{pointer-events:auto}'}</style>
    <div data-workbench-workspace-picker style={{ display: 'contents' }}><ConfigurationSidebarTemplate values={{ ...prototypeSidebarLayoutValues({ ...layout, collapsed: false, peek: false }), knowledgeSidebarDisplay: 'block', showWorkspacePicker: true, workspace: viewedWorkspace?.name ?? uiText('选择工作区'), wsShowInitial: Boolean(viewedWorkspace), wsInitial: viewedWorkspace?.name.slice(0, 1), wsBrandLight: !viewedWorkspace, showNewButton: false, newLabel: uiText('新建文件'), newClick: files.startNewFile, toggleWsMenu: () => setWorkspaceMenuOpen(!workspaceMenuOpen), closeWsMenu: () => setWorkspaceMenuOpen(false), wsMenuOpen: workspaceMenuOpen, wsOptions: workspaces.filter((entry) => entry.kind !== 'worktree').map((entry) => ({ name: entry.name, meta: entry.path, active: entry.path === viewedWorkspace?.path, pick: () => { void chooseWorkspace(entry).catch((failure) => ui.notify(String(failure), 'error')) } })), wsDetachClick: () => { void chooseWorkspace(null).catch((failure) => ui.notify(String(failure), 'error')) }, wsNewClick: () => { setWorkspaceMenuOpen(false); void files.controller.handleConnectWorkspace().catch((failure) => ui.notify(String(failure), 'error')) } }} slots={{}} /></div>
  </div> : null
  const expanded = expandedKind === 'files' ? <WorkbenchDockTemplate values={{ ...panelValues, dockWidthPx: '100%', panelZoomed: true, zoomTab: returnToPanel, tipZoom: ui.tip(uiText('收回工作面板')) }} slots={panelSlots} />
    : expandedKind === 'diff' ? <div style={{height:'100%',position:'relative',display:'flex',flex:1,minWidth:0,minHeight:0}}>
      {mount('diff')}{diffPicker}<div style={{position:'absolute',left:diffInset,right:0,top:0,height:44,zIndex:20}}>{zoomedTabs()}</div>
    </div>
    : expandedKind ? <WorkbenchDockTemplate values={{ ...panelValues, dockWidthPx: '100%', panelZoomed: true, zoomTab: returnToPanel, tipZoom: ui.tip(uiText('收回工作面板')) }} slots={panelSlots} /> : null
  const sideComposer: ComponentProps<typeof PrototypeComposer> | null = composerOptions ? { ...composerOptions, prepareSessionBeforeSend: session.prepareSessionBeforeSend, ensureSessionBeforeSend: session.ensureSession,
    getConversationContextBeforeSend: (input) => { const state = useWorkbenchStore.getState(); const target = selectSessionById(state, input.sessionId); const workspace = target ? resolveSessionBoundWorkspace(target, state.workspaces, state.sessionWorktrees) : state.currentWorkspace; return createConversationContext({ surface: 'surface-side-panel', workspace, lifecycle: { kind: 'session' }, now: input.now }) },
  } : null
  const floating = <>
    <div ref={parking} inert aria-hidden="true" data-workbench-parking="true" style={{ position: 'fixed', width: 0, height: 0, overflow: 'clip', contentVisibility: 'hidden' }} />
    {[...visited.current].map((surface) => createPortal(<WorkbenchErrorBoundary boundaryName={`surface:${surface}`} resetKeys={[currentSessionId, workspace?.path]}><Suspense fallback={<PrototypeLoading />}>
      {surface === 'browser' && <PackagedSurface moduleId="browser" visible={shown('browser')} layoutKey={panel.layoutKey} />}
      {isBrowserPageSurface(surface) && <PackagedSurface moduleId="browser" instanceId={surface} sessionId={browserPages.find(page => page.surface === surface)?.sessionId ?? null} workspaceId={browserPages.find(page => page.surface === surface)?.workspaceId} visible={shown(surface)} layoutKey={panel.layoutKey} context={{ pageTarget: browserSurfaceTarget(surface) }} />}
      {surface === 'terminal' && <PackagedSurface moduleId="terminal" visible={shown('terminal')} narrow={panel.surfaceWidth < 380} />}
      {isTerminalSessionSurface(surface) && <PackagedSurface moduleId="terminal" instanceId={surface} visible={shown(surface)} narrow={panel.surfaceWidth < 380} context={{ pinnedSessionId: terminalSurfaceSessionId(surface) }} />}
      {isNewTabWorkbenchSurface(surface) && <WorkbenchNewTabSurface surface={surface} visible={shown(surface)} zoomed={Boolean(expandedKind)} workspace={browseWorkspace ?? workspace ?? null} diffCount={diff.diffCount} tasks={tasks.tasks} />}
      {surface === 'session' && sideComposer && <SessionSurface visible={shown('session')} sessionId={session.sessionId} composer={sideComposer} onSessionPicker={() => session.openPicker()} />}
      {surface === 'help' && <ManualPanel />}
      {surface === 'ledger' && (
        <LedgerSurface
          visible={shown('ledger')}
          sessionId={storedPanel.ledgerSessionId ?? currentSessionId}
          primarySessionId={currentSessionId}
          sideSessionId={
            storedPanel.tabs.includes('session')
            && storedPanel.sessionId
            && storedPanel.sessionId !== currentSessionId
              ? storedPanel.sessionId
              : null
          }
          onSelectSessionId={(nextId) => useWorkbenchStore.getState().setWorkbenchPanelLedgerSession(nextId)}
        />
      )}
      {surface === 'tasks' && <TasksSurface key={`${currentSessionId ?? ''}:${workspace?.path ?? ''}`} visible={shown('tasks')} expanded={expandedKind === 'tasks'} model={tasks} />}
      {surface === 'images' && <ImageCanvasSurface visible={shown('images')} expanded={expandedKind === 'images'} sessionId={currentSessionId} workspaceRoot={workspace?.path} composerOptions={composerOptions} />}
      {surface === 'diff' && <PackagedSurface moduleId="diff" visible={shown('diff')} workspaceId={diff.activeWorkspace?.id} layoutKey={panel.layoutKey} context={{ ...diff.appContext, expanded:expandedKind==='diff', floating:panel.placement==='floating', transitioning, sidebarWidth:layout.width, sidebarCollapsed:layout.collapsed, sidebarPeek:layout.peek }} />}
      {surface === 'files' && <StoredDeliverySide visible={shown('files')}>{filesWorksurface.editor ? <WorkbenchSourceEditor controller={files.controller} mutations={files.mutations} visible={shown('files')} /> : interactions(<WorkbenchFilesContent values={{ ...panelValues, ...files.values }} slots={fileSlots} />)}</StoredDeliverySide>}
      {isExtensionWorkbenchSurface(surface) && storedPanel.extensionViews?.[surface] && <ExtensionSurface instance={storedPanel.extensionViews[surface]} />}
      {isGenUiWorkbenchSurface(surface) && storedPanel.genUiViews?.[surface] && <GenUiWorkbenchView instance={storedPanel.genUiViews[surface]} />}
    </Suspense></WorkbenchErrorBoundary>, hostFor(surface), surface))}
    {canDisplayPanel && storedPanel.open && panel.placement === 'floating' ? panel.minimized ? <WorkbenchMinimizedTemplate values={{ floatRestore: panel.restore, bindShort: String(panel.values.panelSessTitle ?? uiText('会话')) }} /> : interactions(<WorkbenchFloatTemplate values={dockValues} slots={dockSlots} />) : null}
    {session.picker}
    {diff.gitPopover}
    <WorkbenchErrorBoundary boundaryName="file-overlays" resetKeys={[files.workspacePath, files.path]}><Suspense>{filesVisible && <WorkbenchFileOverlays model={files} visible />}</Suspense></WorkbenchErrorBoundary>

  </>
  // 进场：从面板矩形到这一行减去功能轨（Diff 再减二级侧栏）；退场缩回停靠面板的矩形。
  const zoomEnter = entering && zoomOrigin.current ? zoomVars(zoomOrigin.current.panel, { left: zoomOrigin.current.row.left + zoomOrigin.current.rail + (expandedKind === 'diff' && !layout.collapsed ? layout.width - 4 : 0), top: zoomOrigin.current.row.top, height: zoomOrigin.current.row.height, right: Math.max(0, window.innerWidth - zoomOrigin.current.row.right) }) : null
  const zoomMode = entering ? 'enter' : zoomLeave ? (zoomLeave.go ? 'leave' : 'leave-start') : undefined
  const expandedNode = expanded ? <div ref={zoomRef} className="hbs-zoom-motion" data-zoom={zoomMode} style={zoomEnter ?? (zoomLeave ? zoomVars(zoomLeave.a, zoomLeave.b) : undefined)} onTransitionEnd={(event) => { if (event.target === event.currentTarget && event.propertyName === 'left') settleZoom() }}>
    <Suspense fallback={<PrototypeLoading />}>{expanded}</Suspense>
  </div> : null
  const taskActivity = useMemo(() => ({ sessionId: currentSessionId, tasks: tasks.tasks, onOpen: openAiTasks }), [currentSessionId, openAiTasks, tasks.tasks])
  return { dock, floating: <Suspense>{floating}</Suspense>, expanded: expandedNode, transitioning, sidebar: sidebar ? <Suspense fallback={<div style={{ flex: 'none', width: layout.collapsed ? 0 : sidebarWidth - 4 }} />}>{sidebar}</Suspense> : null, visibleSessionId: shown('session') ? session.sessionId : null, activeSurface: panel.activeSurface, expandedKind, openGitPopover: diff.openGitPopover, startNewFile: files.startNewFile, newSideSession: session.createSession, floatPanel: panel.floatPanel, returnToPanel, goChat, panel, files, diff, runtime, session, taskActivity }
}
