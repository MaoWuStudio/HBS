// SPDX-License-Identifier: MPL-2.0
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useEffect, useRef, useState, type SyntheticEvent } from 'react'
import type { BuiltinWorkbenchSurface, WorkbenchPanelBounds, WorkbenchSurface } from '@/app/workbenchStoreTypes'
import { useWorkbenchStore } from '@/store'
import { useBuiltinModules } from '@/features/extensions/BuiltinModuleRegistry'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { closeExtensionWorkbenchSurface, isExtensionWorkbenchSurface, openExtensionWorkbenchView } from '@/features/extensions/extensionWorkbenchViews'
import { isGenUiWorkbenchSurface } from '@/features/gen-ui/genUiWorkbenchViews'
import { isBuiltinModuleId } from '@shared/extensions/builtinModules'
import { isStandaloneExtensionSurfaceApp } from '@shared/extensions/workbenchPackages'
import type { TerminalWorkbenchSession, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import { resolveActiveWorkbenchSurface, WORKBENCH_SURFACE_REGISTRY } from '@/features/workbench/workbenchSurfaceRegistry'
import { useWorkbenchCommands } from '@/features/commands/workbenchCommands'
import { getSessionParentSessionId } from '@/features/sessions/sessionVisibility'
import type { WorkbenchDockTemplateValues } from '../templates/WorkbenchDockTemplate'
import type { WorkbenchFloatTemplateValues } from '../templates/WorkbenchFloatTemplate'
import { fitWorkbenchFloatingBounds, fitWorkbenchLayout, MIN_WORKBENCH_PANEL_WIDTH, MIN_WORKBENCH_CHAT_WIDTH } from './workbenchLayout'
import { DEFAULT_WORKBENCH_DOCK_HEIGHT, DEFAULT_WORKBENCH_SIDEBAR_WIDTH, MIN_WORKBENCH_DOCK_HEIGHT, readWorkbenchWidthIntents, resolveDefaultWorkbenchDockWidth, writeWorkbenchWidthIntent } from './workbenchLayoutPreferences'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { browserPageViews, useBrowserPageState } from '@/features/browser/browserPageState'
import { isBrowserPageSurface } from '@/features/browser/browserPageSurface'
import { closeWorkbenchTerminalTab, isTerminalSessionBusy, selectWorkbenchTerminalTab } from '@/features/terminal/terminalSessionState'
import { isTerminalSessionSurface, terminalSurfaceSessionId } from '@/features/terminal/terminalSessionSurface'
import {
  clearNewTabSurfaceState,
  createNewTabWorkbenchSurface,
  DEFAULT_NEW_TAB_SURFACE,
  isNewTabBlank,
  isNewTabWorkbenchSurface,
  requestNewTabInputFocus,
} from '@/features/workbench/newTabSurface'

const SURFACE_PRESENTATION: Record<BuiltinWorkbenchSurface, { name: string; title: string; p1: string; p2: string; shortcut: string }> = {
  diff: { name: '变更', title: '审阅变更', p1: 'M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', p2: 'M13 6h3a2 2 0 0 1 2 2v7M11 18H8a2 2 0 0 1-2-2V9', shortcut: 'Ctrl+Shift+G' },
  files: { name: '文件', title: '文件', p1: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', p2: 'M14 2v4a2 2 0 0 0 2 2h4', shortcut: 'Ctrl+P' },
  session: { name: '会话', title: '会话', p1: 'M6 3v10a3 3 0 0 0 3 3h9', p2: 'M15 13l3 3-3 3', shortcut: 'Ctrl+Alt+S' },
  terminal: { name: '终端', title: '终端', p1: 'm4 17 6-6-6-6', p2: 'M12 19h8', shortcut: 'Ctrl+`' },
  browser: { name: '浏览器', title: '浏览器', p1: 'M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20z', p2: 'M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z', shortcut: 'Ctrl+T' },
  help: { name: '使用说明', title: '使用说明', p1: 'M12 5c-3-2-7-2-10-1v15c4-1 7-1 10 1', p2: 'M12 5c3-2 7-2 10-1v15c-4-1-7-1-10 1V5', shortcut: '' },
  ledger: { name: '上下文账本', title: '上下文账本', p1: 'M22 12h-4l-3 9L9 3l-3 9H2', p2: '', shortcut: 'Ctrl+Alt+L' },
  tasks: { name: '任务', title: '任务', p1: 'M13 6h8M13 12h8M13 18h8', p2: 'm3 7 2 2 4-4m-6 8 2 2 4-4', shortcut: 'Ctrl+Alt+K' },
  images: { name: '图像画布', title: '图像画布', p1: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z', p2: 'm21 15-5-5L5 21M9 9h.01', shortcut: 'Ctrl+Alt+I' },
}
type DragState = { mode: 'dock' | 'move' | 'resize'; dockElement?: HTMLElement | null; fittedWidth?: number; dockAxis?: 'width' | 'height'; x: number; y: number; dockWidth: number; dockHeight: number; sidebarIntent: number; intent?: number; heightIntent?: number; bounds: WorkbenchPanelBounds; cursor: string; userSelect: string }

function clampWorkbenchDockHeight(height: number, viewportHeight: number): number {
  const maxHeight = Math.max(MIN_WORKBENCH_DOCK_HEIGHT, (viewportHeight || 800) - 36 - 180)
  return Math.min(Math.max(MIN_WORKBENCH_DOCK_HEIGHT, Math.round(height || DEFAULT_WORKBENCH_DOCK_HEIGHT)), maxHeight)
}
export interface WorkbenchPanelModelOptions {
  browserBusy?: boolean
  terminalState?: TerminalWorkbenchState | null
  confirmCloseTerminal?: (session: TerminalWorkbenchSession) => Promise<boolean>
  sidebarWidth: number
  sidebarCollapsed?: boolean
  setSidebarWidth: (width: number) => void
  onSessionPick: (event: SyntheticEvent<HTMLElement>) => void
  onOpenSessionInMain: () => void
  onQuickOpen: () => void
  tooltip?: (label: string, shortcut?: string) => { enter: (event: SyntheticEvent<HTMLElement>) => void; leave: () => void }
  /** 铺满整行的那一面。路由直接进的全页（/files、/diff）store 里可能还没这条 tab，补一条给它，放大态的 tab 栏才不会是空的。 */
  expandedSurface?: WorkbenchSurface | null
  /** 关掉铺满的最后一面：交给宿主收回（它还要把路由退回会话）。 */
  onLeaveExpanded?: () => void
}

/** Panel state follows the prototype's model; tab contents keep their own owners. */
export function useWorkbenchPanelModel(options: WorkbenchPanelModelOptions) {
  const uiText = usePrototypeText()
  const theme = useThemeOptional()
  const panel = useWorkbenchStore((state) => state.workbenchPanel)
  const dockSide = panel.activeSurface === 'help' ? 'right' : theme?.dockSide ?? 'right'
  const storedCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed)
  const collapsed = options.sidebarCollapsed ?? storedCollapsed
  const [windowWidth, setWindowWidth] = useState(window.innerWidth)
  const [dockHeight, setDockHeight] = useState(() => clampWorkbenchDockHeight(
    readWorkbenchWidthIntents().dockHeight ?? DEFAULT_WORKBENCH_DOCK_HEIGHT,
    typeof window !== 'undefined' ? window.innerHeight : 800,
  ))
  const placement = panel.placement === 'docked' && windowWidth < 800 ? 'floating' : panel.placement
  const boundSession = useWorkbenchStore((state) => selectSessionById(state, state.workbenchPanel.sessionId ?? state.currentSessionId))
  const sessionTitle = boundSession?.title || uiText('新对话')
  // 悬浮窗会话行「跟随「…」」里的主会话；面板挂的是顶层会话、或父会话不在列表里时没有这一段。
  const parentSessionId = boundSession ? getSessionParentSessionId(boundSession) : null
  const parentSession = useWorkbenchStore((state) => parentSessionId ? state.sessions.find((session) => session.id === parentSessionId) : undefined)
  const { snapshot } = useBuiltinModules()
  const { extensions } = useInstalledExtensions()
  const browser = useBrowserPageState()
  const pages = browserPageViews(browser)
  const commands = useWorkbenchCommands()
  const activeSurface = resolveActiveWorkbenchSurface(panel, snapshot)
  const enabled = (surface: WorkbenchSurface) => isBrowserPageSurface(surface)
    ? snapshot.modules.browser
    : isTerminalSessionSurface(surface)
      ? snapshot.modules.terminal
      : !isBuiltinModuleId(surface) || snapshot.modules[surface]
  const storedTabs = panel.tabs.filter(enabled)
  // 被关掉的内建模块（变更 / 浏览器 / 终端）不能靠这条合成 tab 活回来，过同一道闸。
  const expandedTab = options.expandedSurface && enabled(options.expandedSurface) ? options.expandedSurface : null
  const tabs = expandedTab && !storedTabs.includes(expandedTab) ? [...storedTabs, expandedTab] : storedTabs
  const effectiveTabs: WorkbenchSurface[] = tabs.length ? tabs : [DEFAULT_NEW_TAB_SURFACE]
  const effectiveActiveSurface: WorkbenchSurface = activeSurface ?? DEFAULT_NEW_TAB_SURFACE
  const [menuOpen, setMenuOpen] = useState(false)
  const [minimized, setMinimized] = useState(false)
  useEffect(() => {
    if (panel.open && panel.activeSurface === 'help') setMinimized(false)
  }, [panel.open, panel.activeSurface, panel.helpDocument])
  const [seamHover, setSeamHover] = useState(false)
  const drag = useRef<DragState | null>(null)
  const optionsRef = useRef(options)
  optionsRef.current = options
  // 放大态是这张面板铺满整行：tab 栏照旧，点 tab 换的是铺满的那一面。铺满的那一面是 expandedSurface——
  // Files 从路由放大时后台还能把 activeSurface 换成别的（截图选侧边会话当回落目的地），高亮和内容块都跟铺满的走。
  const zoomed = placement === 'expanded' || Boolean(expandedTab)
  const shownSurface = expandedTab ?? (zoomed && panel.expandedSurface && effectiveTabs.includes(panel.expandedSurface) ? panel.expandedSurface : effectiveActiveSurface)
  const surfaceWidth = zoomed
    ? windowWidth
    : placement === 'floating'
      ? panel.floatingBounds.width
      : dockSide === 'bottom'
        ? Math.max(MIN_WORKBENCH_PANEL_WIDTH, windowWidth - 46 - (collapsed ? 0 : options.sidebarWidth))
        : panel.dockWidth
  const setPlacement = useWorkbenchStore((state) => state.setWorkbenchPanelPlacement)
  const setOpen = useWorkbenchStore((state) => state.setWorkbenchPanelOpen)
  const setBounds = useWorkbenchStore((state) => state.setWorkbenchPanelFloatingBounds)
  const setDockWidth = useWorkbenchStore((state) => state.setWorkbenchPanelDockWidth)
  const openSurface = useWorkbenchStore((state) => state.openWorkbenchSurface)
  const closeSurface = useWorkbenchStore((state) => state.closeWorkbenchSurface)

  const resetDockSize = () => {
    const current = useWorkbenchStore.getState()
    if (dockSide === 'bottom') {
      if (!writeWorkbenchWidthIntent('dockHeight')) current.addToast({ type: 'error', message: uiText('未能保存布局宽度。') })
      setDockHeight(clampWorkbenchDockHeight(DEFAULT_WORKBENCH_DOCK_HEIGHT, window.innerHeight))
      return
    }
    if (!writeWorkbenchWidthIntent('dock')) current.addToast({ type: 'error', message: uiText('未能保存布局宽度。') })
    const fitted = fitWorkbenchLayout({ winW: window.innerWidth, sbW: readWorkbenchWidthIntents().sidebar ?? DEFAULT_WORKBENCH_SIDEBAR_WIDTH, dockW: resolveDefaultWorkbenchDockWidth(current.workbenchPanel.activeSurface), collapsed: current.sidebarCollapsed, docked: true, prefer: 'dock' })
    setDockWidth(fitted.dockW)
    optionsRef.current.setSidebarWidth(fitted.sbW)
  }
  useEffect(() => {
    let frameId: number | null = null
    let pendingEvent: MouseEvent | null = null
    const applyMove = (event: MouseEvent) => {
      const start = drag.current
      if (!start) return
      const dx = event.clientX - start.x
      const dy = event.clientY - start.y
      if (start.mode === 'dock') {
        if (start.dockAxis === 'height') {
          const nextHeight = clampWorkbenchDockHeight(start.dockHeight - dy, window.innerHeight)
          start.heightIntent = nextHeight
          start.dockElement?.style.setProperty('--hbs-dock-height', `${nextHeight}px`)
          return
        }
        const current = useWorkbenchStore.getState()
        start.intent = Math.min(Math.max(MIN_WORKBENCH_PANEL_WIDTH, start.dockWidth - dx), Math.max(MIN_WORKBENCH_PANEL_WIDTH, window.innerWidth - 47 - MIN_WORKBENCH_CHAT_WIDTH - (current.sidebarCollapsed ? 0 : 210)))
        const fitted = fitWorkbenchLayout({ winW: window.innerWidth, sbW: start.sidebarIntent, dockW: start.intent, collapsed: current.sidebarCollapsed, docked: true, prefer: 'dock' })
        start.fittedWidth = fitted.dockW
        start.dockElement?.style.setProperty('--hbs-dock-width', `${fitted.dockW}px`)
        if (optionsRef.current.sidebarWidth !== fitted.sbW) optionsRef.current.setSidebarWidth(fitted.sbW)
      } else {
        const next = start.mode === 'move' ? { ...start.bounds, x: start.bounds.x + dx, y: start.bounds.y + dy } : { ...start.bounds, width: start.bounds.width + dx, height: start.bounds.height + dy }
        setBounds(fitWorkbenchFloatingBounds(next, window.innerWidth, window.innerHeight))
      }
    }
    const move = (event: MouseEvent) => {
      if (!drag.current) return
      if (frameId !== null) {
        pendingEvent = event
        return
      }
      applyMove(event)
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        if (!pendingEvent) return
        const latest = pendingEvent
        pendingEvent = null
        applyMove(latest)
      })
    }
    const finish = () => {
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId)
        frameId = null
      }
      if (pendingEvent) {
        const latest = pendingEvent
        pendingEvent = null
        applyMove(latest)
      }
      if (!drag.current) return
      if (drag.current.mode === 'dock') {
        if (drag.current.fittedWidth !== undefined) setDockWidth(drag.current.fittedWidth)
        if (drag.current.heightIntent !== undefined) setDockHeight(drag.current.heightIntent)
        if (drag.current.dockAxis === 'height' && drag.current.heightIntent !== undefined && !writeWorkbenchWidthIntent('dockHeight', drag.current.heightIntent)) {
          useWorkbenchStore.getState().addToast({ type: 'error', message: uiText('未能保存布局宽度。') })
        } else if (drag.current.dockAxis !== 'height' && drag.current.intent !== undefined && !writeWorkbenchWidthIntent('dock', drag.current.intent)) {
          useWorkbenchStore.getState().addToast({ type: 'error', message: uiText('未能保存布局宽度。') })
        }
      }
      document.body.style.cursor = drag.current.cursor
      document.body.style.userSelect = drag.current.userSelect
      delete document.body.dataset.hbsPanelResizing
      drag.current = null
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', finish)
    window.addEventListener('blur', finish)
    return () => {
      finish()
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', finish)
      window.removeEventListener('blur', finish)
    }
  }, [setBounds, setDockWidth, uiText])
  useEffect(() => {
    if (!menuOpen) return
    // 母版没给加号弹层写任何关闭路径，点别处只能再点一次加号。加号按钮和弹层同在 tab 栏里，
    // 所以「按下的地方不在 tab 栏内」就收起；用 mousedown 而不是 click，菜单项自己会先关。
    const close = (event: MouseEvent) => { if (event.target instanceof Element && !event.target.closest('[data-screen-label="面板 tab 栏"]')) setMenuOpen(false) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenuOpen(false) }
    document.addEventListener('mousedown', close); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key) }
  }, [menuOpen])
  useEffect(() => {
    const fit = () => {
      setWindowWidth(window.innerWidth)
      setDockHeight((prev) => clampWorkbenchDockHeight(readWorkbenchWidthIntents().dockHeight ?? prev, window.innerHeight))
      const current = useWorkbenchStore.getState().workbenchPanel
      if (current.placement === 'floating' || current.placement === 'docked' && window.innerWidth < 800) setBounds(fitWorkbenchFloatingBounds(current.floatingBounds, window.innerWidth, window.innerHeight))
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [panel.placement, setBounds])

  const startDrag = (event: SyntheticEvent<HTMLElement>, mode: DragState['mode']) => {
    const native = event.nativeEvent as MouseEvent
    if (native.button !== 0 || mode === 'move' && (event.target as HTMLElement).closest('button,[title]')) return
    event.preventDefault()
    const dockAxis = mode === 'dock' ? (dockSide === 'bottom' ? 'height' : 'width') : undefined
    drag.current = { mode, dockElement: event.currentTarget.closest<HTMLElement>('.hbs-workbench-dock-motion'), dockAxis, x: native.clientX, y: native.clientY, dockWidth: panel.dockWidth, dockHeight, sidebarIntent: readWorkbenchWidthIntents().sidebar ?? DEFAULT_WORKBENCH_SIDEBAR_WIDTH, bounds: panel.floatingBounds, cursor: document.body.style.cursor, userSelect: document.body.style.userSelect }
    document.body.style.cursor = mode === 'dock' ? (dockAxis === 'height' ? 'row-resize' : 'col-resize') : mode === 'move' ? 'move' : 'nwse-resize'
    document.body.style.userSelect = 'none'
    if (mode === 'dock') document.body.dataset.hbsPanelResizing = 'dock'
  }
  const tabsRoomy = effectiveTabs.length * 78 + 40 <= surfaceWidth - 95
  const orderedTabs = effectiveTabs
  const terminalSessions = options.terminalState?.sessions ?? []
  const show = (surface: WorkbenchSurface, initializeTerminal = false) => openSurface(surface, initializeTerminal && surface === 'terminal' ? { ...(zoomed ? { placement: 'expanded' as const } : {}), initializeTerminal: true } : zoomed ? { placement: 'expanded' } : undefined)
  const fallbackZoomedAfterClose = (closedSurface: WorkbenchSurface) => {
    if (!zoomed || closedSurface !== shownSurface) return
    const next = useWorkbenchStore.getState().workbenchPanel.activeSurface
    // 路由进的那条合成 tab 不在 store 里，closeWorkbenchSurface 对它是空操作，activeSurface 不会变；
    // 所以 next 要么是旁边那个真 tab（换过去铺满），要么是空或还是它自己（无处可去，整个收回）。
    if (next && next !== closedSurface) openSurface(next, { placement: 'expanded' })
    else if (options.onLeaveExpanded) options.onLeaveExpanded()
    else setPlacement('docked')
  }
  const panelTabs = orderedTabs.map((surface) => {
    const page = pages.find(page => page.surface === surface)
    const termSession = isTerminalSessionSurface(surface)
      ? terminalSessions.find((item) => item.id === terminalSurfaceSessionId(surface))
      : undefined
    const view = panel.extensionViews?.[surface]
    const genUiView = panel.genUiViews?.[surface]
    const presentation = isNewTabWorkbenchSurface(surface)
      ? { name: '新标签页', title: '新标签页', p1: SURFACE_PRESENTATION.browser.p1, p2: SURFACE_PRESENTATION.browser.p2, shortcut: 'Ctrl+T' }
      : isBrowserPageSurface(surface)
        ? { ...SURFACE_PRESENTATION.browser, name: page?.title || uiText('新标签页'), title: page?.title || uiText('网页已关闭') }
        : isTerminalSessionSurface(surface)
          ? {
              ...SURFACE_PRESENTATION.terminal,
              name: termSession?.title || uiText('终端'),
              title: [termSession?.title || uiText('终端'), termSession?.cwd].filter(Boolean).join(' · '),
            }
          : isExtensionWorkbenchSurface(surface)
            ? { name: view?.title ?? '扩展工作面', title: view?.title ?? '扩展工作面', p1: 'M3 3h18v18H3z', p2: 'M3 9h18M9 9v12', shortcut: '' }
            : isGenUiWorkbenchSurface(surface)
              ? { name: genUiView?.artifact.title ?? '交互界面', title: genUiView?.artifact.title ?? '交互界面', p1: 'M4 6h16M4 12h16M4 18h16', p2: 'M8 6v4M16 12v4M10 18v-4', shortcut: '' }
              : SURFACE_PRESENTATION[surface]
    const selected = shownSurface === surface
    const name = page
      ? page.title || uiText('新标签页')
      : isTerminalSessionSurface(surface)
        ? termSession?.title || uiText('终端')
        : surface === 'session'
          ? sessionTitle
          : uiText(presentation.name)
    const title = page
      ? page.title
      : isTerminalSessionSurface(surface)
        ? presentation.title
        : surface === 'session'
          ? sessionTitle
          : uiText(presentation.title)
    const closeLabel = isBrowserPageSurface(surface)
      ? uiText('关闭网页')
      : isTerminalSessionSurface(surface)
        ? uiText('关闭终端')
        : isNewTabWorkbenchSurface(surface)
          ? uiText('关闭新标签页')
          : undefined
    return {
      key: surface,
      activeFlag: selected ? '1' : '0',
      aiDot: surface === 'browser' && options.browserBusy === true,
      aiCursor: Boolean(page?.control && ['running', 'waiting'].includes(page.control.phase)),
      faviconUrl: page?.faviconUrl,
      headless: page?.target.engine === 'headless',
      closeLabel,
      showLabel: selected || tabsRoomy,
      name,
      title,
      p1: presentation.p1,
      p2: presentation.p2,
      bg: selected ? 'var(--selected)' : 'transparent',
      color: selected ? 'var(--text-primary)' : 'var(--text-tertiary)',
      weight: selected ? 500 : 400,
      isSide: surface === 'session' && Boolean(boundSession && getSessionParentSessionId(boundSession)),
      hasSwitch: surface === 'session',
      nameMax: surface === 'session' || page || isTerminalSessionSurface(surface) || isNewTabWorkbenchSurface(surface) ? '160px' : 'none',
      pick: (event: SyntheticEvent<HTMLElement>) => { event.stopPropagation(); options.onSessionPick(event) },
      click: () => {
        setMenuOpen(false)
        if (page) {
          void import('@/features/browser/browserPresentationState')
            .then(module => module.showBrowserPage(page.target))
            .catch(error => useWorkbenchStore.getState().addToast({ type: 'error', message: String(error) }))
          return
        }
        if (isTerminalSessionSurface(surface)) {
          void selectWorkbenchTerminalTab(surface, zoomed ? 'expanded' : undefined)
            .catch(error => useWorkbenchStore.getState().addToast({ type: 'error', message: String(error) }))
          return
        }
        if (surface === DEFAULT_NEW_TAB_SURFACE && !tabs.includes(DEFAULT_NEW_TAB_SURFACE)) {
          requestNewTabInputFocus(DEFAULT_NEW_TAB_SURFACE)
          return
        }
        show(surface)
      },
      close: (event: SyntheticEvent<HTMLElement>) => {
        event.stopPropagation()
        if (isBrowserPageSurface(surface)) {
          void import('@/features/browser/browserPresentationState')
            .then(module => module.closeBrowserPage(surface))
            .catch(error => useWorkbenchStore.getState().addToast({ type: 'error', message: String(error) }))
          return
        }
        if (isTerminalSessionSurface(surface)) {
          void (async () => {
            if (isTerminalSessionBusy(termSession) && options.confirmCloseTerminal) {
              const confirmed = await options.confirmCloseTerminal(termSession!)
              if (!confirmed) return
            }
            await closeWorkbenchTerminalTab(surface)
            fallbackZoomedAfterClose(surface)
          })().catch(error => useWorkbenchStore.getState().addToast({ type: 'error', message: String(error) }))
          return
        }
        if (surface === DEFAULT_NEW_TAB_SURFACE && !tabs.includes(DEFAULT_NEW_TAB_SURFACE)) {
          clearNewTabSurfaceState(surface)
          if (zoomed) {
            if (options.onLeaveExpanded) options.onLeaveExpanded()
            else setPlacement('docked')
          }
          setOpen(false)
          return
        }
        if (isExtensionWorkbenchSurface(surface)) {
          closeExtensionWorkbenchSurface(surface, () => {
            closeSurface(surface)
            fallbackZoomedAfterClose(surface)
          })
          return
        }
        closeSurface(surface)
        fallbackZoomedAfterClose(surface)
      },
    }
  })
  const surfaceItems = (['diff', 'files', 'images', 'session', 'terminal', 'browser', 'ledger', 'tasks', 'help'] satisfies WorkbenchSurface[])
    .filter((surface) => surface in WORKBENCH_SURFACE_REGISTRY && (!isBuiltinModuleId(surface) || snapshot.modules[surface]))
    .map((surface) => {
      const presentation = SURFACE_PRESENTATION[surface]
      return { key: surface === 'files' || surface === 'help' ? '' : commands.binding(`surface.${surface}`), name: uiText(surface === 'diff' ? '审阅变更' : surface === 'session' ? '侧边会话' : presentation.name), p1: presentation.p1, p2: presentation.p2, divider: surface === 'session', color: 'var(--text-primary)', hoverBg: 'var(--hover)',
        click: () => { setMenuOpen(false); show(surface, true) },
      }
    })
  const handleNewTabClick = () => {
    setMenuOpen(false)
    if (isNewTabBlank(shownSurface)) {
      requestNewTabInputFocus(shownSurface)
      return
    }
    openSurface(createNewTabWorkbenchSurface(), zoomed ? { placement: 'expanded' } : undefined)
  }
  const values = {
    dockWidthPx: `${panel.dockWidth}px`, dockHeightPx: `${dockHeight}px`, dockSide, dockResizeStart: (event) => startDrag(event, 'dock'), dockResizeReset: resetDockSize,
    dockSeamEnter: () => setSeamHover(true), dockSeamLeave: () => setSeamHover(false), dockSeamLine: seamHover ? 'var(--border-strong)' : 'transparent', dockSeamTip: seamHover,
    panelTabs, panelNoTabs: false, panelHasTabs: true,
    surfaceItems: [...surfaceItems, ...extensions.filter((extension) => extension.enabled).flatMap((extension) => extension.contributes.apps.filter((app) => isStandaloneExtensionSurfaceApp(extension, app)).map((app) => ({
      key: '', name: app.title, p1: 'M3 3h18v18H3z', p2: 'M3 9h18M9 9v12', divider: false, color: 'var(--text-primary)', hoverBg: 'var(--hover)',
      click: () => { setMenuOpen(false); openExtensionWorkbenchView(extension, app) },
    })))], launcherItems: surfaceItems,
    panelSessTitle: sessionTitle, panelSessParentTitle: parentSession ? parentSession.title || uiText('新对话') : undefined, panelIsSession: shownSurface === 'session', panelIsDiff: shownSurface === 'diff', panelIsFiles: shownSurface === 'files',
    panelIsSurface: shownSurface === 'help' || shownSurface === 'browser' || shownSurface === 'terminal' || shownSurface === 'ledger' || shownSurface === 'tasks' || shownSurface === 'images' || isExtensionWorkbenchSurface(shownSurface) || isGenUiWorkbenchSurface(shownSurface) || isBrowserPageSurface(shownSurface) || isTerminalSessionSurface(shownSurface) || isNewTabWorkbenchSurface(shownSurface),
    panelSurfKind: shownSurface === 'browser' || isNewTabWorkbenchSurface(shownSurface) ? 'web' : shownSurface === 'ledger' ? 'ledger' : 'term', panelSurfEmpty: false, panelNarrow: surfaceWidth < 380,
    newTabLabel: uiText('新建标签页'), onNewTabClick: handleNewTabClick,
    panelMenuOpen: menuOpen, panelMenuBg: menuOpen ? 'var(--selected)' : 'transparent', togglePanelMenu: () => setMenuOpen((value) => !value), closePanelMenu: () => setMenuOpen(false),
    tipNewSurf: options.tooltip?.(uiText('新建标签页'), commands.binding('surface.browser')), tipZoom: options.tooltip?.(uiText('放大为全页')),
    // 放大对每种工作面都是同一件事：换到通用展开态。侧边会话也不例外（T1）——挪进主区是悬浮窗里
    // 那颗「在主区打开」的活，不是放大。
    zoomTab: () => { setMenuOpen(false); setPlacement('expanded') },
    openSideInMain: options.onOpenSessionInMain, closePanel: () => setOpen(false), toDock: () => setPlacement('docked'),
    floatMinimize: () => setMinimized(true),
    floatXPx: `${panel.floatingBounds.x}px`, floatYPx: `${panel.floatingBounds.y}px`, floatWPx: `${panel.floatingBounds.width}px`, floatHPx: `${panel.floatingBounds.height}px`,
    floatDragStart: (event) => startDrag(event, 'move'), floatResizeStart: (event) => startDrag(event, 'resize'), quickOpen: options.onQuickOpen,
  } satisfies WorkbenchDockTemplateValues & WorkbenchFloatTemplateValues
  return { values, panel, placement, dockSide, dockHeight, activeSurface: effectiveActiveSurface, tabs, surfaceWidth, collapsed, menuOpen, minimized, restore: () => setMinimized(false), closeMenu: () => setMenuOpen(false), backToPanel: () => setPlacement('docked'),
    floatPanel: () => { setOpen(true); setMinimized(false); setPlacement('floating') }, layoutKey: `${placement}:${dockSide}:${panel.dockWidth}:${dockHeight}:${Object.values(panel.floatingBounds).join(':')}`,
  }
}
