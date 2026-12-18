// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, MoreHorizontal, Search, X } from 'lucide-react'
import type { BrowserHistoryEntry } from '@shared/browser/browserLibrary'
import type { BrowserDevServer } from '@shared/browser/browserUserActions'
import type { ExtensionAppContribution, InstalledExtension } from '@shared/extensions/extensionContracts'
import { isStandaloneExtensionSurfaceApp } from '@shared/extensions/workbenchPackages'
import { projectSourceFavicon } from '@shared/runtime/readback/webSources'
import type { WorkspaceFileNode } from '@shared/workspace/workspaceFiles'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { acceptBrowserPageState, useBrowserPageState } from '@/features/browser/browserPageState'
import { browserPageSurface } from '@/features/browser/browserPageSurface'
import {
  createBrowserWorkbenchTab,
  normalizeBrowserWorkbenchInput,
  openBrowserWorkbench,
  searchBrowserWorkbench,
} from '@/features/browser/browserWorkbenchBridge'
import { useWorkbenchCommands } from '@/features/commands/workbenchCommands'
import { useBuiltinModules } from '@/features/extensions/BuiltinModuleRegistry'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { openExtensionWorkbenchView } from '@/features/extensions/extensionWorkbenchViews'
import { isRuntimeTaskPanelActive } from '@/features/runtime/runtimeTaskCenterPresentation'
import type { RuntimeTaskCenterTask } from '@/features/runtime/runtimeTaskCenterProjection'
import { createWorkbenchTerminalTab } from '@/features/terminal/terminalSessionState'
import { terminalSessionSurface } from '@/features/terminal/terminalSessionSurface'
import {
  MAX_NEW_TAB_SHORTCUTS,
  setNewTabHasInput,
  useNewTabFocusSignal,
  useNewTabShortcutIds,
  type NewTabWorkbenchSurface,
} from '@/features/workbench/newTabSurface'
import { scanQuickOpenFiles } from '@/features/workspace/quickOpenFileSearch'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import type { WorkbenchPanelPlacement, WorkbenchSurface } from '@/app/workbenchStoreTypes'
import { useWorkbenchStore, type Workspace } from '@/store'
import './WorkbenchNewTabSurface.css'

interface ShortcutCandidate {
  id: string
  label: string
  shortcut: string
  p1: string
  p2?: string
  badge?: number
  launch: () => void
}

interface OmniOption {
  id: string
  kind: 'url' | 'search' | 'file' | 'dev-server' | 'history'
  label: string
  meta: string
  faviconUrl?: string
  p1: string
  p2?: string
  run: () => void | Promise<void>
}

const CODE_FILE_EXTENSION_RE = /\.(?:tsx?|jsx?|mjs|cjs|json|md|mdx|css|scss|less|vue|svelte|py|rs|go|java|kt|c|cpp|h|hpp|cs|rb|php|yaml|yml|toml|sql|sh|ps1|bat|xml|svg)$/i
const EXPLICIT_URL_PREFIX_RE = /^(?:https?:\/\/|file:\/\/|www\.|(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d{1,5}|[/?#]|$))/i
const GLOBE_P1 = 'M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20z'
const GLOBE_P2 = 'M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z'
const LOCAL_PREVIEW_P1 = 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'
const LOCAL_PREVIEW_P2 = 'M8 21h8M12 17v4'

function SurfaceGlyph({ p1, p2, size = 15 }: { p1: string; p2?: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={p1} />
      {p2 ? <path d={p2} /> : null}
    </svg>
  )
}

function stripDisplayUrl(rawUrl: string): string {
  const withoutProtocol = rawUrl.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '')
  return withoutProtocol.endsWith('/') && !withoutProtocol.slice(0, -1).includes('/')
    ? withoutProtocol.slice(0, -1)
    : withoutProtocol
}

function normalizeHostKey(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/u, '').replace(/^www\./u, '')
}

function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '')
    return host === 'localhost' || host === '0.0.0.0' || host === '::1' || /^127(?:\.\d{1,3}){3}$/u.test(host)
  } catch {
    return false
  }
}

function scoreWorkspaceFile(file: WorkspaceFileNode, needle: string): number {
  const nameLower = file.name.toLocaleLowerCase()
  const pathLower = file.path.toLocaleLowerCase()
  if (nameLower === needle || pathLower === needle) return 0
  if (nameLower.startsWith(needle)) return 1
  if (nameLower.includes(needle)) return 2
  if (pathLower.includes(needle)) return 3
  return -1
}

export interface WorkbenchNewTabSurfaceProps {
  surface: NewTabWorkbenchSurface
  visible: boolean
  zoomed: boolean
  workspace: Workspace | null
  diffCount: number
  tasks: readonly RuntimeTaskCenterTask[]
  sessionId?: string | null
  onOpenSurface?: (
    target: WorkbenchSurface,
    options?: { replaceSurface?: WorkbenchSurface; placement?: WorkbenchPanelPlacement; path?: string; workspacePath?: string },
  ) => void
  onCreateTerminalTab?: (options?: {
    replaceSurface?: WorkbenchSurface
    placement?: WorkbenchPanelPlacement
    cwd?: string
  }) => Promise<WorkbenchSurface | null>
  onOpenExtensionView?: (
    extension: InstalledExtension,
    app: ExtensionAppContribution,
    workspaceId?: string,
    options?: { replaceSurface?: WorkbenchSurface; placement?: WorkbenchPanelPlacement },
  ) => void
}

export function WorkbenchNewTabSurface({
  surface,
  visible,
  zoomed,
  workspace,
  diffCount,
  tasks,
  sessionId: sessionIdProp,
  onOpenSurface,
  onCreateTerminalTab,
  onOpenExtensionView,
}: WorkbenchNewTabSurfaceProps) {
  const uiText = usePrototypeText()
  const listboxId = useId()
  const { snapshot } = useBuiltinModules()
  const { extensions } = useInstalledExtensions()
  const browserState = useBrowserPageState()
  const commands = useWorkbenchCommands()
  const storeOpenWorkbenchSurface = useWorkbenchStore((state) => state.openWorkbenchSurface)
  const openWorkbenchSurface = onOpenSurface ?? storeOpenWorkbenchSurface

  const [query, setQuery] = useState('')
  const [focused, setFocused] = useState(false)
  const [dropdownActivated, setDropdownActivated] = useState(false)
  const [omniClosed, setOmniClosed] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [omniError, setOmniError] = useState<string | null>(null)
  const [files, setFiles] = useState<WorkspaceFileNode[]>([])
  const [scanRequested, setScanRequested] = useState(false)
  const [devServers, setDevServers] = useState<BrowserDevServer[]>([])
  const [historyEntries, setHistoryEntries] = useState<BrowserHistoryEntry[]>([])
  const [brokenFavicons, setBrokenFavicons] = useState<ReadonlySet<string>>(() => new Set())

  const [moreOpen, setMoreOpen] = useState(false)
  const [customizing, setCustomizing] = useState(false)
  const [shortcutIds, setShortcutIds, resetShortcutIds] = useNewTabShortcutIds()

  const inputRef = useRef<HTMLInputElement>(null)
  const omniShellRef = useRef<HTMLDivElement>(null)
  const focusSignal = useNewTabFocusSignal(surface)

  const browserEnabled = snapshot.modules.browser
  const placementOption = zoomed ? ({ placement: 'expanded' as const }) : {}

  useEffect(() => {
    setNewTabHasInput(surface, query.trim().length > 0)
  }, [query, surface])

  useEffect(() => () => {
    setNewTabHasInput(surface, false)
  }, [surface])

  useEffect(() => {
    if (!visible) return
    inputRef.current?.focus()
  }, [focusSignal, visible])

  useEffect(() => {
    setFiles([])
    setScanRequested(false)
  }, [workspace?.path])

  useEffect(() => {
    const workspacePath = workspace?.path
    if (!scanRequested || !workspacePath || typeof window.workbench?.listWorkspaceDirectoryPage !== 'function') return
    const controller = new AbortController()
    const context = buildWorkspaceFileOperationContext({
      workspace,
      workspaceRoot: workspacePath,
      source: 'files-view',
      bindSession: false,
    }) ?? undefined
    const accumulated: WorkspaceFileNode[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    const flushAccumulated = () => {
      flushTimer = null
      if (!controller.signal.aborted) setFiles(accumulated.slice())
    }
    void scanQuickOpenFiles({
      signal: controller.signal,
      closePage: window.workbench.closeWorkspaceDirectoryPage,
      readPage: (relativePath, cursor) => window.workbench.listWorkspaceDirectoryPage(workspacePath, relativePath, cursor, context),
      onFiles: (batch) => {
        if (!batch.length) return
        const wasEmpty = accumulated.length === 0
        for (const item of batch) accumulated.push(item)
        if (wasEmpty) {
          flushAccumulated()
        } else if (flushTimer === null) {
          flushTimer = setTimeout(flushAccumulated, 120)
        }
      },
    }).then(() => {
      if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null }
      if (!controller.signal.aborted) setFiles(accumulated)
    }).catch(() => {
      if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null }
      if (!controller.signal.aborted && accumulated.length > 0) setFiles(accumulated)
      // Directory scan errors stay isolated to file suggestions.
    })
    return () => {
      if (flushTimer !== null) clearTimeout(flushTimer)
      controller.abort()
    }
  }, [scanRequested, workspace])

  useEffect(() => {
    const workspacePath = workspace?.path
    if (!visible || !browserEnabled || !workspacePath || typeof window.workbench?.browserWorkbenchListDevServers !== 'function') {
      setDevServers([])
      return
    }
    let cancelled = false
    void window.workbench.browserWorkbenchListDevServers({ workspacePath })
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setDevServers(list)
      })
      .catch(() => {
        if (!cancelled) setDevServers([])
      })
    return () => { cancelled = true }
  }, [browserEnabled, visible, workspace?.path])

  useEffect(() => {
    if (!visible || !browserEnabled || typeof window.workbench?.browserWorkbenchLibraryRequest !== 'function') {
      setHistoryEntries([])
      return
    }
    let cancelled = false
    const loadHistory = () => {
      void window.workbench.browserWorkbenchLibraryRequest({ action: 'list' })
        .then((library) => {
          if (!cancelled && Array.isArray(library?.history)) {
            setHistoryEntries(library.history)
          }
        })
        .catch(() => {
          if (!cancelled) setHistoryEntries([])
        })
    }
    loadHistory()
    const unsubscribe = typeof window.workbench?.onBrowserWorkbenchLibraryChanged === 'function'
      ? window.workbench.onBrowserWorkbenchLibraryChanged(loadHistory)
      : undefined
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [browserEnabled, visible])

  useEffect(() => {
    if (!focused && !dropdownActivated) return
    const handlePointerDown = (event: MouseEvent) => {
      if (event.target instanceof Node && !omniShellRef.current?.contains(event.target)) {
        setOmniClosed(true)
        setDropdownActivated(false)
        setFocused(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [dropdownActivated, focused])

  const faviconLookup = useMemo(() => {
    const byUrl = new Map<string, string>()
    const byOrigin = new Map<string, string>()
    const byHost = new Map<string, string>()
    const indexIcon = (rawUrl: string | null | undefined, rawIcon: string | undefined) => {
      const safe = projectSourceFavicon(rawIcon)
      if (!rawUrl || !safe) return
      if (!byUrl.has(rawUrl)) byUrl.set(rawUrl, safe)
      try {
        const parsed = new URL(rawUrl)
        if (!byOrigin.has(parsed.origin)) byOrigin.set(parsed.origin, safe)
        const hostKey = normalizeHostKey(parsed.hostname)
        if (hostKey && !byHost.has(hostKey)) byHost.set(hostKey, safe)
      } catch {
        // Ignore non-URL strings
      }
    }
    for (const tab of browserState?.tabs ?? []) {
      indexIcon(tab.url, tab.faviconUrl)
    }
    for (const entry of historyEntries) {
      indexIcon(entry.url, entry.faviconUrl)
    }
    return (rawUrl: string | null | undefined, directIcon?: string): string | undefined => {
      const directSafe = projectSourceFavicon(directIcon)
      if (directSafe) return directSafe
      if (!rawUrl) return undefined
      const exact = byUrl.get(rawUrl)
      if (exact) return exact
      try {
        const parsed = new URL(rawUrl)
        return byOrigin.get(parsed.origin) ?? byHost.get(normalizeHostKey(parsed.hostname))
      } catch {
        return undefined
      }
    }
  }, [browserState?.tabs, historyEntries])

  const deduplicatedHistory = useMemo(() => {
    const sorted = [...historyEntries].sort((left, right) => right.visitedAt - left.visitedAt)
    const seen = new Set<string>()
    const result: BrowserHistoryEntry[] = []
    for (const item of sorted) {
      const key = item.url.trim()
      if (!key || key === 'about:blank' || seen.has(key)) continue
      seen.add(key)
      result.push(item)
    }
    return result
  }, [historyEntries])

  const openBrowserTarget = async (input: { url: string } | { searchQuery: string }) => {
    const storeState = useWorkbenchStore.getState()
    const context = {
      sessionId: sessionIdProp !== undefined ? sessionIdProp : storeState.currentSessionId,
      workspaceId: workspace?.id ?? null,
    }
    const canCreateTab = typeof window.workbench?.browserWorkbenchCreateTab === 'function'
    const replaceLauncher = (tabId?: string) => openWorkbenchSurface(
      tabId ? browserPageSurface({ engine: 'embedded', tabId }) : 'browser',
      { replaceSurface: surface, ...placementOption },
    )
    let createdTabId: string | undefined
    setOmniError(null)
    try {
      if (canCreateTab) {
        const openOnCreate = 'url' in input && typeof window.workbench?.browserWorkbenchOpen !== 'function'
        const created = await createBrowserWorkbenchTab(openOnCreate ? { ...context, url: input.url } : context)
        createdTabId = created.activeTabId ?? created.tabs.at(-1)?.id
        acceptBrowserPageState(created)
        if (createdTabId) replaceLauncher(createdTabId)
        if (openOnCreate) return
      }

      const target = createdTabId ? { ...context, tabId: createdTabId } : context
      const loaded = 'url' in input
        ? await openBrowserWorkbench({ ...target, url: input.url })
        : await searchBrowserWorkbench({ ...target, query: input.searchQuery })
      acceptBrowserPageState(loaded)
      // A late load updates the page even if the user has already selected another tab.
      if (!createdTabId) replaceLauncher(canCreateTab ? loaded.activeTabId ?? loaded.tabs.at(-1)?.id : undefined)
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure)
      if (createdTabId) storeState.addToast({ type: 'error', message })
      else setOmniError(message)
    }
  }

  const toHistoryOption = (entry: BrowserHistoryEntry): OmniOption => {
    const displayUrl = stripDisplayUrl(entry.url)
    const cleanTitle = entry.title.trim()
    const hasDistinctTitle = Boolean(cleanTitle && cleanTitle !== entry.url && cleanTitle !== displayUrl)
    const faviconUrl = faviconLookup(entry.url, entry.faviconUrl)
    const local = isLocalhostUrl(entry.url)
    return {
      id: `history:${entry.id}`,
      kind: 'history',
      label: hasDistinctTitle ? cleanTitle : displayUrl,
      meta: hasDistinctTitle ? displayUrl : '',
      faviconUrl,
      p1: local ? LOCAL_PREVIEW_P1 : GLOBE_P1,
      p2: local ? LOCAL_PREVIEW_P2 : GLOBE_P2,
      run: () => openBrowserTarget({ url: entry.url }),
    }
  }

  const omniOptions = useMemo<OmniOption[]>(() => {
    const trimmed = query.trim()
    const needle = trimmed.toLocaleLowerCase()
    const options: OmniOption[] = []

    if (!trimmed) {
      for (const entry of deduplicatedHistory.slice(0, 6)) {
        options.push(toHistoryOption(entry))
      }
      for (const server of devServers) {
        options.push({
          id: `dev:${server.id}`,
          kind: 'dev-server',
          label: server.status === 'running' ? uiText('{{name}} · 运行中', { name: server.name }) : server.name,
          meta: server.port ? `127.0.0.1:${server.port}` : uiText('启动开发预览'),
          p1: LOCAL_PREVIEW_P1,
          p2: LOCAL_PREVIEW_P2,
          run: async () => {
            if (server.status === 'running' && server.port) {
              await openBrowserTarget({ url: `http://127.0.0.1:${server.port}/` })
              return
            }
            if (workspace?.path && typeof window.workbench?.browserWorkbenchStartDevServer === 'function') {
              const started = await window.workbench.browserWorkbenchStartDevServer({ workspacePath: workspace.path, id: server.id })
              openWorkbenchSurface(terminalSessionSurface(started.terminalId), { replaceSurface: surface, ...placementOption })
            }
          },
        })
      }
      return options
    }

    const matchedFiles = files
      .map((file) => ({ file, score: scoreWorkspaceFile(file, needle) }))
      .filter((item) => item.score >= 0)
      .sort((left, right) => left.score - right.score || left.file.path.length - right.file.path.length)
      .slice(0, 6)
      .map<OmniOption>(({ file }) => ({
        id: `file:${file.path}`,
        kind: 'file',
        label: file.name,
        meta: file.path === file.name ? '' : file.path,
        p1: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z',
        p2: 'M14 2v4a2 2 0 0 0 2 2h4',
        run: () => {
          openWorkbenchSurface('files', {
            path: file.path,
            workspacePath: workspace?.path,
            replaceSurface: surface,
            ...placementOption,
          })
        },
      }))

    const normalizedUrl = browserEnabled ? normalizeBrowserWorkbenchInput(trimmed) : null
    const localUrl = normalizedUrl ? isLocalhostUrl(normalizedUrl) : false
    const urlOption: OmniOption | null = normalizedUrl
      ? {
          id: `url:${normalizedUrl}`,
          kind: 'url',
          label: stripDisplayUrl(normalizedUrl),
          meta: uiText('打开网址'),
          faviconUrl: faviconLookup(normalizedUrl),
          p1: localUrl ? LOCAL_PREVIEW_P1 : GLOBE_P1,
          p2: localUrl ? LOCAL_PREVIEW_P2 : GLOBE_P2,
          run: () => openBrowserTarget({ url: normalizedUrl }),
        }
      : null

    const matchedHistory = browserEnabled
      ? deduplicatedHistory
          .filter((entry) => entry.url !== normalizedUrl && `${entry.title} ${entry.url}`.toLocaleLowerCase().includes(needle))
          .slice(0, 3)
          .map(toHistoryOption)
      : []

    const searchOption: OmniOption | null = browserEnabled
      ? {
          id: `search:${trimmed}`,
          kind: 'search',
          label: trimmed,
          meta: uiText('搜索网页'),
          p1: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z',
          p2: 'm21 21-4.3-4.3',
          run: () => openBrowserTarget({ searchQuery: trimmed }),
        }
      : null

    const explicitUrl = EXPLICIT_URL_PREFIX_RE.test(trimmed)
    const prefersFileFirst = !explicitUrl && matchedFiles.length > 0 && (
      CODE_FILE_EXTENSION_RE.test(trimmed)
      || matchedFiles[0]?.label.toLocaleLowerCase() === needle
      || matchedFiles[0]?.meta.toLocaleLowerCase() === needle
    )

    if (urlOption && !prefersFileFirst) {
      options.push(urlOption, ...matchedHistory, ...matchedFiles)
    } else {
      options.push(...matchedFiles)
      if (urlOption) options.push(urlOption)
      options.push(...matchedHistory)
    }

    for (const server of devServers) {
      if (server.name.toLocaleLowerCase().includes(needle) || (server.port && String(server.port).includes(needle))) {
        options.push({
          id: `dev:${server.id}`,
          kind: 'dev-server',
          label: server.status === 'running' ? uiText('{{name}} · 运行中', { name: server.name }) : server.name,
          meta: server.port ? `127.0.0.1:${server.port}` : uiText('启动开发预览'),
          p1: LOCAL_PREVIEW_P1,
          p2: LOCAL_PREVIEW_P2,
          run: async () => {
            if (server.status === 'running' && server.port) {
              await openBrowserTarget({ url: `http://127.0.0.1:${server.port}/` })
              return
            }
            if (workspace?.path && typeof window.workbench?.browserWorkbenchStartDevServer === 'function') {
              const started = await window.workbench.browserWorkbenchStartDevServer({ workspacePath: workspace.path, id: server.id })
              openWorkbenchSurface(terminalSessionSurface(started.terminalId), { replaceSurface: surface, ...placementOption })
            }
          },
        })
      }
    }

    if (searchOption) options.push(searchOption)
    return options
  }, [browserEnabled, deduplicatedHistory, devServers, faviconLookup, files, openWorkbenchSurface, placementOption, query, surface, uiText, workspace?.id, workspace?.path])

  const hasQuery = query.trim().length > 0
  const showOmniDropdown = focused && (dropdownActivated || hasQuery) && !omniClosed && omniOptions.length > 0
  const resolvedIndex = activeIndex >= 0 && activeIndex < omniOptions.length
    ? activeIndex
    : hasQuery && omniOptions.length > 0
      ? 0
      : -1

  const candidates = useMemo<ShortcutCandidate[]>(() => {
    const list: ShortcutCandidate[] = []
    if (snapshot.modules.terminal) {
      list.push({
        id: 'terminal',
        label: uiText('终端'),
        shortcut: commands.binding('surface.terminal'),
        p1: 'm4 17 6-6-6-6',
        p2: 'M12 19h8',
        launch: () => {
          const createTerm = onCreateTerminalTab ?? createWorkbenchTerminalTab
          void createTerm({
            replaceSurface: surface,
            ...placementOption,
            ...(workspace?.path ? { cwd: workspace.path } : {}),
          }).catch((failure) => {
            useWorkbenchStore.getState().addToast({ type: 'error', message: String(failure) })
          })
        },
      })
    }
    if (snapshot.modules.diff) {
      list.push({
        id: 'diff',
        label: uiText('审阅变更'),
        shortcut: commands.binding('surface.diff'),
        p1: 'M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
        p2: 'M13 6h3a2 2 0 0 1 2 2v7M11 18H8a2 2 0 0 1-2-2V9',
        badge: diffCount > 0 ? diffCount : undefined,
        launch: () => openWorkbenchSurface('diff', { replaceSurface: surface, ...placementOption }),
      })
    }
    list.push({
      id: 'files',
      label: uiText('文件'),
      shortcut: '',
      p1: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z',
      p2: 'M14 2v4a2 2 0 0 0 2 2h4',
      launch: () => openWorkbenchSurface('files', { replaceSurface: surface, ...placementOption }),
    })
    list.push({
      id: 'session',
      label: uiText('侧边会话'),
      shortcut: commands.binding('surface.session'),
      p1: 'M6 3v10a3 3 0 0 0 3 3h9',
      p2: 'M15 13l3 3-3 3',
      launch: () => openWorkbenchSurface('session', { replaceSurface: surface, ...placementOption }),
    })
    list.push({
      id: 'ledger',
      label: uiText('上下文账本'),
      shortcut: commands.binding('surface.ledger'),
      p1: 'M22 12h-4l-3 9L9 3l-3 9H2',
      launch: () => openWorkbenchSurface('ledger', { replaceSurface: surface, ...placementOption }),
    })
    list.push({
      id: 'images',
      label: uiText('图像画布'),
      shortcut: commands.binding('surface.images'),
      p1: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z',
      p2: 'm21 15-5-5L5 21M9 9h.01',
      launch: () => openWorkbenchSurface('images', { replaceSurface: surface, ...placementOption }),
    })
    list.push({
      id: 'tasks',
      label: uiText('任务'),
      shortcut: commands.binding('surface.tasks'),
      p1: 'M13 6h8M13 12h8M13 18h8',
      p2: 'm3 7 2 2 4-4m-6 8 2 2 4-4',
      launch: () => openWorkbenchSurface('tasks', { replaceSurface: surface, ...placementOption }),
    })

    const launchExtension = (extension: InstalledExtension, app: ExtensionAppContribution) => {
      const openExt = onOpenExtensionView ?? openExtensionWorkbenchView
      openExt(extension, app, workspace?.id, {
        replaceSurface: surface,
        ...placementOption,
      })
    }
    for (const extension of extensions) {
      if (!extension.enabled) continue
      for (const app of extension.contributes.apps) {
        if (!isStandaloneExtensionSurfaceApp(extension, app)) continue
        list.push({
          id: `ext:${extension.id}:${app.id}`,
          label: app.title,
          shortcut: '',
          p1: 'M3 3h18v18H3z',
          p2: 'M3 9h18M9 9v12',
          launch: () => launchExtension(extension, app),
        })
      }
    }
    return list
  }, [commands, diffCount, extensions, onCreateTerminalTab, onOpenExtensionView, openWorkbenchSurface, placementOption, snapshot.modules.diff, snapshot.modules.terminal, surface, uiText, workspace?.id, workspace?.path])

  const pinnedCandidates = useMemo(() => {
    const map = new Map(candidates.map((item) => [item.id, item]))
    const picked = shortcutIds
      .map((id) => map.get(id))
      .filter((item): item is ShortcutCandidate => Boolean(item))
    return picked.length > 0 ? picked.slice(0, MAX_NEW_TAB_SHORTCUTS) : candidates.slice(0, MAX_NEW_TAB_SHORTCUTS)
  }, [candidates, shortcutIds])

  const pinnedIdSet = useMemo(() => new Set(pinnedCandidates.map((item) => item.id)), [pinnedCandidates])
  const overflowCandidates = useMemo(
    () => candidates.filter((item) => !pinnedIdSet.has(item.id)),
    [candidates, pinnedIdSet],
  )

  const toggleShortcut = (id: string) => {
    const current = pinnedCandidates.map((item) => item.id)
    if (current.includes(id)) {
      if (current.length <= 1) return
      setShortcutIds(current.filter((item) => item !== id))
    } else {
      if (current.length >= MAX_NEW_TAB_SHORTCUTS) return
      setShortcutIds([...current, id])
    }
  }

  const activeTasks = useMemo(
    () => tasks.filter(isRuntimeTaskPanelActive),
    [tasks],
  )

  const omniPlaceholder = browserEnabled
    ? uiText('搜索文件或输入网址…')
    : uiText('搜索工作区文件…')

  return (
    <div
      className="hbs-new-tab-surface"
      data-screen-label="面板空态 工作面启动器"
      data-workbench-new-tab={surface}
    >
      <div className="hbs-new-tab-inner">
        <div className="hbs-new-tab-omni-anchor">
          <div
            ref={omniShellRef}
            className="hbs-new-tab-omni-shell"
            data-expanded={showOmniDropdown ? 'true' : undefined}
          >
            <div
              className="hbs-new-tab-omni-box"
              onMouseDown={(event) => {
                setFocused(true)
                setDropdownActivated(true)
                setOmniClosed(false)
                setScanRequested(true)
                if (event.target !== inputRef.current && !(event.target instanceof Element && event.target.closest('button'))) {
                  event.preventDefault()
                  inputRef.current?.focus()
                }
              }}
            >
              <span className="hbs-new-tab-omni-icon">
                <Search size={14} strokeWidth={1.75} aria-hidden="true" />
              </span>
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-label={omniPlaceholder}
                aria-expanded={showOmniDropdown}
                aria-controls={showOmniDropdown ? listboxId : undefined}
                aria-activedescendant={showOmniDropdown && resolvedIndex >= 0 && omniOptions[resolvedIndex] ? `${listboxId}-${resolvedIndex}` : undefined}
                autoComplete="off"
                spellCheck={false}
                className="hbs-new-tab-omni-input"
                placeholder={omniPlaceholder}
                value={query}
                onFocus={() => {
                  setFocused(true)
                  setScanRequested(true)
                }}
                onChange={(event) => {
                  const nextValue = event.currentTarget.value
                  setQuery(nextValue)
                  setFocused(true)
                  setDropdownActivated(true)
                  setOmniClosed(false)
                  setActiveIndex(nextValue.trim() ? 0 : -1)
                  setOmniError(null)
                  setScanRequested(true)
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Escape') {
                    if (showOmniDropdown) {
                      event.preventDefault()
                      event.stopPropagation()
                      setOmniClosed(true)
                      setDropdownActivated(false)
                      setActiveIndex(-1)
                    } else if (query) {
                      event.preventDefault()
                      event.stopPropagation()
                      setQuery('')
                      setOmniError(null)
                      setActiveIndex(-1)
                    }
                    return
                  }
                  if (event.key === 'ArrowDown' && omniOptions.length > 0) {
                    event.preventDefault()
                    if (!showOmniDropdown) {
                      setDropdownActivated(true)
                      setOmniClosed(false)
                      setActiveIndex(0)
                    } else {
                      setActiveIndex((resolvedIndex + 1) % omniOptions.length)
                    }
                    return
                  }
                  if (event.key === 'ArrowUp' && showOmniDropdown && omniOptions.length > 0) {
                    event.preventDefault()
                    setActiveIndex(resolvedIndex <= 0 ? omniOptions.length - 1 : resolvedIndex - 1)
                    return
                  }
                  if (event.key === 'Enter') {
                    const trimmed = query.trim()
                    if (showOmniDropdown && resolvedIndex >= 0 && omniOptions[resolvedIndex]) {
                      event.preventDefault()
                      void Promise.resolve(omniOptions[resolvedIndex]!.run()).catch((failure) => {
                        setOmniError(failure instanceof Error ? failure.message : String(failure))
                      })
                      return
                    }
                    if (!trimmed) return
                    event.preventDefault()
                    if (omniOptions[0]) {
                      void Promise.resolve(omniOptions[0].run()).catch((failure) => {
                        setOmniError(failure instanceof Error ? failure.message : String(failure))
                      })
                      return
                    }
                    if (!browserEnabled) {
                      setOmniError(uiText('没有匹配的工作区文件'))
                      return
                    }
                    if (/^[a-z][a-z\d+.-]*:/iu.test(trimmed)) {
                      setOmniError(uiText('请输入有效网址'))
                    }
                  }
                }}
              />
              {query ? (
                <button
                  type="button"
                  className="hbs-new-tab-omni-clear"
                  aria-label={uiText('清空输入')}
                  onClick={() => {
                    setQuery('')
                    setOmniError(null)
                    setActiveIndex(-1)
                    inputRef.current?.focus()
                  }}
                >
                  <X size={13} strokeWidth={1.75} aria-hidden="true" />
                </button>
              ) : null}
            </div>

            {omniError ? (
              <div role="alert" className="hbs-new-tab-omni-error">
                {omniError}
              </div>
            ) : null}

            {showOmniDropdown ? (
              <div id={listboxId} role="listbox" aria-label={uiText('快速打开建议')} className="hbs-new-tab-omni-results">
                {omniOptions.map((option, index) => {
                  const showFavicon = Boolean(option.faviconUrl && !brokenFavicons.has(option.faviconUrl))
                  return (
                    <button
                      key={option.id}
                      id={`${listboxId}-${index}`}
                      type="button"
                      role="option"
                      aria-selected={index === resolvedIndex}
                      data-active={index === resolvedIndex ? 'true' : undefined}
                      className="hbs-new-tab-omni-option"
                      onMouseEnter={() => setActiveIndex(index)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        void Promise.resolve(option.run()).catch((failure) => {
                          setOmniError(failure instanceof Error ? failure.message : String(failure))
                        })
                      }}
                    >
                      <span className="hbs-new-tab-omni-option-icon">
                        {showFavicon ? (
                          <img
                            src={option.faviconUrl}
                            alt=""
                            aria-hidden="true"
                            className="hbs-new-tab-omni-favicon"
                            onError={() => {
                              if (option.faviconUrl) {
                                setBrokenFavicons((prev) => new Set(prev).add(option.faviconUrl!))
                              }
                            }}
                          />
                        ) : (
                          <SurfaceGlyph p1={option.p1} p2={option.p2} size={14} />
                        )}
                      </span>
                      <span className="hbs-new-tab-omni-option-body">
                        <span
                          className="hbs-new-tab-omni-option-label"
                          data-solo={option.meta ? undefined : 'true'}
                        >
                          {option.label}
                        </span>
                        {option.meta ? <span className="hbs-new-tab-omni-option-meta">{option.meta}</span> : null}
                      </span>
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        </div>

        <section className="hbs-new-tab-section" aria-label={uiText('新建')}>
          <div className="hbs-new-tab-section-header">
            <span className="hbs-new-tab-section-title">{uiText('新建')}</span>
            <div className="hbs-new-tab-more-anchor">
              <button
                type="button"
                className="hbs-new-tab-more-btn"
                aria-label={uiText('更多工作面与快捷设置')}
                data-hbs-tooltip={moreOpen ? undefined : uiText('更多工作面与快捷设置')}
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onClick={() => {
                  setMoreOpen((prev) => {
                    if (prev) setCustomizing(false)
                    return !prev
                  })
                }}
              >
                <MoreHorizontal size={15} strokeWidth={1.75} aria-hidden="true" />
              </button>
              {moreOpen ? (
                <AnchoredPopup
                  role="menu"
                  align="end"
                  aria-label={uiText('更多工作面与快捷设置')}
                  className="hbs-new-tab-menu"
                  onDismiss={() => {
                    setMoreOpen(false)
                    setCustomizing(false)
                  }}
                >
                  {overflowCandidates.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitem"
                      className="hbs-new-tab-menu-item"
                      onClick={() => {
                        setMoreOpen(false)
                        setCustomizing(false)
                        item.launch()
                      }}
                    >
                      <SurfaceGlyph p1={item.p1} p2={item.p2} size={14} />
                      <span className="hbs-new-tab-menu-item-label">{item.label}</span>
                      {item.shortcut ? <span className="hbs-new-tab-menu-item-shortcut">{item.shortcut}</span> : null}
                    </button>
                  ))}
                  {overflowCandidates.length > 0 ? <div role="separator" className="hbs-new-tab-menu-sep" /> : null}
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={customizing}
                    className="hbs-new-tab-menu-item"
                    onClick={() => setCustomizing((prev) => !prev)}
                  >
                    <span className="hbs-new-tab-menu-item-label">{uiText('自定义快捷项')}</span>
                    {customizing
                      ? <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
                      : <ChevronRight size={13} strokeWidth={1.75} aria-hidden="true" />}
                  </button>
                  {customizing ? (
                    <>
                      <div className="hbs-new-tab-menu-hint">
                        <span>{uiText('最多选择 4 项')}</span>
                        <span>{`${pinnedCandidates.length}/${MAX_NEW_TAB_SHORTCUTS}`}</span>
                      </div>
                      {candidates.map((item) => {
                        const checked = pinnedIdSet.has(item.id)
                        const disabled = (!checked && pinnedCandidates.length >= MAX_NEW_TAB_SHORTCUTS)
                          || (checked && pinnedCandidates.length <= 1)
                        return (
                          <button
                            key={`pin:${item.id}`}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={checked}
                            disabled={disabled}
                            className="hbs-new-tab-menu-item"
                            onClick={() => toggleShortcut(item.id)}
                          >
                            <span className="hbs-new-tab-menu-item-label">{item.label}</span>
                            {checked ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : null}
                          </button>
                        )
                      })}
                      <div role="separator" className="hbs-new-tab-menu-sep" />
                      <button
                        type="button"
                        role="menuitem"
                        className="hbs-new-tab-menu-item"
                        onClick={() => resetShortcutIds()}
                      >
                        <span className="hbs-new-tab-menu-item-label">{uiText('恢复默认')}</span>
                      </button>
                    </>
                  ) : null}
                </AnchoredPopup>
              ) : null}
            </div>
          </div>

          <div className="hbs-new-tab-cards">
            {pinnedCandidates.map((item) => (
              <button
                key={item.id}
                type="button"
                className="hbs-new-tab-card"
                data-hbs-tooltip={item.label} data-hbs-tooltip-shortcut={item.shortcut}
                onClick={item.launch}
              >
                <span className="hbs-new-tab-card-top">
                  <span className="hbs-new-tab-card-icon">
                    <SurfaceGlyph p1={item.p1} p2={item.p2} size={16} />
                  </span>
                  {item.badge ? <span className="hbs-new-tab-card-badge">{item.badge}</span> : null}
                </span>
                <span className="hbs-new-tab-card-label">{item.label}</span>
              </button>
            ))}
          </div>
        </section>

        {activeTasks.length > 0 ? (
          <section className="hbs-new-tab-section" aria-label={uiText('运行中的任务')}>
            <div className="hbs-new-tab-section-header">
              <span className="hbs-new-tab-section-title">
                <span>{uiText('运行中的任务')}</span>
                <span className="hbs-new-tab-count-pill">{activeTasks.length}</span>
              </span>
            </div>
            <div className="hbs-new-tab-tasks">
              {activeTasks.slice(0, 4).map((task) => {
                const taskLabel = task.displayLabel === 'Command' ? uiText('命令任务') : task.displayLabel
                return (
                  <button
                    key={task.key}
                    type="button"
                    className="hbs-new-tab-task-row"
                    onClick={() => openWorkbenchSurface('tasks', { replaceSurface: surface, ...placementOption })}
                  >
                    <span
                      className="hbs-new-tab-task-dot"
                      data-attention={task.section === 'attention' ? 'true' : undefined}
                      aria-hidden="true"
                    />
                    <span className="hbs-new-tab-task-label">{taskLabel}</span>
                    <span className="hbs-new-tab-task-status">
                      {uiText(task.section === 'attention' ? '需要处理' : task.status === 'backgrounded' ? '后台运行' : '运行中')}
                    </span>
                  </button>
                )
              })}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  )
}
