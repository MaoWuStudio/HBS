// SPDX-License-Identifier: MPL-2.0
import { Suspense, lazy, memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useOptimistic, useRef, useState, type ComponentProps } from 'react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { HashRouter, Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { useHbsAppWindowActions, useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import { useWorkbenchStore } from '@/store'
import { useWorkbenchCommand, useWorkbenchCommands } from '@/features/commands/workbenchCommands'
import { extensionAppPath, useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import {
  listEnabledHostChatAssistants,
  resolveActiveHostChatAssistant,
  resolveSessionChatRoute,
  useHostChatAssistantSessionSync,
} from '@/features/extensions/extensionAssistantChatRoute'
import {
  openStudioSurface,
  useActiveStudioSessionId,
  setStudioForegroundRouteActive,
  useStudioProjectState,
} from '@/features/extensions/studioProjectSessionState'
import { useAssistantHubHostState } from '@/features/extensions/assistantHubSessionState'
import { ExtensionAppPopover } from '@/features/extensions/ExtensionAppPopover'
import { NativeSurfaceVisibilityProvider, useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useActivityBarExtensionEntries } from '@/features/extensions/ExtensionActions'
import { openUsageNotice } from '@/features/agent/agentUsageNavigation'
import { usePrototypeAgentNavigation, normalizePrototypeAgentSection } from '@/features/agent/prototypeAgentModelNavigation'
import { ShellTemplate } from './templates/ShellTemplate'
import { TitleBarTemplate } from './templates/TitleBarTemplate'
import { ActivityBarTemplate } from './templates/ActivityBarTemplate'
import { MainSurfaceTemplate } from './templates/MainSurfaceTemplate'
import { PrototypeUiProvider, usePrototypeUi } from './shell/PrototypeUi'
import { PrototypeLoading } from './shell/PrototypeLoading'
import { PrototypeSidebar, prototypeSidebarLayoutValues } from './shell/PrototypeSidebar'
import { usePrototypeSessionMenu } from './shell/usePrototypeSessionMenu'
import { settingsSection, usePrototypeSettingsNavigation } from './settings/prototypeSettingsNavigation'
import { PrototypeApprovalFallback } from './chat/PrototypeInterruptions'
import { WorkbenchFileActionsProvider } from './workbench/WorkbenchFileActions'
import { fitWorkbenchLayout } from './workbench/workbenchLayout'
import { DEFAULT_WORKBENCH_SIDEBAR_WIDTH, readWorkbenchWidthIntents, resolveDefaultWorkbenchDockWidth, writeWorkbenchWidthIntent } from './workbench/workbenchLayoutPreferences'
import { useActivityBarOrder } from './workbench/activityBarOrderPreferences'
import { usePrototypeWorkbench } from './workbench/usePrototypeWorkbench'
import { WorkbenchNotifications } from '@/features/notifications/WorkbenchNotifications'
import { WorkspaceCollectionsProvider, useWorkspaceCollections } from '@/frontends/default/shell/WorkspaceCollections'
import { PrototypeNavigationSync, resolvePrototypeRoute } from './shell/usePrototypeNavigation'
import type { PrototypeComposerOptions } from '@/features/chat/composer/prototypeComposerModel'
import { isBuiltinModuleId } from '@shared/extensions/builtinModules'
import { resolveActiveWorkbenchSurface } from '@/features/workbench/workbenchSurfaceRegistry'
import {
  createNewTabWorkbenchSurface,
  DEFAULT_NEW_TAB_SURFACE,
  isNewTabBlank,
  requestNewTabInputFocus,
} from '@/features/workbench/newTabSurface'
import { createWorkbenchTerminalTab, selectWorkbenchTerminalTab } from '@/features/terminal/terminalSessionState'
import { isTerminalSessionSurface } from '@/features/terminal/terminalSessionSurface'
import { useWorktreeRegistryBridge } from '@/features/workspace/useWorktreeRegistryBridge'
import { PrototypeLinkContextMenu } from './shell/PrototypeLinkContextMenu'
import { ComputerUseStatusCapsule } from './shell/ComputerUseStatusCapsule'
import { OnboardingCoachmark } from '@/features/workbench/OnboardingCoachmark'
import { dismissAgentConfigOnboardingTip, useOnboardingCoachmarks } from '@/features/workbench/onboardingCoachmarks'
import { useRendererSettingsBridge } from '@/features/configuration/useRendererSettingsBridge'
import { useAppUpdateShellSignals, useAppUpdates, useUpdateActivityBar } from '@/features/configuration/useAppUpdates'
import { AppShutdownDialog } from '@/features/configuration/AppShutdownDialog'
import { ServiceCredentialPrompt } from '@/features/configuration/ServiceCredentialPrompt'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'
import { openSecretary, runAfterExtensionPageClose } from '@/features/extensions/extensionWorkbenchViews'
import { SecretaryIncomingCall } from '@/features/voice/SecretaryIncomingCall'
import { ContextLineageHost } from './workbench/ContextLineageHost'
import { LiveVoiceFloatingIsland } from '@/features/voice/LiveVoiceCallSurface'
import { GenUiInstanceHost } from '@/features/gen-ui/GenUiInstanceHost'
import { PrototypeChat } from './chat/PrototypeChat'
import { WorkbenchFindBar, useSurfaceFindShortcut } from './shell/WorkbenchFindBar'
import { useTheme } from '@/theme/ThemeProvider'

const HandoffDialogHost = lazy(() => import('@/features/chat/context/HandoffDialogHost'))
const ExtensionAppView = lazy(() => import('@/features/extensions/ExtensionAppView').then((module) => ({ default: module.ExtensionAppView })))
const ExtensionWorkspaceHost = lazy(() => import('@/features/extensions/ExtensionWorkspaceHost').then(module => ({ default: module.ExtensionWorkspaceHost })))
const railPages = {
  agent: () => import('./agent/PrototypeAgentPage'),
  plugins: () => import('./plugins/PrototypePluginsPage'),
  help: () => import('./content/PrototypeHelpPage'),
  settings: () => import('./settings/PrototypeSettingsPage'),
}
const loadConfigurationSidebar = () => import('./templates/ConfigurationSidebarTemplate')
const PrototypeAgentPage = memo(lazy(() => railPages.agent().then(module => ({ default: module.PrototypeAgentPage }))))
const PrototypePluginsPage = memo(lazy(() => railPages.plugins().then(module => ({ default: module.PrototypePluginsPage }))))
const ManualSidebar = lazy(() => railPages.help().then(module => ({ default: module.ManualSidebar })))
const PrototypeHelpPage = memo(lazy(() => railPages.help().then(module => ({ default: module.PrototypeHelpPage }))))
const ProductLinkReceiver = lazy(() => import('@/features/configuration/useProductLinks').then((module) => ({ default: module.ProductLinkReceiver })))
const PrototypeSettingsPage = memo(lazy(() => railPages.settings().then(module => ({ default: module.PrototypeSettingsPage }))))
const PrototypeQuickOpen = lazy(() => import('./shell/PrototypeQuickOpen').then((module) => ({ default: module.PrototypeQuickOpen })))
const ConfigurationSidebarTemplate = lazy(() => loadConfigurationSidebar().then(module => ({ default: module.ConfigurationSidebarTemplate })))
const BrowserServices = lazy(() => import('@/features/browser/BrowserServices'))
const StudioProjectDock = lazy(() => import('./workbench/StudioProjectDock').then((module) => ({ default: module.StudioProjectDock })))

export default function PrototypeApp() {
  return <HashRouter><NativeSurfaceVisibilityProvider visible><PrototypeUiProvider><WorkbenchFileActionsProvider><WorkspaceCollectionsProvider><PrototypeNavigationSync /><PrototypeShell /></WorkspaceCollectionsProvider></WorkbenchFileActionsProvider></PrototypeUiProvider></NativeSurfaceVisibilityProvider></HashRouter>
}

type RailView = 'chat' | keyof typeof railPages

function prepareRailPage(target: keyof typeof railPages) {
  // Load local code only. React.lazy still owns retries and errors on actual navigation.
  void railPages[target]().catch(() => undefined)
  if (target === 'agent' || target === 'settings') void loadConfigurationSidebar().catch(() => undefined)
}

function WorkbenchActivityBar({ active, values, slots }: ComponentProps<typeof ActivityBarTemplate> & { active: RailView | null }) {
  const [selected, select] = useOptimistic(active)
  const open = (target: RailView, action: () => void) => startTransition(() => { select(target); action() })
  const color = (target: RailView) => selected === target ? 'var(--text-primary)' : 'var(--text-tertiary)'
  const background = (target: RailView) => selected === target ? 'var(--selected)' : 'transparent'
  return <ActivityBarTemplate slots={slots} values={{
    ...values,
    preparePage: prepareRailPage,
    railChatOn: selected === 'chat', railChatColor: color('chat'), railChatBg: background('chat'),
    isAgent: selected === 'agent', railAgentColor: color('agent'), railAgentBg: background('agent'),
    isPlugins: selected === 'plugins', railPluginsColor: color('plugins'), railPluginsBg: background('plugins'),
    isSettings: selected === 'settings', railSetColor: color('settings'), railSetBg: background('settings'),
    helpActive: selected === 'help',
    goChat: event => open('chat', () => values.goChat?.(event)),
    goAgent: event => open('agent', () => values.goAgent?.(event)),
    goPlugins: event => open('plugins', () => values.goPlugins?.(event)),
    goSettings: event => open('settings', () => values.goSettings?.(event)),
    goHelp: () => open('help', () => values.goHelp?.()),
  }} />
}

type ConfigurationNavProps<T> = {
  section: T
  select: (section: string) => void
  layout: Parameters<typeof prototypeSidebarLayoutValues>[0]
}

function AgentSidebar({ section, select, layout }: ConfigurationNavProps<ReturnType<typeof normalizePrototypeAgentSection>>) {
  const navigation = usePrototypeAgentNavigation(section, select)
  return <ConfigurationSidebarTemplate values={{ ...prototypeSidebarLayoutValues(layout), ...navigation, knowledgeSidebarDisplay: 'block' }} />
}

function SettingsSidebar({ section, select, layout }: ConfigurationNavProps<ReturnType<typeof settingsSection>>) {
  const navigation = usePrototypeSettingsNavigation(section, select)
  return <ConfigurationSidebarTemplate values={{ ...prototypeSidebarLayoutValues(layout), ...navigation, knowledgeSidebarDisplay: 'block' }} />
}

function PrototypeShell() {
  useWorktreeRegistryBridge()
  useRendererSettingsBridge()
  const uiText = usePrototypeText()
  const workspaceCollections = useWorkspaceCollections()
  const location = useLocation()
  const navigate = useNavigate()
  const [query, setQuery] = useSearchParams()
  const commands = useWorkbenchCommands()
  const windows = useHbsAppWindowActions()
  const sessions = useHbsSessionActions()
  const ui = usePrototypeUi()
  const theme = useTheme()
  const sidebarSide = theme.sidebarSide ?? 'left'
  const activityBarOrder = useActivityBarOrder()
  const extensionRailEntries = useActivityBarExtensionEntries({ side: sidebarSide })
  const helpDock = useWorkbenchStore(state => state.workbenchPanel.open && state.workbenchPanel.activeSurface === 'help')
  const dockSide = helpDock ? 'right' : theme.dockSide ?? 'right'
  const sidebarSideRef = useRef(sidebarSide)
  sidebarSideRef.current = sidebarSide
  const dockSideRef = useRef(dockSide)
  dockSideRef.current = dockSide
  const { extensions } = useInstalledExtensions()
  const hasWorkspaceApps = extensions.some(extension => extension.contributes.apps.some(app => app.placement === 'workspace' && app.hostSurface !== 'chat'))
  const activeHostChatAssistant = resolveActiveHostChatAssistant(location.pathname, extensions, theme.customizationSafeMode)
  const enabledHostChatAssistants = useMemo(
    () => listEnabledHostChatAssistants(extensions, theme.customizationSafeMode),
    [extensions, theme.customizationSafeMode],
  )
  const activeWorkspaceApp = extensions.filter(extension => extension.enabled).flatMap(extension =>
    extension.contributes.apps.filter(app => app.placement === 'workspace' && app.hostSurface !== 'chat' && extensionAppPath(extension.id, app.id) === location.pathname))[0]
  const assistantHubPage = Boolean(activeWorkspaceApp?.capabilities?.assistantHubV1)
  const studioProjectState = useStudioProjectState()
  const productWorkspace = !!activeWorkspaceApp
  const studioProjectOnRoute = Boolean(
    activeWorkspaceApp
    && studioProjectState.activeProject
    && extensionAppPath(studioProjectState.activeProject.extensionId, activeWorkspaceApp.id) === location.pathname,
  )
  const activeStudioEntry = studioProjectOnRoute && studioProjectState.activeProject
    ? workspaceCollections.entries.find((entry) => entry.id === studioProjectState.activeProject?.collectionId) ?? null
    : null
  const studioDockVisible = Boolean(activeStudioEntry && studioProjectState.dockOpen)
  const studioDockMaximized = Boolean(studioDockVisible && studioProjectState.dockMaximized)
  useLayoutEffect(() => {
    setStudioForegroundRouteActive(studioProjectOnRoute)
  }, [studioProjectOnRoute])
  const activeStudioQuickOpenWorkspace = studioProjectOnRoute && activeStudioEntry
    ? activeStudioEntry.roots.find((root) => root.path === studioProjectState.selectedFileRootByProject[activeStudioEntry.id]) ?? activeStudioEntry.roots[0] ?? null
    : undefined
  const standaloneApp = assistantHubPage || activeWorkspaceApp?.chrome === 'frameless'
  const currentSessionId = useWorkbenchStore((state) => state.currentSessionId)
  const studioVisibleSessionId = useActiveStudioSessionId(studioDockVisible ? activeStudioEntry : null, studioProjectState)
  const sidebarPreference = useWorkbenchStore((state) => state.sidebarCollapsePreference)
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const sidebarCollapsed = sidebarPreference ?? viewportWidth < 800
  const [sidebarWidth, setSidebarWidth] = useState(() => readWorkbenchWidthIntents().sidebar ?? DEFAULT_WORKBENCH_SIDEBAR_WIDTH)
  const panelOpen = useWorkbenchStore((state) => state.workbenchPanel.open)
  const panelPlacement = useWorkbenchStore((state) => state.workbenchPanel.placement)
  const panelActiveSurface = useWorkbenchStore((state) => state.workbenchPanel.activeSurface)
  const [peek, setPeek] = useState(false)
  const [seamHover, setSeamHover] = useState(false)
  const [quickOpen, setQuickOpen] = useState<'search' | 'files' | 'sessions' | null>(null)
  const [mainFindOpen, setMainFindOpen] = useState(false)
  const [mainFindFocusTicket, setMainFindFocusTicket] = useState(0)
  const mainSurfaceContentRef = useRef<HTMLDivElement>(null)
  const appUpdates = useAppUpdates()
  useAppUpdateShellSignals(appUpdates, uiText)
  const updProjection = useUpdateActivityBar(appUpdates, uiText, location.pathname)
  useNativeSurfaceOverlay(peek && sidebarCollapsed)
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const drag = useRef<{ start: number; width: number; dockIntent: number; intent?: number; cursor: string; userSelect: string } | null>(null)
  const [composerOptions, setComposerOptions] = useState<PrototypeComposerOptions>()
  const openQuick = useCallback((kind: 'search' | 'files' | 'sessions' = 'search') => setQuickOpen(kind), [])
  const receiveComposerOptions = useCallback((options: PrototypeComposerOptions) => setComposerOptions(options), [])
  const { view, app, help } = resolvePrototypeRoute(location.pathname)
  const beforeManual = useRef('/')
  useEffect(() => {
    if (!help) beforeManual.current = location.pathname + location.search + location.hash
  }, [help, location.pathname, location.search, location.hash])
  const mainChatRoute = view === 'chat' && !app && !help
  const chatRoute = mainChatRoute || Boolean(activeHostChatAssistant)
  const activeChatPath = activeHostChatAssistant?.path ?? '/'
  useHostChatAssistantSessionSync({
    activeAssistant: activeHostChatAssistant,
    mainChatRoute,
    enabledAssistants: enabledHostChatAssistants,
  })
  const agentSection = normalizePrototypeAgentSection(query.get('section'))
  const rawSettingsSection = query.get('section')
  useEffect(() => {
    if (view === 'settings' && rawSettingsSection === 'search') {
      navigate('/agent?section=route', { replace: true })
    }
  }, [navigate, rawSettingsSection, view])
  const selectedSetting = settingsSection(rawSettingsSection)
  const pickSection = useCallback((section: string) => { setQuery({ section }) }, [setQuery])
  const menu = usePrototypeSessionMenu()
  useEffect(() => { useWorkbenchStore.setState({ sidebarCollapsed }) }, [sidebarCollapsed])
  const hold = useCallback(() => { if (peekTimer.current) clearTimeout(peekTimer.current); if (sidebarCollapsed) setPeek(true) }, [sidebarCollapsed])
  const release = useCallback(() => { if (peekTimer.current) clearTimeout(peekTimer.current); peekTimer.current = setTimeout(() => setPeek(false), 180) }, [])
  const sidebar = useMemo(() => ({ width: sidebarWidth, collapsed: sidebarCollapsed, peek, side: sidebarSide, hold, release }), [sidebarWidth, sidebarCollapsed, peek, sidebarSide, hold, release])
  const menuRef = useRef(menu)
  useLayoutEffect(() => { menuRef.current = menu }, [menu])
  const sidebarActions = useMemo<Pick<ComponentProps<typeof PrototypeSidebar>, 'openSessionMenu' | 'openWorkspaceMenu' | 'openSearch' | 'sessionHover' | 'workspaceHover' | 'hoverLeave'>>(() => ({
    openSessionMenu: (...args) => menuRef.current.open(...args),
    openWorkspaceMenu: (...args) => menuRef.current.openWorkspace(...args),
    openSearch: () => setQuickOpen('search'),
    sessionHover: (...args) => menuRef.current.hover(...args),
    workspaceHover: (...args) => menuRef.current.hoverWorkspace(...args),
    hoverLeave: () => menuRef.current.hoverLeave(),
  }), [])
  const create = async () => {
    const result = await sessions.beginDraft()
    if (result.ok) navigate(activeChatPath, activeChatPath === '/' ? { state: { hbsSessionId: null } } : undefined)
    else ui.notify(result.error.message, 'error')
  }
  const openSurface = (surface: 'diff' | 'files' | 'session' | 'terminal' | 'browser' | 'ledger' | 'tasks' | 'images') => {
    const state = useWorkbenchStore.getState()
    if (isBuiltinModuleId(surface) && !state.builtinModules.modules[surface]) return
    if (surface === 'ledger') {
      if (studioProjectOnRoute && activeStudioEntry) {
        openStudioSurface(activeStudioEntry.id, 'ledger', {
          project: activeStudioEntry,
          primarySessionId: studioVisibleSessionId,
        })
        return
      }
      state.openWorkbenchSurface('ledger')
      return
    }
    state.openWorkbenchSurface(surface, surface === 'terminal' ? { initializeTerminal: true } : undefined)
    navigate(activeChatPath)
  }
  useEffect(() => {
    const open = () => navigate('/settings?section=window#terminalDefaultShell')
    window.addEventListener('hbs:terminal-settings-open', open)
    return () => window.removeEventListener('hbs:terminal-settings-open', open)
  }, [navigate])
  useWorkbenchCommand('sidebar.toggle', () => { setPeek(false); setSeamHover(false); useWorkbenchStore.getState().setSidebarCollapsed(!sidebarCollapsed) })
  useWorkbenchCommand('appearance.css-safe-mode', () => {
    const nextSafe = !theme.customizationSafeMode
    void theme.setCustomizationSafeMode(nextSafe).then(() => {
      ui.notify(nextSafe ? uiText('已开启界面定制安全模式') : uiText('已退出界面定制安全模式'))
    }).catch((failure: unknown) => {
      ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')
    })
  })
  useWorkbenchCommand('search.open', () => setQuickOpen('search'))
  useWorkbenchCommand('quick-open.open', () => setQuickOpen('files'))
  useEffect(()=>window.workbench?.onUsageNoticeOpen?.(id=>{openUsageNotice(id);navigate('/agent')}),[navigate])
  useWorkbenchCommand('agent.open', () => navigate('/agent'))
  useWorkbenchCommand('plugins.open', () => navigate('/plugins'))
  useWorkbenchCommand('help.open', () => navigate('/help'))
  useWorkbenchCommand('settings.open', () => navigate('/settings'))
  useWorkbenchCommand('conversation.new', () => { void create() })
  useWorkbenchCommand('surface.diff', () => openSurface('diff'))
  useWorkbenchCommand('surface.session', () => openSurface('session'))
  useWorkbenchCommand('surface.terminal', () => {
    const state = useWorkbenchStore.getState()
    if (!state.builtinModules.modules.terminal) return
    const existing = [...state.workbenchPanel.tabs].reverse().find(isTerminalSessionSurface)
    const active = resolveActiveWorkbenchSurface(state.workbenchPanel, state.builtinModules)
    if (existing && (!state.workbenchPanel.open || active !== existing)) {
      void selectWorkbenchTerminalTab(existing, state.workbenchPanel.placement === 'expanded' ? 'expanded' : undefined)
      navigate(activeChatPath)
      return
    }
    if (typeof window.workbench?.terminalWorkbenchCreate === 'function') {
      void createWorkbenchTerminalTab(state.workbenchPanel.placement === 'expanded' ? { placement: 'expanded' } : undefined)
      navigate(activeChatPath)
      return
    }
    openSurface('terminal')
  })
  useWorkbenchCommand('surface.browser', () => {
    const state = useWorkbenchStore.getState()
    const panel = state.workbenchPanel
    const active = resolveActiveWorkbenchSurface(panel, state.builtinModules) ?? DEFAULT_NEW_TAB_SURFACE
    if (panel.open && isNewTabBlank(active)) {
      requestNewTabInputFocus(active)
      navigate(activeChatPath)
      return
    }
    if (!panel.open && panel.tabs.length === 0) {
      state.setWorkbenchPanelOpen(true)
      requestNewTabInputFocus(DEFAULT_NEW_TAB_SURFACE)
      navigate(activeChatPath)
      return
    }
    state.openWorkbenchSurface(
      createNewTabWorkbenchSurface(),
      panel.placement === 'expanded' ? { placement: 'expanded' } : undefined,
    )
    navigate(activeChatPath)
  })
  useWorkbenchCommand('surface.ledger', () => openSurface('ledger'))
  useWorkbenchCommand('surface.tasks', () => openSurface('tasks'))
  useWorkbenchCommand('surface.images', () => openSurface('images'))
  useEffect(() => { setPeek(false) }, [location.pathname])
  useLayoutEffect(() => {
    const fit = () => {
      const current = useWorkbenchStore.getState()
      setViewportWidth(window.innerWidth)
      const intended = readWorkbenchWidthIntents()
      const horizontalDocked = dockSideRef.current === 'right' && window.innerWidth >= 800 && current.workbenchPanel.open && current.workbenchPanel.placement === 'docked'
      const next = fitWorkbenchLayout({ winW: window.innerWidth, sbW: intended.sidebar ?? DEFAULT_WORKBENCH_SIDEBAR_WIDTH, dockW: intended.dock ?? resolveDefaultWorkbenchDockWidth(current.workbenchPanel.activeSurface), collapsed: current.sidebarCollapsePreference ?? window.innerWidth < 800, docked: horizontalDocked, prefer: null })
      setSidebarWidth(next.sbW)
      if (current.workbenchPanel.dockWidth !== next.dockW) current.setWorkbenchPanelDockWidth(next.dockW)
    }
    fit(); window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [sidebarCollapsed, panelOpen, panelPlacement, panelActiveSurface, dockSide])
  useEffect(() => {
    let frameId: number | null = null
    let pendingEvent: MouseEvent | null = null
    const applyMove = (event: MouseEvent) => {
      if (!drag.current) return
      const state = useWorkbenchStore.getState()
      const deltaX = sidebarSideRef.current === 'right'
        ? drag.current.start - event.clientX
        : event.clientX - drag.current.start
      drag.current.intent = Math.min(Math.max(200, drag.current.width + deltaX), Math.max(200, Math.round(window.innerWidth * .45)))
      const horizontalDocked = dockSideRef.current === 'right' && window.innerWidth >= 800 && state.workbenchPanel.open && state.workbenchPanel.placement === 'docked'
      const next = fitWorkbenchLayout({ winW: window.innerWidth, sbW: drag.current.intent, dockW: drag.current.dockIntent, collapsed: false, docked: horizontalDocked, prefer: 'sb' })
      setSidebarWidth((previous) => previous === next.sbW ? previous : next.sbW)
      if (state.workbenchPanel.dockWidth !== next.dockW) state.setWorkbenchPanelDockWidth(next.dockW)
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
    const end = () => {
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
      if (drag.current.intent !== undefined && !writeWorkbenchWidthIntent('sidebar', drag.current.intent)) ui.notify(uiText('未能保存布局宽度。'), 'error')
      document.body.style.cursor = drag.current.cursor
      document.body.style.userSelect = drag.current.userSelect
      delete document.body.dataset.hbsPanelResizing
      drag.current = null
    }
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', end); window.addEventListener('blur', end)
    return () => { end(); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', end); window.removeEventListener('blur', end); if (peekTimer.current) clearTimeout(peekTimer.current) }
  }, [ui.notify, uiText])
  const workbench = usePrototypeWorkbench({ sidebarWidth, setSidebarWidth, sidebarLayout: sidebar, onQuickOpen: () => setQuickOpen('files'), composerOptions, workspaceCollections: workspaceCollections.entries, productWorkspace, standalone: standaloneApp, hostChatRoute: activeHostChatAssistant?.path ?? null })
  // 放大工作面进出场那 200ms 里会话那一列要留在叠层底下，别在动画中途就把它撤掉。
  const chatVisible = chatRoute && (!workbench.expandedKind || workbench.transitioning)
  const activeRailView = help ? 'help' : chatVisible && !activeHostChatAssistant ? 'chat'
    : view === 'agent' || view === 'plugins' || view === 'settings' ? view : null
  const mainSurfaceActive = view === 'agent' || view === 'plugins' || view === 'settings' || (Boolean(app) && !activeHostChatAssistant) || help
  const openMainFind = useCallback(() => {
    setMainFindOpen(true)
    setMainFindFocusTicket((ticket) => ticket + 1)
  }, [])
  useSurfaceFindShortcut(mainSurfaceActive && !productWorkspace, openMainFind)
  const startRenameRef = useRef(menu.startRename)
  startRenameRef.current = menu.startRename
  const openGitPopoverRef = useRef(workbench.openGitPopover)
  openGitPopoverRef.current = workbench.openGitPopover
  const startHeaderRename = useCallback(() => {
    const state = useWorkbenchStore.getState()
    const activeSession = state.sessions.find((entry) => entry.id === state.currentSessionId)
    startRenameRef.current(activeSession?.id ?? '', activeSession?.title ?? uiText('新对话'))
  }, [uiText])
  const handleOpenGit = useCallback((event: React.SyntheticEvent<HTMLElement>) => {
    openGitPopoverRef.current(event.currentTarget)
  }, [])
  const renderChat = <PrototypeChat visible={chatVisible} assistant={activeHostChatAssistant} findShortcutEnabled={chatRoute && !workbench.expandedKind} onQuickOpen={openQuick} onSessionMenu={menu.open} onWorkspaceMenu={menu.showWorkspaceCard} onComposerOptions={receiveComposerOptions} rename={menu.rename} onRenameStart={startHeaderRename} onRenameChange={menu.updateRename} onRenameCommit={menu.commitRename} onRenameCancel={menu.cancelRename} onOpenGit={handleOpenGit} taskActivity={workbench.taskActivity} />
  const startSidebarResize = useCallback((event: React.SyntheticEvent<HTMLElement>) => {
    const native = event.nativeEvent as MouseEvent
    if (native.button !== 0) return
    event.preventDefault()
    drag.current = { start: native.clientX, width: sidebarWidth, dockIntent: readWorkbenchWidthIntents().dock ?? resolveDefaultWorkbenchDockWidth(useWorkbenchStore.getState().workbenchPanel.activeSurface), cursor: document.body.style.cursor, userSelect: document.body.style.userSelect }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.body.dataset.hbsPanelResizing = 'sidebar'
  }, [sidebarWidth])
  const railTipSide = sidebarSide === 'right' ? 'left' : 'right'
  const agentRailButtonRef = useRef<HTMLButtonElement | null>(null)
  const onboardingCoachmarks = useOnboardingCoachmarks()
  const assistantHubHost = useAssistantHubHostState()
  const assistantHubDecisionSessionId = assistantHubPage
    ? (assistantHubHost.pendingDecisions.find((item) => item.sessionId === assistantHubHost.activeContactSessionId)?.sessionId
      ?? assistantHubHost.pendingDecisions.find((item) => item.contactSessionId === assistantHubHost.activeContactSessionId)?.sessionId
      ?? assistantHubHost.pendingDecisions[0]?.sessionId
      ?? assistantHubHost.activeContactSessionId)
    : null
  const activeBrowserSessionId = assistantHubPage
    ? (assistantHubHost.activeContactSessionId ?? currentSessionId)
    : (studioDockVisible ? studioVisibleSessionId : currentSessionId)
  useEffect(() => {
    if (view === 'agent') dismissAgentConfigOnboardingTip()
  }, [view])
  return <ShellTemplate values={{ sidebarSide, dockSide, sbSeamChatOn: chatVisible && !sidebarCollapsed, sbSeamKnowOn: !chatVisible && !sidebarCollapsed && view !== 'plugins' && (help || view === 'agent' || view === 'settings' || Boolean(workbench.sidebar)), sbResizeStart: startSidebarResize, sbResizeReset: () => {
    if (!writeWorkbenchWidthIntent('sidebar')) ui.notify(uiText('未能保存布局宽度。'), 'error')
    window.dispatchEvent(new Event('resize'))
  }, sbSeamChatEnter: () => setSeamHover(true), sbSeamChatLeave: () => setSeamHover(false), sbSeamKnowEnter: () => setSeamHover(true), sbSeamKnowLeave: () => setSeamHover(false), sbSeamChatLine: seamHover ? 'var(--border-strong)' : 'transparent', sbSeamKnowLine: seamHover ? 'var(--border-strong)' : 'transparent', sbSeamChatTip: seamHover, sbSeamKnowTip: seamHover, isDocked: Boolean(workbench.dock) || studioDockVisible, isSurfaceView: Boolean(workbench.expandedKind) }} slots={{
    TitleBar: <div style={{ position: 'relative', flex: 'none' }}><TitleBarTemplate values={{ sidebarToggleLabel: sidebarCollapsed ? uiText('展开侧栏') : uiText('收起侧栏'), sidebarOpen: !sidebarCollapsed, sidebarSide, toggleSidebar: () => commands.execute('sidebar.toggle'), tipSidebar: { enter: hold, leave: release }, tipBack: ui.tip(uiText('后退'), 'Alt+←'), tipFwd: ui.tip(uiText('前进'), 'Alt+→'), navBack: () => navigate(-1), navFwd: () => navigate(1), minimizeWindow: () => { void windows.minimize() }, maximizeWindow: () => { void windows.toggleMaximized() }, closeWindow: () => windows.requestClose() }} /><ComputerUseStatusCapsule /></div>,
    ActivityBar: <WorkbenchErrorBoundary boundaryName="activity-bar" resetKeys={[view, sidebarSide]}><WorkbenchActivityBar active={activeRailView} values={{ side: sidebarSide, primaryOrder: activityBarOrder.order, onReorderPrimary: activityBarOrder.commitVisibleOrder, goHelp: () => commands.execute('help.open'), goChat: () => runAfterExtensionPageClose(() => workbench.goChat()), goAgent: () => runAfterExtensionPageClose(() => { dismissAgentConfigOnboardingTip(); navigate('/agent') }), agentButtonRef: agentRailButtonRef, goPlugins: () => runAfterExtensionPageClose(() => navigate('/plugins')), goSettings: () => runAfterExtensionPageClose(() => navigate('/settings')), tipChat: ui.tip('Chat', undefined, undefined, railTipSide), tipAgentNav: ui.tip('Agent', commands.binding('agent.open'), undefined, railTipSide), tipPluginsNav: ui.tip(uiText('插件'), commands.binding('plugins.open'), undefined, railTipSide), tipSetNav: ui.tip(uiText('设置'), commands.binding('settings.open'), undefined, railTipSide), ...updProjection, tipUpd: updProjection.updTooltip ? ui.tip(updProjection.updTooltip, undefined, undefined, railTipSide) : undefined }} slots={{ ExtensionEntries: extensionRailEntries }} /><OnboardingCoachmark open={onboardingCoachmarks.agentConfigTip === 'pending' && chatVisible && !help && view !== 'agent'} anchorRef={agentRailButtonRef} placement={railTipSide} coachmarkId="agent-config" message={uiText('在这里配置 API Key、切换渠道与管理模型')} dismissLabel={uiText('关闭提示')} onDismiss={dismissAgentConfigOnboardingTip} /></WorkbenchErrorBoundary>,
    ChatSidebar: <WorkbenchErrorBoundary boundaryName="chat-sidebar" resetKeys={[currentSessionId, sidebarCollapsed]}><PrototypeSidebar visible={chatVisible} layout={sidebar} {...sidebarActions} searchOpen={Boolean(quickOpen)} searchShortcut={commands.binding('search.open')} /></WorkbenchErrorBoundary>,
    ChatSurface: <WorkbenchErrorBoundary boundaryName="chat-surface" resetKeys={[currentSessionId]}>{renderChat}</WorkbenchErrorBoundary>,
    ConfigurationSidebar: help ? !sidebarCollapsed && <Suspense fallback={null}><ManualSidebar width={sidebarWidth - 4} /></Suspense> : view === 'agent' || view === 'settings' ? <Suspense fallback={<div style={{ flex: 'none', width: sidebarCollapsed ? 0 : sidebarWidth - 4 }} />}>{view === 'agent' ? <AgentSidebar section={agentSection} select={pickSection} layout={sidebar} /> : <SettingsSidebar section={selectedSetting} select={pickSection} layout={sidebar} />}</Suspense> : view === 'plugins' || productWorkspace ? null : workbench.sidebar,
    MainSurface: mainSurfaceActive || hasWorkspaceApps ? <MainSurfaceTemplate values={{ knowledgeSurfaceDisplay: mainSurfaceActive && !studioDockMaximized && (!workbench.expandedKind || workbench.transitioning) ? 'flex' : 'none', contentRef: mainSurfaceContentRef }} slots={{
      FindBar: !productWorkspace ? <WorkbenchFindBar open={mainFindOpen} active={mainSurfaceActive && !productWorkspace && !studioDockMaximized} focusTicket={mainFindFocusTicket} containerRef={mainSurfaceContentRef} scopeKey={`${location.pathname}:${location.search}`} onClose={() => setMainFindOpen(false)} /> : null,
      Content: <WorkbenchErrorBoundary boundaryName="main-surface" resetKeys={[location.pathname, agentSection, selectedSetting]}>
      {hasWorkspaceApps && <Suspense fallback={productWorkspace ? <PrototypeLoading /> : null}><ExtensionWorkspaceHost sidebar={sidebar} startResize={startSidebarResize} /></Suspense>}
      {!productWorkspace && !activeHostChatAssistant && <Suspense fallback={<PrototypeLoading />}>{help ? <PrototypeHelpPage returnTo={beforeManual.current} /> : view === 'agent' ? <PrototypeAgentPage section={agentSection} onSectionChange={pickSection} /> : view === 'plugins' ? <PrototypePluginsPage findActive={mainFindOpen} /> : view === 'settings' ? <PrototypeSettingsPage section={selectedSetting} /> : app ? <Routes><Route path="/apps/:extensionId/:appId" element={<ExtensionAppView />} /></Routes> : null}</Suspense>}
    </WorkbenchErrorBoundary> }} /> : null,
    ExpandedSurface: workbench.expanded ? <WorkbenchErrorBoundary boundaryName="expanded-surface" resetKeys={[workbench.expandedKind, currentSessionId]}>{workbench.expanded}</WorkbenchErrorBoundary> : null,
    WorkbenchDock: studioDockVisible && activeStudioEntry ? <WorkbenchErrorBoundary boundaryName="studio-project-dock" resetKeys={[activeStudioEntry.id]}><Suspense fallback={<PrototypeLoading />}><StudioProjectDock project={activeStudioEntry} composerOptions={composerOptions} onQuickOpen={() => setQuickOpen('files')} onOpenWorkspaceSettings={() => workspaceCollections.open(activeStudioEntry)} /></Suspense></WorkbenchErrorBoundary> : workbench.dock ? <WorkbenchErrorBoundary boundaryName="workbench-dock" resetKeys={[currentSessionId]}>{workbench.dock}</WorkbenchErrorBoundary> : null,
    FloatingPanel: <>{!standaloneApp && workbench.floating}<ExtensionAppPopover /></>,
    Overlays: <><SecretaryIncomingCall /><GenUiInstanceHost /><Suspense fallback={null}><HandoffDialogHost /></Suspense><ContextLineageHost draftAssistantApp={activeHostChatAssistant ? { extensionId: activeHostChatAssistant.extension.id, appId: activeHostChatAssistant.app.id } : null} onJumpToSession={(targetSessionId) => {
      const targetSession = useWorkbenchStore.getState().sessions.find((item) => item.id === targetSessionId)
      const targetRoute = resolveSessionChatRoute(targetSession, extensions, theme.customizationSafeMode)
      void sessions.activate({ sessionId: targetSessionId }).then((res) => {
        if (res.ok) navigate(targetRoute)
        else if (res.error.code !== 'cancelled') ui.notify(res.error.message, 'error')
      })
    }} onJumpToMessage={(targetSessionId, targetMessageId) => {
      const targetSession = useWorkbenchStore.getState().sessions.find((item) => item.id === targetSessionId)
      const targetRoute = resolveSessionChatRoute(targetSession, extensions, theme.customizationSafeMode)
      void useWorkbenchStore.getState().loadMessagesThroughTargetForSession(targetSessionId, targetMessageId).then(() => {
        navigate(targetRoute)
        window.setTimeout(() => {
          document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(targetMessageId)}"]`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
        }, 60)
      })
    }} /><Suspense fallback={null}><ProductLinkReceiver /></Suspense><PrototypeLinkContextMenu /><Suspense fallback={null}><BrowserServices sessionId={activeBrowserSessionId} /></Suspense><WorkbenchNotifications /><ServiceCredentialPrompt /><AppShutdownDialog updates={appUpdates} /><PrototypeApprovalFallback visibleSessionIds={[chatVisible ? currentSessionId : null, workbench.visibleSessionId, studioVisibleSessionId, assistantHubDecisionSessionId]} /><LiveVoiceFloatingIsland secretaryPage={assistantHubPage} visibleSessionIds={[chatVisible ? currentSessionId : null, workbench.visibleSessionId, studioVisibleSessionId]} aboveComposer={chatVisible} onJumpToSession={(targetSessionId) => {
      const targetSession = targetSessionId ? useWorkbenchStore.getState().sessions.find(item => item.id === targetSessionId) : undefined
      if (targetSessionId && targetSession?.sessionKind === 'secretary') {
        void openSecretary(navigate, targetSessionId)
      } else if (targetSessionId) {
        const targetRoute = resolveSessionChatRoute(targetSession, extensions, theme.customizationSafeMode)
        void sessions.activate({ sessionId: targetSessionId }).then((res) => {
          if (res.ok) navigate(targetRoute)
          else if (res.error.code !== 'cancelled') ui.notify(res.error.message, 'error')
        })
      } else {
        navigate(activeChatPath)
      }
    }} />{menu.overlay}{quickOpen && <WorkbenchErrorBoundary boundaryName="quick-open" resetKeys={[quickOpen]} onReset={() => setQuickOpen(null)}><Suspense><PrototypeQuickOpen mode={quickOpen} manualReturnTo={beforeManual.current} studioWorkspace={activeStudioQuickOpenWorkspace} onOpenStudioFile={activeStudioEntry ? (relativePath, workspacePath, expanded) => { openStudioSurface(activeStudioEntry.id, 'files', { path: relativePath, workspacePath, ...(expanded ? { maximize: true } : {}) }) } : undefined} onClose={() => setQuickOpen(null)} /></Suspense></WorkbenchErrorBoundary>}</>,
  }} />
}
