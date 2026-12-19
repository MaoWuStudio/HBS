// SPDX-License-Identifier: MPL-2.0
import { SearchField } from '@/components/ui/SearchField'
import { WorkbenchScenePreview } from './WorkbenchScenePreview'
import { StoredDeliverySide } from '../content/SentMediaDeliveries'
import { selectSessionById, selectSessionDraft } from '@/store/sessionIndexSelectors'
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type RefObject,
  type SyntheticEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Archive,
  ArchiveRestore,
  Check,
  GitFork,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2,
} from 'lucide-react'
import type { BuiltinWorkbenchSurface, WorkbenchPanelPlacement, WorkbenchSurface } from '@/app/workbenchStoreTypes'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { ExtensionAppContribution, InstalledExtension } from '@shared/extensions/extensionContracts'
import { isBuiltinModuleId } from '@shared/extensions/builtinModules'
import { isStandaloneExtensionSurfaceApp } from '@shared/extensions/workbenchPackages'
import type { PrototypeComposer } from '@/features/chat/composer/PrototypeComposer'
import { createConversationContext } from '@/features/chat/context/conversationContext'
import { deriveChatSessionTitle, isDraftSessionTitle, isUnfinalizedProvisionalDraftSession } from '@/features/chat/history/chatSessionLifecycle'
import { useChatRuntimeTaskController } from '@/features/chat/turn-control/useChatRuntimeTaskController'
import { formatForkSessionTitle } from '@/features/sessions/forkSessionTitle'
import { isSessionArchived } from '@/features/sessions/sessionArchive'
import { getSessionParentSessionId } from '@/features/sessions/sessionVisibility'
import { normalizePathKey } from '@/features/workspace/workspaceDisplayNames'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { resolveInlinePreviewSource } from '@/features/files/components/fileViewerFormatting'
import { useWorkbenchCommands } from '@/features/commands/workbenchCommands'
import { useBuiltinModules } from '@/features/extensions/BuiltinModuleRegistry'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { closeExtensionWorkbenchSurface, isExtensionWorkbenchSurface } from '@/features/extensions/extensionWorkbenchViews'
import { browserPageViews, useBrowserPageState } from '@/features/browser/browserPageState'
import { browserSurfaceTarget, isBrowserPageSurface } from '@/features/browser/browserPageSurface'
import { useBrowserControlPresence } from '@/features/browser/useBrowserControlPresence'
import {
  acceptTerminalWorkbenchState,
  isTerminalSessionBusy,
  useTerminalWorkbenchState,
} from '@/features/terminal/terminalSessionState'
import {
  isTerminalSessionSurface,
  terminalSessionSurface,
  terminalSurfaceSessionId,
} from '@/features/terminal/terminalSessionSurface'
import {
  clearNewTabSurfaceState,
  createNewTabWorkbenchSurface,
  DEFAULT_NEW_TAB_SURFACE,
  isNewTabBlank,
  isNewTabWorkbenchSurface,
  requestNewTabInputFocus,
} from '@/features/workbench/newTabSurface'
import { WORKBENCH_SURFACE_REGISTRY } from '@/features/workbench/workbenchSurfaceRegistry'
import type { RuntimeTaskCenterModel } from '@/features/runtime/runtimeTaskCenterPresentation'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { resolveSelectedModelOption, useWorkbenchStore, type Workspace } from '@/store'
import {
  beginStudioProjectDraft,
  closeStudioSurface,
  createStudioProjectSession,
  DEFAULT_STUDIO_DOCK_WIDTH,
  findPreferredProjectSession,
  getActiveStudioSurface,
  getStudioProjectTabs,
  isStrictProjectSession,
  MIN_STUDIO_DOCK_WIDTH,
  openStudioExtensionSurface,
  openStudioSurface,
  useActiveStudioSessionId,
  selectStudioProjectFileRoot,
  selectStudioProjectSession,
  setStudioDockMaximized,
  setStudioDockOpen,
  setStudioDockWidth,
  setStudioLedgerSession,
  syncStudioDynamicSurfaces,
  useStudioProjectState,
} from '@/features/extensions/studioProjectSessionState'
import type { ResolvedWorkspaceCollection } from '../shell/WorkspaceCollections'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { PrototypeLoading } from '../shell/PrototypeLoading'
import { SidebarItemMenu, type SidebarMenuEntry } from '../shell/SidebarItemMenu'
import { PrototypeMarkdown } from '../content/PrototypeMarkdown'
import {
  WorkbenchDockTemplate,
  WorkbenchFilesContent,
  type WorkbenchDockTemplateValues,
} from '../templates/WorkbenchDockTemplate'
import { useWorkbenchFilesModel } from './useWorkbenchFilesModel'
import { useWorkbenchGitModel } from './useWorkbenchGitModel'
import { WorkbenchMediaPreview } from './WorkbenchMediaPreview'
import { WorkbenchImagePreview } from './WorkbenchImagePreview'
import { WorkbenchNewTabSurface } from './WorkbenchNewTabSurface'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'
import './StudioProjectDock.css'

const SessionSurface = lazy(() => import('./WorkbenchSessionSurface').then((module) => ({ default: module.WorkbenchSessionSurface })))
const WorkbenchFileTree = lazy(() => import('./WorkbenchFileTree').then((module) => ({ default: module.WorkbenchFileTree })))
const WorkbenchFileOverlays = lazy(() => import('./WorkbenchFileOverlays').then((module) => ({ default: module.WorkbenchFileOverlays })))
const WorkbenchSourceEditor = lazy(() => import('./WorkbenchSourceEditor').then((module) => ({ default: module.WorkbenchSourceEditor })))
const WorkbenchOfficeDocument = lazy(() => import('./WorkbenchOfficeDocument').then((module) => ({ default: module.WorkbenchOfficeDocument })))
const OfficePreviewSwitcher = lazy(() => import('@/features/files/components/OfficePreviewSwitcher').then((module) => ({ default: module.OfficePreviewSwitcher })))
const WorkbenchStructuredPreview = lazy(() => import('./WorkbenchStructuredPreview').then((module) => ({ default: module.WorkbenchStructuredPreview })))
const PackagedSurface = lazy(() => import('@/features/extensions/PackagedWorkbenchSurface').then((module) => ({ default: module.PackagedWorkbenchSurface })))
const LedgerSurface = lazy(() => import('./WorkbenchLedgerSurface').then((module) => ({ default: module.WorkbenchLedgerSurface })))
const TasksSurface = lazy(() => import('./WorkbenchTasksSurface').then((module) => ({ default: module.WorkbenchTasksSurface })))
const ImageCanvasSurface = lazy(() => import('./WorkbenchImageCanvasSurface').then((module) => ({ default: module.WorkbenchImageCanvasSurface })))
const ExtensionSurface = lazy(() => import('@/features/extensions/ExtensionAppView').then((module) => ({ default: module.ExtensionWorkbenchView })))
const ManualPanel = lazy(() => import('../content/PrototypeHelpPage').then((module) => ({ default: module.ManualPanel })))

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

const surfaceScrollPositions = new WeakMap<HTMLElement, { node: HTMLElement; top: number; left: number }[]>()
function saveSurfaceScroll(host: HTMLElement) {
  surfaceScrollPositions.set(host, [...host.querySelectorAll<HTMLElement>('[data-workbench-scroll]')].map((node) => ({ node, top: node.scrollTop, left: node.scrollLeft })))
}
function moveSurfaceHost(host: HTMLElement, destination: HTMLDivElement) {
  if (host.isConnected && destination.isConnected && typeof destination.moveBefore === 'function') destination.moveBefore(host, null)
  else destination.appendChild(host)
}
function StudioSurfaceMount({ element, parking }: { element: HTMLDivElement; parking: RefObject<HTMLDivElement | null> }) {
  const target = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const container = target.current!
    return () => {
      if (!parking.current) return
      for (const host of [...container.children] as HTMLElement[]) {
        if (!host.inert) saveSurfaceScroll(host)
        host.inert = true
        host.setAttribute('aria-hidden', 'true')
        host.style.contentVisibility = 'hidden'
        moveSurfaceHost(host, parking.current)
      }
    }
  }, [parking])
  useLayoutEffect(() => {
    const container = target.current!
    for (const host of [...container.children] as HTMLElement[]) {
      if (host !== element && !host.inert) {
        saveSurfaceScroll(host)
        host.inert = true
        host.setAttribute('aria-hidden', 'true')
        host.style.contentVisibility = 'hidden'
      }
    }
    Object.assign(element.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', contentVisibility: 'visible' })
    element.inert = false
    element.removeAttribute('aria-hidden')
    if (element.parentNode !== container) moveSurfaceHost(element, container)
    for (const { node, top, left } of surfaceScrollPositions.get(element) ?? []) {
      node.scrollTop = top
      node.scrollLeft = left
    }
  }, [element, parking])
  return <div ref={target} style={{ position: 'relative', flex: 1, height: '100%', minHeight: 0, minWidth: 0 }} />
}

export interface StudioProjectDockProps {
  project: ResolvedWorkspaceCollection
  composerOptions?: ComponentProps<typeof PrototypeComposer>
  onQuickOpen: () => void
  onOpenWorkspaceSettings?: () => void
}

export function StudioProjectDock({
  project,
  composerOptions,
  onQuickOpen,
  onOpenWorkspaceSettings,
}: StudioProjectDockProps) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const ui = usePrototypeUi()
  const commands = useWorkbenchCommands()
  const { snapshot: builtinSnapshot } = useBuiltinModules()
  const { extensions } = useInstalledExtensions()
  const studio = useStudioProjectState()
  const filesWorksurface = useWorkbenchStore((state) => state.filesWorksurface)
  const selectedModel = useWorkbenchStore((state) => state.selectedModel)
  const selectedBackendType = useWorkbenchStore((state) => state.selectedBackendType)
  const thinkingTier = useWorkbenchStore((state) => state.thinkingTier)
  const models = useWorkbenchStore((state) => state.availableModels)
  const connectionStatus = useWorkbenchStore((state) => state.connectionStatus)
  const addToast = useWorkbenchStore((state) => state.addToast)
  const browserBusy = useBrowserControlPresence()
  const browserState = useBrowserPageState()
  const browserPages = browserPageViews(browserState)
  const terminalState = useTerminalWorkbenchState(true)
  const terminalSessions = terminalState?.sessions ?? []

  const dockMaximized = studio.dockMaximized
  const dockWidth = studio.dockWidth

  const studioSessionId = useActiveStudioSessionId(project, studio)
  const boundSession = useWorkbenchStore(state => selectSessionById(state, studioSessionId) ?? null)
  const selectedRoot: Workspace | null = useMemo(() => {
    const preferredPath = studio.selectedFileRootByProject[project.id]
    if (preferredPath) {
      const matched = project.roots.find((root) => normalizePathKey(root.path) === normalizePathKey(preferredPath))
      if (matched) return matched
    }
    return project.roots[0] ?? null
  }, [project.id, project.roots, studio.selectedFileRootByProject])

  useEffect(() => {
    syncStudioDynamicSurfaces(project.id, { studioSessionId, browserState, terminalState })
  }, [browserState, project.id, studioSessionId, terminalState])

  const surfaceEnabled = useCallback((surface: WorkbenchSurface) => (
    isBrowserPageSurface(surface)
      ? builtinSnapshot.modules.browser
      : isTerminalSessionSurface(surface)
        ? builtinSnapshot.modules.terminal
        : !isBuiltinModuleId(surface) || builtinSnapshot.modules[surface]
  ), [builtinSnapshot.modules])

  const storedTabs = useMemo(
    () => getStudioProjectTabs(project.id, studio).filter(surfaceEnabled),
    [project.id, studio, surfaceEnabled],
  )
  const effectiveTabs: WorkbenchSurface[] = storedTabs.length ? storedTabs : [DEFAULT_NEW_TAB_SURFACE]
  const rawActiveSurface = getActiveStudioSurface(project.id, studio)
  const shownSurface: WorkbenchSurface = rawActiveSurface && effectiveTabs.includes(rawActiveSurface)
    ? rawActiveSurface
    : effectiveTabs[0] ?? DEFAULT_NEW_TAB_SURFACE

  const [windowWidth, setWindowWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1280))
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const effectiveWidth = dockMaximized ? Math.max(320, windowWidth - 46) : dockWidth
  const layoutKey = `${project.id}:${dockMaximized ? 'expanded' : 'docked'}:${dockWidth}:${windowWidth}`

  const [seamHover, setSeamHover] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  useEffect(() => {
    if (!menuOpen) return
    const close = (event: MouseEvent) => {
      if (event.target instanceof Element && !event.target.closest('[data-screen-label="面板 tab 栏"]')) {
        setMenuOpen(false)
      }
    }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenuOpen(false) }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', key)
    }
  }, [menuOpen])

  // Resizable left border drag handling (protects iframe pointer events via body[data-hbs-panel-resizing])
  const dragRef = useRef<{ startX: number; startWidth: number; latestWidth: number; cursor: string; userSelect: string } | null>(null)
  const dockElRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      const current = dragRef.current
      if (!current) return
      const dx = event.clientX - current.startX
      const maxWidth = Math.max(MIN_STUDIO_DOCK_WIDTH, window.innerWidth - 340)
      const nextWidth = Math.min(Math.max(MIN_STUDIO_DOCK_WIDTH, current.startWidth - dx), maxWidth)
      current.latestWidth = nextWidth
      dockElRef.current?.style.setProperty('--hbs-studio-dock-width', `${nextWidth}px`)
    }
    const onEnd = () => {
      const current = dragRef.current
      if (!current) return
      dragRef.current = null
      document.body.style.cursor = current.cursor
      document.body.style.userSelect = current.userSelect
      delete document.body.dataset.hbsPanelResizing
      setStudioDockWidth(current.latestWidth, true)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onEnd)
    window.addEventListener('blur', onEnd)
    return () => {
      onEnd()
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onEnd)
      window.removeEventListener('blur', onEnd)
    }
  }, [])

  const startResize = (event: SyntheticEvent<HTMLElement>) => {
    const native = event.nativeEvent as MouseEvent
    if (native.button !== 0 || dockMaximized) return
    event.preventDefault()
    dragRef.current = {
      startX: native.clientX,
      startWidth: dockWidth,
      latestWidth: dockWidth,
      cursor: document.body.style.cursor,
      userSelect: document.body.style.userSelect,
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.body.dataset.hbsPanelResizing = 'dock'
  }

  // Project-exclusive session picker state
  const [pickerPos, setPickerPos] = useState<{ left: number; top: number } | null>(null)
  const pickerSessions = useWorkbenchStore(state => pickerPos ? state.sessions : null)
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [rowMenu, setRowMenu] = useState<{ sessionId: string; x: number; y: number } | null>(null)
  const [renaming, setRenaming] = useState<{ sessionId: string; value: string } | null>(null)
  const pickerRootRef = useRef<HTMLDivElement>(null)

  const openPicker = useCallback((event?: SyntheticEvent<HTMLElement>) => {
    const target = event?.currentTarget
    const rect = target?.getBoundingClientRect()
    const width = 296
    setPickerPos({
      left: Math.max(8, Math.min(rect?.left ?? window.innerWidth - width - 16, window.innerWidth - width - 8)),
      top: Math.min(rect ? rect.bottom + 6 : 84, window.innerHeight - 260),
    })
    setQuery('')
    setRowMenu(null)
    setRenaming(null)
    setShowArchived(false)
  }, [])

  const closePicker = useCallback(() => {
    setPickerPos(null)
    setRowMenu(null)
    setRenaming(null)
  }, [])

  useEffect(() => {
    if (!pickerPos) return
    const onDown = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-screen-label="项目会话操作"]')) return
      if (event.target instanceof Node && !pickerRootRef.current?.contains(event.target)) {
        closePicker()
      }
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (rowMenu) { setRowMenu(null); return }
      if (renaming) { setRenaming(null); return }
      closePicker()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [closePicker, pickerPos, renaming, rowMenu])

  const commitInlineRename = async (targetId: string) => {
    if (!renaming || renaming.sessionId !== targetId) return
    const nextTitle = renaming.value.trim()
    setRenaming(null)
    if (!nextTitle) return
    const existing = useWorkbenchStore.getState().sessions.find((entry) => entry.id === targetId)
    if (!existing || existing.title.trim() === nextTitle) return
    try {
      await useWorkbenchStore.getState().renameSession(targetId, nextTitle)
    } catch (failure) {
      ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')
    }
  }

  const selectFallbackSession = (excludedId: string) => {
    const remaining = useWorkbenchStore.getState().sessions.filter((entry) => entry.id !== excludedId)
    const next = findPreferredProjectSession(remaining, project)
    selectStudioProjectSession(project.id, next?.id ?? null)
  }

  const forkProjectSession = async (target: SessionInfo) => {
    const primaryRoot = project.roots[0]
    if (!primaryRoot?.path) return
    try {
      const state = useWorkbenchStore.getState()
      const preferences = Object.fromEntries(
        Object.entries(target.metadata ?? {}).filter(
          ([key]) => key.startsWith('preferred') || key === 'workContext' || key === 'agentConfig',
        ),
      )
      const collectionId = project.explicit ? project.id : null
      const cloned = await state.cloneMessagesToBranch(target.id, {
        title: formatForkSessionTitle(target.title, uiText('会话'), (baseTitle) => uiText('{{title}} · 分叉', { title: baseTitle })),
        backendType: target.backendType,
        model: target.model,
        parentSessionId: target.id,
        metadata: {
          ...preferences,
          parentSessionId: target.id,
          preferredWorkspaceId: primaryRoot.id,
          preferredWorkspacePath: primaryRoot.path,
          preferredProjectPath: primaryRoot.path,
          preferredWorkspaceCollectionId: collectionId,
        },
      })
      selectStudioProjectSession(project.id, cloned.session.id)
      closePicker()
    } catch (failure) {
      ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')
    }
  }

  // Lazy session creation on first message send; never mutates global chat session or workspace
  const ensureSessionBeforeSend = useCallback(async (input?: { content?: string }) => {
    if (studioSessionId) return studioSessionId
    return createStudioProjectSession(project, input?.content, uiText('新对话'))
  }, [project, studioSessionId, uiText])

  const isProvisionalStudioSession = useWorkbenchStore(state => Boolean(selectSessionDraft(state, studioSessionId)))
  const prepareSessionBeforeSend = useCallback(async ({
    content,
    onSessionReady,
  }: {
    content: string
    now: number
    onSessionReady?: (readySessionId: string) => void
  }): Promise<string | null> => {
    if (!studioSessionId) return createStudioProjectSession(project, content, uiText('新对话'))
    const state = useWorkbenchStore.getState()
    const target = state.sessions.find((entry) => entry.id === studioSessionId) ?? null
    const owner = selectSessionDraft(state, studioSessionId)
    if (!owner || !target) return studioSessionId
    onSessionReady?.(studioSessionId)
    const derivedTitle = deriveChatSessionTitle(content) ?? uiText('新对话')
    const nextTitle = isDraftSessionTitle(target.title, uiText('新对话')) ? derivedTitle : target.title
    await state.finalizeDraftSession(studioSessionId, {
      provisionalOwnerToken: owner.ownerToken,
      title: nextTitle,
      taskDescription: content,
    })
    return studioSessionId
  }, [project, studioSessionId, uiText])

  const studioComposer: ComponentProps<typeof PrototypeComposer> | null = useMemo(() => {
    if (!composerOptions) return null
    return {
      ...composerOptions,
      prepareSessionBeforeSend: isProvisionalStudioSession ? prepareSessionBeforeSend : undefined,
      ensureSessionBeforeSend: async ({ content }) => ensureSessionBeforeSend({ content }),
      getConversationContextBeforeSend: (input) => createConversationContext({
        surface: 'surface-side-panel',
        workspace: selectedRoot ?? project.roots[0] ?? null,
        lifecycle: { kind: 'session' },
        now: input.now,
      }),
    }
  }, [composerOptions, ensureSessionBeforeSend, isProvisionalStudioSession, prepareSessionBeforeSend, project.roots, selectedRoot])

  // Scoped Git Diff model (strictly bound to this Studio project's active root & session)
  const diffVisible = shownSurface === 'diff'
  const diff = useWorkbenchGitModel({
    visible: diffVisible,
    summaryVisible: Boolean(selectedRoot),
    workspaceOverride: selectedRoot,
    sessionIdOverride: studioSessionId,
  })

  // Scoped Files model (strictly bound to project.roots, supports multi-folder root switching)
  const filesVisible = shownSurface === 'files' && Boolean(selectedRoot)
  const [rootMenuOpen, setRootMenuOpen] = useState(false)
  useEffect(() => setRootMenuOpen(false), [project.id, shownSurface])

  const files = useWorkbenchFilesModel({
    visible: filesVisible,
    width: effectiveWidth,
    expanded: dockMaximized,
    ensureSideSession: () => ensureSessionBeforeSend(),
    tooltip: ui.tip,
    gitFiles: diff.gitFiles,
    gitWorkspacePath: diff.gitWorkspacePath,
    browseWorkspace: selectedRoot,
  })

  const requestedFile = studio.requestedFileByProject[project.id]
  const handledFileTokenRef = useRef<number>(0)
  useEffect(() => {
    if (!filesVisible || !requestedFile || !files.workspacePath) return
    if (handledFileTokenRef.current === requestedFile.token) return
    if (requestedFile.workspacePath && normalizePathKey(requestedFile.workspacePath) !== normalizePathKey(files.workspacePath)) return
    handledFileTokenRef.current = requestedFile.token
    void files.selectFile(requestedFile.path)
  }, [files, filesVisible, requestedFile])

  const chooseProjectRoot = async (nextRoot: Workspace) => {
    if (!await files.controller.handleBeforeWorkspaceChange()) return
    selectStudioProjectFileRoot(project.id, nextRoot.path)
    setRootMenuOpen(false)
  }

  // Scoped Tasks controller for the Studio project
  const currentModel = resolveSelectedModelOption(models, selectedModel, selectedBackendType)
  const runtime = useChatRuntimeTaskController({
    visible: shownSurface === 'tasks',
    isGenerating: false,
    currentSessionId: studioSessionId,
    workspacePath: selectedRoot?.path,
    connectionStatus,
    addToast,
    t,
    selectedBackendType,
    selectedModel,
    currentModel,
    thinkingTier,
    getConversationContextBeforeSend: (input) => studioComposer?.getConversationContextBeforeSend?.(input) ?? null,
  })
  const studioTasks: RuntimeTaskCenterModel = {
    tasks: runtime.runtimeTaskCenterPanelTasks,
    outputStateByTaskKey: runtime.runtimeTaskCenterOutputStateByTaskKey,
    onToggleTask: runtime.handleRuntimeTaskCenterToggleTask,
    onLoadMore: (task) => { void runtime.loadRuntimeTaskCenterOutput(task) },
    onCancel: runtime.cancelProviderNeutralTask,
    actionKey: runtime.providerNeutralTaskActionKey,
    busy: runtime.providerNeutralTaskHistoryClearBusy,
    onRemove: (task) => runtime.removeProviderNeutralTaskHistory([task]),
    onClear: (selected = []) => runtime.removeProviderNeutralTaskHistory(selected),
    confirmClear: () => ui.confirm({
      title: uiText('移除历史记录'),
      body: uiText('从任务面移除这些历史记录，保留原始日志；不会终止进程或确认未知结果。'),
      label: uiText('移除'),
    }),
  }

  // Project-scoped surface actions (never mutate global Chat's workbenchPanel)
  const createStudioTerminal = useCallback(async (options?: {
    replaceSurface?: WorkbenchSurface
    placement?: WorkbenchPanelPlacement
    cwd?: string
  }): Promise<WorkbenchSurface | null> => {
    if (!builtinSnapshot.modules.terminal) return null
    const create = typeof window !== 'undefined' ? window.workbench?.terminalWorkbenchCreate : undefined
    const maximize = options?.placement === 'expanded' ? true : undefined
    if (typeof create !== 'function') {
      openStudioSurface(project.id, 'terminal', {
        replaceSurface: options?.replaceSurface,
        ...(maximize !== undefined ? { maximize } : {}),
      })
      return 'terminal'
    }
    const cwd = options?.cwd ?? selectedRoot?.path ?? undefined
    const next = await create({ ...(cwd ? { cwd } : {}), columns: 80, rows: 24 })
    const created = (next.selectedId ? next.sessions.find((item) => item.id === next.selectedId) : undefined) ?? next.sessions.at(-1)
    acceptTerminalWorkbenchState(next)
    if (!created) return null
    const surface = terminalSessionSurface(created.id)
    openStudioSurface(project.id, surface, {
      replaceSurface: options?.replaceSurface,
      ...(maximize !== undefined ? { maximize } : {}),
    })
    return surface
  }, [builtinSnapshot.modules.terminal, project.id, selectedRoot?.path])

  const openStudioTargetSurface = useCallback((
    target: WorkbenchSurface,
    options?: {
      replaceSurface?: WorkbenchSurface
      placement?: WorkbenchPanelPlacement
      path?: string
      workspacePath?: string
    },
  ) => {
    openStudioSurface(project.id, target, {
      replaceSurface: options?.replaceSurface,
      ...(options?.placement === 'expanded' ? { maximize: true } : {}),
      ...(options?.path ? { path: options.path } : {}),
      ...(options?.workspacePath ? { workspacePath: options.workspacePath } : {}),
      ...(target === 'ledger' ? { project, primarySessionId: studioSessionId } : {}),
    })
  }, [project, studioSessionId])

  const openStudioExtension = useCallback((
    extension: InstalledExtension,
    app: ExtensionAppContribution,
    workspaceId?: string,
    options?: { replaceSurface?: WorkbenchSurface; placement?: WorkbenchPanelPlacement },
  ) => {
    const model = resolveSelectedModelOption(models, selectedModel, selectedBackendType)
    openStudioExtensionSurface(
      project.id,
      {
        extensionId: extension.id,
        appId: app.id,
        title: app.title,
        ...(workspaceId ?? selectedRoot?.id ? { workspaceId: workspaceId ?? selectedRoot?.id } : {}),
        sessionId: studioSessionId,
        ...(model ? { modelId: model.id } : {}),
      },
      {
        replaceSurface: options?.replaceSurface,
        ...(options?.placement === 'expanded' ? { maximize: true } : {}),
      },
    )
  }, [models, project.id, selectedBackendType, selectedModel, selectedRoot?.id, studioSessionId])

  const handleNewTabClick = useCallback(() => {
    setMenuOpen(false)
    if (isNewTabBlank(shownSurface)) {
      requestNewTabInputFocus(shownSurface)
      return
    }
    openStudioSurface(project.id, createNewTabWorkbenchSurface())
  }, [project.id, shownSurface])

  // Persistent DOM hosts per visited surface in this Studio project
  const [hosts] = useState<Partial<Record<WorkbenchSurface, HTMLDivElement>>>({})
  const hostFor = (surface: WorkbenchSurface) => {
    const existing = hosts[surface]
    if (existing) {
      if (surface === 'session') existing.dataset.hbsLinkSession = studioSessionId ?? ''
      return existing
    }
    const element = document.createElement('div')
    element.style.height = '100%'
    element.style.minHeight = '0'
    element.style.minWidth = '0'
    if (surface === 'files') {
      element.style.display = 'flex'
      element.style.flexDirection = 'column'
    }
    element.dataset.workbenchPersistentSurface = surface
    if (surface === 'session') element.dataset.hbsLinkSession = studioSessionId ?? ''
    hosts[surface] = element
    return element
  }
  const parking = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    for (const element of Object.values(hosts)) {
      if (element && !element.parentNode) parking.current?.appendChild(element)
    }
  })

  const visited = useRef(new Set<WorkbenchSurface>())
  for (const surface of effectiveTabs) visited.current.add(surface)
  visited.current.add(shownSurface)
  const isDynamicSurface = (key: string) => (
    isExtensionWorkbenchSurface(key)
    || isBrowserPageSurface(key)
    || isTerminalSessionSurface(key)
    || isNewTabWorkbenchSurface(key)
  )
  const keepDynamicSurface = (key: string) => (
    effectiveTabs.includes(key as WorkbenchSurface) || shownSurface === key
  )
  for (const surface of visited.current) {
    if (isDynamicSurface(surface) && !keepDynamicSurface(surface)) visited.current.delete(surface)
  }
  useLayoutEffect(() => {
    for (const key of Object.keys(hosts)) {
      if (isDynamicSurface(key) && !keepDynamicSurface(key)) {
        hosts[key as WorkbenchSurface]?.remove()
        delete hosts[key as WorkbenchSurface]
      }
    }
  }, [effectiveTabs, hosts, shownSurface])

  const shown = (surface: WorkbenchSurface) => shownSurface === surface

  const icon = (props: { path?: unknown; size?: unknown }) => (
    <FileTypeIcon path={typeof props.path === 'string' ? props.path : ''} size={Number(props.size) || 14} />
  )
  const tree = () => (
    <Suspense>
      <WorkbenchFileTree
        values={files.treeValues(true)}
        workspace={selectedRoot?.name ?? project.name}
        workspacePath={files.workspacePath || undefined}
        menuOpen={rootMenuOpen}
        onToggleMenu={() => setRootMenuOpen((prev) => !prev)}
        choices={project.roots.map((entry) => ({
          name: entry.name,
          path: entry.path,
          active: normalizePathKey(entry.path) === normalizePathKey(selectedRoot?.path ?? ''),
          pick: () => { void chooseProjectRoot(entry).catch((failure) => ui.notify(String(failure), 'error')) },
        }))}
        onNewFile={files.startNewFile}
        onImportExternal={() => { void files.importExternalFromPicker() }}
        onDropExternalFiles={(droppedFiles, targetParent) => { void files.dropExternalFiles(droppedFiles, targetParent) }}
        onMoveOrCopyEntry={files.moveOrCopyTreeEntry}
        filter={files.treeFilter}
        onFilterChange={files.setTreeFilter}
        filterNotice={files.filterNotice}
        onContextMenu={files.treeContextMenu}
      />
    </Suspense>
  )

  const imageSource = files.file?.kind === 'image' ? resolveInlinePreviewSource(files.file) : null
  const fileSlots = {
    PreviewActions: <span ref={files.setPreviewControlsHost} style={{ display: 'flex', flex: 'none' }} />,
    FileIcon: icon,
    FileTree: tree,
    OfficePreview: ({ children }: { children: React.ReactNode }) => files.file ? (
      <Suspense fallback={<PrototypeLoading />}>
        <OfficePreviewSwitcher
          key={`${files.workspacePath}\n${files.file.path}`}
          ref={files.documentPreview}
          toolbarHost={files.previewControlsHost}
          contentActions={() => [{ label: uiText('重新加载'), click: files.office.reload }]}
          file={files.file}
          workspacePath={files.workspacePath}
          operationContext={files.controller.workspaceFileOperationContext}
          visible={filesVisible}
          onModeChange={files.clearSelection}
          content={() => files.office.data
            ? children
            : <div role={files.office.error ? 'alert' : 'status'} style={{ padding: 24 }}>{files.office.error || uiText('正在读取文件…')}</div>}
        />
      </Suspense>
    ) : children,
    Blocks: () => (
      <div style={{ maxWidth: 720, margin: '0 auto', padding: '16px 14px 48px' }}>
        {files.office.data?.kind === 'document'
          ? <WorkbenchOfficeDocument nodes={files.office.data.nodes} warnings={files.office.data.warnings} />
          : <PrototypeMarkdown content={files.markdownContent} workspaceRoot={files.workspacePath || undefined} relativePath={files.path} sessionId={studioSessionId ?? undefined} />}
      </div>
    ),
    ImageStage: files.values.isImageState && files.file ? (
      <WorkbenchImagePreview
        key={files.workspacePath}
        file={files.file}
        workspacePath={files.workspacePath}
        sessionId={studioSessionId}
        operationContext={files.controller.workspaceFileOperationContext}
        previewRef={files.documentPreview}
        treeNodes={files.controller.worksurfaceTree}
        onSelectSibling={files.selectFile}
        expanded={dockMaximized}
        onRefresh={async () => { await files.controller.loadFileContent(files.workspacePath, files.path || files.file!.path) }}
      />
    ) : null,
    ImageContent: imageSource ? <img src={imageSource} alt={files.file?.path} style={{ width: '100%', height: '100%', objectFit: 'contain' }} /> : null,
    MediaContent: files.isScene && files.file ? <WorkbenchScenePreview key={JSON.stringify([files.workspacePath, files.file.path, studioSessionId])}
      treeNodes={files.controller.worksurfaceTree} onSelectSibling={files.selectFile}
      source={{ workspacePath: files.workspacePath, relativePath: files.file.path }}
      visible={filesVisible} context={files.controller.workspaceFileOperationContext} target={{ sessionId: studioSessionId, scope: 'side' }} />
      : files.file && (files.file.kind === 'pdf' || files.file.kind === 'audio' || files.file.kind === 'video') ? (
      <WorkbenchMediaPreview
        key={`${files.workspacePath}\n${files.file.kind === 'pdf' ? `pdf:${files.file.path}` : files.file.kind}`}
        file={files.file}
        workspacePath={files.workspacePath}
        operationContext={files.controller.workspaceFileOperationContext}
        previewRef={files.documentPreview}
        treeNodes={files.controller.worksurfaceTree}
        onSelectSibling={files.selectFile}
        toolbarHost={files.previewControlsHost}
        visible={filesVisible}
        onRefresh={async () => { await files.controller.loadFileContent(files.workspacePath, files.path || files.file!.path) }}
      />
    ) : null,
    StructuredContent: files.file && files.structuredKind ? (
      <Suspense fallback={<PrototypeLoading />}>
        <WorkbenchStructuredPreview
          key={`${files.workspacePath}\n${files.file.path}\n${files.structuredKind}`}
          kind={files.structuredKind}
          file={files.file}
          workspacePath={files.workspacePath}
          sessionId={studioSessionId}
          previewRef={files.documentPreview}
        />
      </Suspense>
    ) : null,
  }

  // Build Chat-standard panelTabs & surfaceItems
  const sessionTitle = boundSession?.title || uiText('新对话')
  const tabsRoomy = effectiveTabs.length * 78 + 40 <= effectiveWidth - 95
  const projectExtensionViews = studio.extensionViewsByProject[project.id] ?? {}

  const panelTabs = effectiveTabs.map((surface) => {
    const page = browserPages.find((entry) => entry.surface === surface)
    const termSession = isTerminalSessionSurface(surface)
      ? terminalSessions.find((item) => item.id === terminalSurfaceSessionId(surface))
      : undefined
    const extView = projectExtensionViews[surface]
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
            ? { name: extView?.title ?? '扩展工作面', title: extView?.title ?? '扩展工作面', p1: 'M3 3h18v18H3z', p2: 'M3 9h18M9 9v12', shortcut: '' }
            : SURFACE_PRESENTATION[surface as BuiltinWorkbenchSurface] ?? SURFACE_PRESENTATION.session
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
      aiDot: surface === 'browser' && browserBusy,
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
      hasBadge: surface === 'diff' && Boolean(diff.diffCount),
      badge: surface === 'diff' ? diff.diffCount : undefined,
      isSide: surface === 'session' && Boolean(boundSession && getSessionParentSessionId(boundSession)),
      hasSwitch: surface === 'session',
      nameMax: surface === 'session' || page || isTerminalSessionSurface(surface) || isNewTabWorkbenchSurface(surface) ? '160px' : 'none',
      pick: (event: SyntheticEvent<HTMLElement>) => {
        event.stopPropagation()
        openPicker(event)
      },
      click: () => {
        setMenuOpen(false)
        if (page) {
          void import('@/features/browser/browserPresentationState')
            .then((module) => module.showBrowserPage(page.target, { studioCollectionId: project.id }))
            .catch((error) => addToast({ type: 'error', message: String(error) }))
          return
        }
        if (isTerminalSessionSurface(surface)) {
          const id = terminalSurfaceSessionId(surface)
          if (id && typeof window.workbench?.terminalWorkbenchSelect === 'function') {
            void window.workbench.terminalWorkbenchSelect(id, studioSessionId)
              .then((next) => { if (next) acceptTerminalWorkbenchState(next) })
              .catch((error) => addToast({ type: 'error', message: String(error) }))
          }
          openStudioSurface(project.id, surface)
          return
        }
        if (surface === DEFAULT_NEW_TAB_SURFACE && !storedTabs.includes(DEFAULT_NEW_TAB_SURFACE)) {
          requestNewTabInputFocus(DEFAULT_NEW_TAB_SURFACE)
          return
        }
        openStudioSurface(project.id, surface, surface === 'ledger' ? { project, primarySessionId: studioSessionId } : undefined)
      },
      close: (event: SyntheticEvent<HTMLElement>) => {
        event.stopPropagation()
        if (isBrowserPageSurface(surface)) {
          void import('@/features/browser/browserPresentationState')
            .then((module) => module.closeBrowserPage(surface, { studioCollectionId: project.id }))
            .catch((error) => addToast({ type: 'error', message: String(error) }))
          return
        }
        if (isTerminalSessionSurface(surface)) {
          void (async () => {
            if (isTerminalSessionBusy(termSession)) {
              const confirmed = await ui.confirm({
                title: uiText('关闭正在运行的终端？'),
                body: uiText('「{{title}}」当前仍有命令或程序正在运行，关闭标签页将终止该终端进程。', { title: termSession?.title || uiText('终端') }),
                label: uiText('终止并关闭'),
              })
              if (!confirmed) return
            }
            const termId = terminalSurfaceSessionId(surface)
            if (termId && typeof window.workbench?.terminalWorkbenchClose === 'function') {
              const next = await window.workbench.terminalWorkbenchClose(termId)
              if (next) acceptTerminalWorkbenchState(next)
            }
            if (isExtensionWorkbenchSurface(surface)) {
          closeExtensionWorkbenchSurface(surface, () => closeStudioSurface(project.id, surface))
          return
        }
        closeStudioSurface(project.id, surface)
          })().catch((error) => addToast({ type: 'error', message: String(error) }))
          return
        }
        if (isNewTabWorkbenchSurface(surface)) {
          clearNewTabSurfaceState(surface)
          if (surface === DEFAULT_NEW_TAB_SURFACE && !storedTabs.includes(DEFAULT_NEW_TAB_SURFACE)) {
            setStudioDockOpen(false)
            return
          }
        }
        if (isExtensionWorkbenchSurface(surface)) {
          closeExtensionWorkbenchSurface(surface, () => closeStudioSurface(project.id, surface))
          return
        }
        closeStudioSurface(project.id, surface)
      },
    }
  })

  const surfaceItems = (['diff', 'files', 'images', 'session', 'terminal', 'browser', 'ledger', 'tasks', 'help'] satisfies BuiltinWorkbenchSurface[])
    .filter((surface) => surface in WORKBENCH_SURFACE_REGISTRY && (!isBuiltinModuleId(surface) || builtinSnapshot.modules[surface]))
    .map((surface) => {
      const presentation = SURFACE_PRESENTATION[surface]
      return {
        key: surface === 'files' || surface === 'help' ? '' : commands.binding(`surface.${surface}`),
        name: uiText(surface === 'diff' ? '审阅变更' : surface === 'session' ? '侧边会话' : presentation.name),
        p1: presentation.p1,
        p2: presentation.p2,
        divider: surface === 'session',
        color: 'var(--text-primary)',
        hoverBg: 'var(--hover)',
        click: () => {
          setMenuOpen(false)
          if (surface === 'terminal') {
            void createStudioTerminal().catch((error) => addToast({ type: 'error', message: String(error) }))
            return
          }
          openStudioSurface(project.id, surface, surface === 'ledger' ? { project, primarySessionId: studioSessionId } : undefined)
        },
      }
    })

  const extensionSurfaceItems = extensions
    .filter((extension) => extension.enabled)
    .flatMap((extension) => extension.contributes.apps
      .filter((app) => isStandaloneExtensionSurfaceApp(extension, app))
      .map((app) => ({
        key: '',
        name: app.title,
        p1: 'M3 3h18v18H3z',
        p2: 'M3 9h18M9 9v12',
        divider: false,
        color: 'var(--text-primary)',
        hoverBg: 'var(--hover)',
        click: () => {
          setMenuOpen(false)
          openStudioExtension(extension, app)
        },
      })))

  const dockValues: WorkbenchDockTemplateValues = {
    ...files.values,
    dockWidthPx: dockMaximized ? '100%' : 'var(--hbs-studio-dock-width)',
    dockSide: 'right',
    dockResizeStart: startResize,
    dockResizeReset: () => setStudioDockWidth(DEFAULT_STUDIO_DOCK_WIDTH, true),
    dockSeamEnter: () => setSeamHover(true),
    dockSeamLeave: () => setSeamHover(false),
    dockSeamLine: seamHover ? 'var(--border-strong)' : 'transparent',
    dockSeamTip: seamHover,
    panelNoTabs: false,
    panelHasTabs: true,
    panelTabs,
    newTabLabel: uiText('新建标签页'),
    onNewTabClick: handleNewTabClick,
    panelMenuOpen: menuOpen,
    panelMenuBg: menuOpen ? 'var(--selected)' : 'transparent',
    togglePanelMenu: () => setMenuOpen((value) => !value),
    closePanelMenu: () => setMenuOpen(false),
    surfaceItems: [...surfaceItems, ...extensionSurfaceItems],
    launcherItems: surfaceItems,
    tipNewSurf: ui.tip(uiText('新建标签页'), commands.binding('surface.browser')),
    tipZoom: ui.tip(dockMaximized ? uiText('收回工作面板') : uiText('放大为全页')),
    panelZoomed: dockMaximized,
    zoomTab: () => {
      setMenuOpen(false)
      setStudioDockMaximized(!dockMaximized)
    },
    panelIsSession: shownSurface === 'session',
    panelIsDiff: false,
    panelIsFiles: shownSurface === 'files',
    panelIsSurface: shownSurface !== 'session' && shownSurface !== 'files',
    panelNarrow: effectiveWidth < 380,
    quickOpen: onQuickOpen,
  }

  // Render project-exclusive session picker popover
  let sessionPicker: React.ReactNode = null
  if (pickerPos && pickerSessions) {
    const allProjectSessions = pickerSessions.filter((entry) => (
      isStrictProjectSession(entry, project)
      && (!isUnfinalizedProvisionalDraftSession(entry, uiText('新对话')) || entry.id === studioSessionId)
    ))
    const archivedCount = allProjectSessions.filter((entry) => isSessionArchived(entry)).length
    const scoped = allProjectSessions
      .filter((entry) => (showArchived ? isSessionArchived(entry) : !isSessionArchived(entry)))
      .sort((a, b) => {
        const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
        if (pinDiff !== 0) return pinDiff
        return (b.lastMessageAt ?? b.updatedAt ?? 0) - (a.lastMessageAt ?? a.updatedAt ?? 0)
      })
    const q = query.trim().toLowerCase()
    const rows = scoped.filter((entry) => !q || entry.title.toLowerCase().includes(q))
    const menuSession = rowMenu ? allProjectSessions.find((entry) => entry.id === rowMenu.sessionId) ?? null : null
    const menuItems: SidebarMenuEntry[] = menuSession ? [
      {
        label: uiText('重命名'),
        icon: <Pencil size={13} />,
        action: () => {
          setRowMenu(null)
          setRenaming({ sessionId: menuSession.id, value: menuSession.title })
        },
      },
      {
        label: uiText(menuSession.pinned ? '取消置顶' : '置顶'),
        icon: menuSession.pinned ? <PinOff size={13} /> : <Pin size={13} />,
        action: () => {
          setRowMenu(null)
          void useWorkbenchStore.getState().setSessionPinned(menuSession.id, !menuSession.pinned).catch((failure: unknown) => {
            ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')
          })
        },
      },
      {
        label: uiText('创建聊天分支'),
        icon: <GitFork size={13} />,
        disabled: (menuSession.messageCount ?? 0) <= 0,
        action: () => { void forkProjectSession(menuSession) },
      },
      { separator: true },
      {
        label: uiText(isSessionArchived(menuSession) ? '取消归档' : '归档'),
        icon: isSessionArchived(menuSession) ? <ArchiveRestore size={13} /> : <Archive size={13} />,
        action: () => {
          setRowMenu(null)
          void (async () => {
            try {
              const store = useWorkbenchStore.getState()
              if (isSessionArchived(menuSession)) {
                await store.unarchiveSession(menuSession.id)
                selectStudioProjectSession(project.id, menuSession.id)
                setShowArchived(false)
              } else {
                const wasCurrent = menuSession.id === studioSessionId
                await store.archiveSession(menuSession.id)
                if (wasCurrent) selectFallbackSession(menuSession.id)
              }
            } catch (failure) {
              ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')
            }
          })()
        },
      },
      {
        label: uiText('永久删除'),
        icon: <Trash2 size={13} />,
        danger: true,
        action: () => {
          setRowMenu(null)
          void (async () => {
            const confirmed = await ui.confirm({
              title: uiText('永久删除'),
              body: uiText('「{{name}}」将被永久删除，无法再恢复。', { name: menuSession.title }),
              label: uiText('永久删除'),
            })
            if (!confirmed) return
            try {
              const wasCurrent = menuSession.id === studioSessionId
              await useWorkbenchStore.getState().removeSession(menuSession.id)
              await window.workbench?.trashDeletePermanent?.({ itemId: menuSession.id, kind: 'session' }).catch(() => undefined)
              if (wasCurrent) selectFallbackSession(menuSession.id)
            } catch (failure) {
              ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')
            }
          })()
        },
      },
    ] : []

    sessionPicker = (
      <div ref={pickerRootRef}>
        <div
          data-screen-label="会话选择器"
          data-project-session-picker="true"
          style={{
            position: 'fixed',
            left: pickerPos.left,
            top: pickerPos.top,
            width: '296px',
            background: 'var(--surface-elevated)',
            border: '1px solid var(--border-subtle)',
            borderRadius: '10px',
            boxShadow: 'var(--shadow-pop)',
            padding: '4px',
            zIndex: 119,
          } as CSSProperties}
        >
          <SearchField type="text" shellClassName="hbs-studio-session-search" value={query} onValueChange={setQuery}
            placeholder={uiText('搜索项目会话…')} aria-label={uiText('搜索项目会话')} />
          <button
            type="button"
            data-action="new-studio-session"
            onClick={() => {
              beginStudioProjectDraft(project.id)
              closePicker()
            }}
            className="hbs-sessionpicker-1"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '7px',
              width: '100%',
              height: '28px',
              padding: '0 8px',
              borderRadius: '6px',
              cursor: 'pointer',
              fontSize: '12px',
              color: 'var(--text-primary)',
            }}
          >
            <Plus size={12} style={{ color: 'var(--text-tertiary)', flex: 'none' }} />
            <span style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>{uiText('新建项目会话')}</span>
          </button>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              height: '24px',
              padding: '0 8px',
              fontSize: '10.5px',
              color: 'var(--text-faint)',
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {showArchived ? uiText('已归档项目会话') : `${uiText('项目专属会话')} · ${project.name}`}
            </span>
            {(archivedCount > 0 || showArchived) && (
              <button
                type="button"
                onClick={() => { setShowArchived((prev) => !prev); setRowMenu(null); setRenaming(null) }}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--accent)',
                  fontSize: '10.5px',
                  cursor: 'pointer',
                  padding: '0 2px',
                  flex: 'none',
                }}
              >
                {showArchived ? uiText('返回活动') : `${uiText('已归档')} (${archivedCount})`}
              </button>
            )}
          </div>
          <div style={{ maxHeight: '260px', overflowY: 'auto', overflowX: 'hidden' }}>
            {rows.length === 0 ? (
              <div style={{ padding: '12px 8px', textAlign: 'center', fontSize: '12px', color: 'var(--text-faint)' }}>
                {showArchived ? uiText('暂无已归档会话') : uiText('发送消息后将自动创建项目会话')}
              </div>
            ) : rows.map((entry) => {
              const isCurrent = entry.id === studioSessionId
              const isEditing = renaming?.sessionId === entry.id
              return (
                <div
                  key={entry.id}
                  data-project-session-id={entry.id}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    setRowMenu({ sessionId: entry.id, x: event.clientX, y: event.clientY })
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                    width: '100%',
                    minHeight: '28px',
                    padding: '0 4px 0 8px',
                    borderRadius: '6px',
                    background: isCurrent ? 'var(--selected)' : 'transparent',
                  }}
                >
                  {isEditing ? (
                    <input
                      autoFocus
                      value={renaming.value}
                      aria-label={uiText('重命名会话')}
                      onChange={(event) => setRenaming({ sessionId: entry.id, value: event.currentTarget.value })}
                      onBlur={() => { void commitInlineRename(entry.id) }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          void commitInlineRename(entry.id)
                        } else if (event.key === 'Escape') {
                          event.preventDefault()
                          setRenaming(null)
                        }
                      }}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        height: '24px',
                        padding: '0 6px',
                        borderRadius: '5px',
                        border: '1px solid var(--focus-border, var(--accent))',
                        background: 'var(--surface-1)',
                        color: 'var(--text-primary)',
                        fontSize: '12px',
                        outline: 'none',
                      }}
                    />
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          if (isSessionArchived(entry)) return
                          selectStudioProjectSession(project.id, entry.id)
                          closePicker()
                        }}
                        className="hbs-sessionpicker-2"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          height: '28px',
                          padding: 0,
                          background: 'transparent',
                          border: 'none',
                          cursor: isSessionArchived(entry) ? 'default' : 'pointer',
                          fontSize: '12px',
                          fontWeight: isCurrent ? 500 : 400,
                          color: 'var(--text-primary)',
                          textAlign: 'left',
                        }}
                      >
                        {entry.pinned && <Pin size={11} style={{ color: 'var(--accent)', flex: 'none' }} />}
                        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {entry.title}
                        </span>
                        {isCurrent && <Check size={12} style={{ color: 'var(--accent)', flex: 'none' }} />}
                      </button>
                      <button
                        type="button"
                        aria-label={`${entry.title} ${uiText('管理会话')}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          const rect = event.currentTarget.getBoundingClientRect()
                          setRowMenu((prev) => prev?.sessionId === entry.id ? null : { sessionId: entry.id, x: rect.right, y: rect.bottom + 4 })
                        }}
                        style={{
                          width: '22px',
                          height: '22px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          border: 'none',
                          borderRadius: '5px',
                          background: 'transparent',
                          color: 'var(--text-tertiary)',
                          cursor: 'pointer',
                          flex: 'none',
                        }}
                      >
                        <MoreHorizontal size={13} />
                      </button>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        </div>
        {rowMenu && menuSession && (
          <div data-screen-label="项目会话操作">
            <SidebarItemMenu
              items={menuItems}
              x={rowMenu.x}
              y={rowMenu.y}
              label={uiText('项目会话操作')}
              onClose={() => setRowMenu(null)}
              onRootClose={() => setRowMenu(null)}
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      ref={dockElRef}
      className="hbs-studio-dock-shell"
      data-screen-label="项目协作侧栏"
      data-studio-project-dock="1"
      data-maximized={dockMaximized ? '1' : undefined}
      style={{ '--hbs-studio-dock-width': `${dockWidth}px` } as CSSProperties}
    >
      <div
        ref={parking}
        inert
        aria-hidden="true"
        data-studio-workbench-parking="true"
        style={{ position: 'fixed', width: 0, height: 0, overflow: 'clip', contentVisibility: 'hidden' }}
      />

      <WorkbenchDockTemplate
        values={dockValues}
        slots={{
          ...fileSlots,
          SurfaceContent: <StudioSurfaceMount element={hostFor(shownSurface)} parking={parking} />,
        }}
      />

      {[...visited.current].map((surface) => createPortal(
        <WorkbenchErrorBoundary boundaryName={`studio-surface:${surface}`} resetKeys={[project.id, studioSessionId, selectedRoot?.path]}>
          <Suspense fallback={<PrototypeLoading />}>
            {surface === 'session' && (
              studioComposer ? (
                <SessionSurface
                  visible={shown('session')}
                  sessionId={studioSessionId}
                  composer={studioComposer}
                  onSessionPicker={() => openPicker()}
                  onOpenLedger={(targetSessionId) => {
                    openStudioSurface(project.id, 'ledger', {
                      project,
                      primarySessionId: studioSessionId,
                      ledgerSessionId: targetSessionId && targetSessionId !== studioSessionId ? targetSessionId : null,
                    })
                  }}
                />
              ) : (
                <PrototypeLoading />
              )
            )}
            {surface === 'files' && <StoredDeliverySide visible={shown('files')} project={project.id}>
              {selectedRoot ? (
                <div
                  style={{ display: 'contents' }}
                  onPointerUp={filesVisible ? files.captureSelection : undefined}
                  onKeyUp={filesVisible ? files.captureSelection : undefined}
                >
                  {filesWorksurface.editor ? (
                    <WorkbenchSourceEditor controller={files.controller} mutations={files.mutations} visible={filesVisible} />
                  ) : (
                    <WorkbenchFilesContent values={dockValues} slots={fileSlots} />
                  )}
                </div>
              ) : (
                <div className="hbs-studio-dock-empty-root">
                  <div>{uiText('当前项目尚未绑定本地文件夹。')}</div>
                  {onOpenWorkspaceSettings && (
                    <button
                      type="button"
                      className="hbs-workspaceeditor-btn hbs-workspaceeditor-btn-save"
                      onClick={onOpenWorkspaceSettings}
                    >
                      {uiText('前往工作区设置添加目录')}
                    </button>
                  )}
                </div>
              )}
            </StoredDeliverySide>}
            {surface === 'diff' && (
              <PackagedSurface
                moduleId="diff"
                instanceId={`studio:diff:${project.id}`}
                workspaceId={diff.activeWorkspace?.id ?? selectedRoot?.id ?? null}
                sessionId={studioSessionId}
                visible={shown('diff')}
                layoutKey={layoutKey}
                context={{
                  ...diff.appContext,
                  expanded: dockMaximized,
                  floating: false,
                  transitioning: false,
                  sidebarWidth: 0,
                  sidebarCollapsed: true,
                  sidebarPeek: false,
                }}
              />
            )}
            {surface === 'browser' && (
              <PackagedSurface
                moduleId="browser"
                instanceId={`studio:browser:${project.id}`}
                sessionId={studioSessionId}
                workspaceId={selectedRoot?.id ?? null}
                visible={shown('browser')}
                layoutKey={layoutKey}
              />
            )}
            {isBrowserPageSurface(surface) && (
              <PackagedSurface
                moduleId="browser"
                instanceId={`studio:${surface}:${project.id}`}
                sessionId={browserPages.find((page) => page.surface === surface)?.sessionId ?? studioSessionId}
                workspaceId={browserPages.find((page) => page.surface === surface)?.workspaceId ?? selectedRoot?.id ?? null}
                visible={shown(surface)}
                layoutKey={layoutKey}
                context={{ pageTarget: browserSurfaceTarget(surface) }}
              />
            )}
            {surface === 'terminal' && (
              <PackagedSurface
                moduleId="terminal"
                instanceId={`studio:terminal:${project.id}`}
                workspaceId={selectedRoot?.id ?? null}
                sessionId={studioSessionId}
                visible={shown('terminal')}
                narrow={effectiveWidth < 380}
              />
            )}
            {isTerminalSessionSurface(surface) && (
              <PackagedSurface
                moduleId="terminal"
                instanceId={`studio:${surface}:${project.id}`}
                workspaceId={selectedRoot?.id ?? null}
                sessionId={studioSessionId}
                visible={shown(surface)}
                narrow={effectiveWidth < 380}
                context={{ pinnedSessionId: terminalSurfaceSessionId(surface) }}
              />
            )}
            {isNewTabWorkbenchSurface(surface) && (
              <WorkbenchNewTabSurface
                surface={surface}
                visible={shown(surface)}
                zoomed={dockMaximized}
                workspace={selectedRoot}
                diffCount={diff.diffCount}
                tasks={studioTasks.tasks}
                sessionId={studioSessionId}
                onOpenSurface={openStudioTargetSurface}
                onCreateTerminalTab={createStudioTerminal}
                onOpenExtensionView={openStudioExtension}
              />
            )}
            {surface === 'images' && (
              <ImageCanvasSurface
                visible={shown('images')}
                expanded={dockMaximized}
                sessionId={studioSessionId}
                workspaceRoot={selectedRoot?.path}
                composerOptions={studioComposer ?? composerOptions}
              />
            )}
            {surface === 'tasks' && (
              <TasksSurface
                key={`${studioSessionId ?? ''}:${selectedRoot?.path ?? ''}`}
                visible={shown('tasks')}
                expanded={dockMaximized}
                model={studioTasks}
              />
            )}
            {surface === 'ledger' && (
              <LedgerSurface
                visible={shown('ledger')}
                sessionId={studio.ledgerSessionIdByProject[project.id] ?? studioSessionId}
                primarySessionId={studioSessionId}
                primaryKindLabel={uiText('项目会话')}
                onSelectSessionId={(nextId) => setStudioLedgerSession(project.id, nextId)}
              />
            )}
            {surface === 'help' && <ManualPanel />}
            {isExtensionWorkbenchSurface(surface) && projectExtensionViews[surface] && (
              <ExtensionSurface instance={projectExtensionViews[surface]} />
            )}
          </Suspense>
        </WorkbenchErrorBoundary>,
        hostFor(surface),
        surface,
      ))}

      {sessionPicker}
      {diff.gitPopover}
      <WorkbenchErrorBoundary boundaryName="studio-file-overlays" resetKeys={[files.workspacePath, files.path]}>
        <Suspense>{filesVisible && <WorkbenchFileOverlays model={files} visible />}</Suspense>
      </WorkbenchErrorBoundary>
    </div>
  )
}
