// SPDX-License-Identifier: MPL-2.0
import { dockManual, manualRoute, useManualCatalog } from '../content/manualNavigation'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import { useWorkbenchStore, type Workspace } from '@/store'
import { isWorkbenchCommandAvailable, KEY_DEFAULTS, useWorkbenchCommands, type WorkbenchCommandId } from '@/features/commands/workbenchCommands'
import { QuickOpenFileIndex, scanQuickOpenFiles } from '@/features/workspace/quickOpenFileSearch'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { isUserFacingSession } from '@/features/sessions/sessionVisibility'
import { useSessionTextSearch } from '@/features/sessions/useSessionTextSearch'
import { PROTOTYPE_ICONS, PROTOTYPE_SETTINGS_NAMES } from '../prototypePresentation'
import { PROTOTYPE_AGENT_SECTIONS } from '@/features/agent/prototypeAgentModelNavigation'
import { QuickOpenTemplate } from '../templates/QuickOpenTemplate'
import { PrototypeFileIcon } from '../content/PrototypeFileIcon'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { clampQuickOpenPoint, readQuickOpenPoint, resolveQuickOpenAnchor, writeQuickOpenPoint, type QuickOpenAnchorKind, type QuickOpenPoint } from '@/features/workbench/quickOpenPosition'
import { buildSettingSearchEntries } from '@/features/configuration/settingsSearch'
import { resolveActiveHostChatAssistant, resolveSessionChatRoute } from '@/features/extensions/extensionAssistantChatRoute'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { formatHongbaoshuShellAddress as formatHongbaoshuAddress, parseHongbaoshuShellAddress as parseHongbaoshuAddress } from '@shared/links/codec'

/** 母版给快速打开器的根，也是拖拽的抓取范围：只有落在卡片上的按下才算拖，落在遮罩上仍旧是关闭。 */
const CARD = '[data-screen-label="快速打开器"]'
/** 一张卡两个入口（U4）：Ctrl+K 开搜索模式，有过滤 chip；Ctrl+P 开文件模式，无 chip、无前缀就是文件。 */
const TABS = ['全部', '会话', '文件', '设置', '命令', '帮助'] as const
type Tab = typeof TABS[number]
type Mode = 'all' | 'sessions' | 'files' | 'settings' | 'commands' | 'symbols' | 'help'
const TAB_MODE: Record<Tab, Mode> = { 全部: 'all', 会话: 'sessions', 文件: 'files', 设置: 'settings', 命令: 'commands', 帮助: 'help' }
const MODE_TAB: Partial<Record<Mode, Tab>> = { all: '全部', sessions: '会话', files: '文件', settings: '设置', commands: '命令', help: '帮助' }
const QUICK_OPEN_RENDER_STEP = 200
type Result = { id: string; label: string; meta: string; keywords?: string; group: Tab; file?: string; target?: { hbsSessionId: string; hbsMessageId?: string }; icon: keyof typeof PROTOTYPE_ICONS; run: (expanded: boolean) => void | string | Promise<void | string> }
export function PrototypeQuickOpen({
  mode: initialMode,
  onClose,
  manualReturnTo = '/',
  studioWorkspace,
  onOpenStudioFile,
}: {
  manualReturnTo?: string
  mode: 'search' | 'files' | 'sessions'
  onClose: () => void
  studioWorkspace?: Workspace | null
  onOpenStudioFile?: (relativePath: string, workspacePath: string, expanded: boolean) => void
}) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  useNativeSurfaceOverlay(true)
  const isSearch = initialMode !== 'files'
  const [query, setQuery] = useState(initialMode === 'sessions' ? '# ' : '')
  const [tab, setTab] = useState<Tab>('全部')
  const [selected, setSelected] = useState(0)
  const [renderLimit, setRenderLimit] = useState(QUICK_OPEN_RENDER_STEP)
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState('')
  const [unreadablePaths, setUnreadablePaths] = useState<string[]>([])
  const [error, setError] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const request = useRef(0)
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const actions = useHbsSessionActions()
  const commands = useWorkbenchCommands()
  const { extensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const activeAssistant = resolveActiveHostChatAssistant(pathname, extensions, safeMode)
  const sessions = useWorkbenchStore((state) => state.sessions)
  const storeWorkspace = useWorkbenchStore((state) => state.currentWorkspace)
  const workspace = studioWorkspace !== undefined ? studioWorkspace : storeWorkspace
  const [fileSnapshot, setFileSnapshot] = useState<{ workspace: typeof workspace; index: QuickOpenFileIndex; count: number } | null>(null)
  const builtinModules = useWorkbenchStore((state) => state.builtinModules)
  const prefix = query.trimStart()[0]
  const prefixed = ['>', '#', '@'].includes(prefix)
  // 前缀优先于 chip：打 # 就是会话，删掉前缀回到 chip 选的那一类；文件模式没有 chip，无前缀就是文件。
  const mode: Mode = prefix === '>' ? 'commands' : prefix === '#' ? 'sessions' : prefix === '@' ? 'symbols' : isSearch ? TAB_MODE[tab] : 'files'
  const { catalog: manual, error: manualError } = useManualCatalog(mode === 'help' || mode === 'all')
  const address = parseHongbaoshuAddress(query.trim())
  const needle = (address?.kind === 'settings' ? formatHongbaoshuAddress(address) : (prefixed ? query.trimStart().slice(1) : query).trim()).toLocaleLowerCase()
  const settingEntries = useMemo(() => buildSettingSearchEntries(uiText, extensions), [uiText, extensions])
  const needsFiles = mode === 'files' || mode === 'all' || mode === 'symbols'
  const textSearch = useSessionTextSearch(mode === 'sessions' || mode === 'all' ? needle : '', sessions, mode === 'all' ? 5 : renderLimit)
  const sessionById = useMemo(() => new Map(sessions.filter(isUserFacingSession).map(item => [item.id, item])), [sessions])
  useEffect(() => {
    setFileSnapshot(null)
    setScanError('')
    setUnreadablePaths([])
    setScanning(false)
    if (!needsFiles || !workspace) return
    const controller = new AbortController()
    const context = buildWorkspaceFileOperationContext({ workspace, workspaceRoot: workspace.path, source: 'files-view', bindSession: false }) ?? undefined
    const index = new QuickOpenFileIndex()
    let count = 0
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    const flushAccumulated = () => {
      flushTimer = null
      if (!controller.signal.aborted) {
        setFileSnapshot({ workspace, index, count })
      }
    }
    setScanning(true)
    void scanQuickOpenFiles({
      signal: controller.signal,
      closePage: window.workbench.closeWorkspaceDirectoryPage,
      readPage: (path, cursor) => window.workbench.listWorkspaceDirectoryPage(workspace.path, path, cursor, context),
      onFiles: (items) => {
        if (!items.length) return
        const wasEmpty = count === 0
        count = index.append(items)
        if (wasEmpty) {
          flushAccumulated()
        } else if (flushTimer === null) {
          flushTimer = setTimeout(flushAccumulated, 120)
        }
      },
    })
      .then((paths) => {
        if (flushTimer !== null) {
          clearTimeout(flushTimer)
          flushTimer = null
        }
        if (!controller.signal.aborted) {
          setFileSnapshot({ workspace, index, count })
          setUnreadablePaths(paths)
        }
      })
      .catch((failure) => {
        if (flushTimer !== null) {
          clearTimeout(flushTimer)
          flushTimer = null
        }
        if (!controller.signal.aborted) {
          if (count > 0) setFileSnapshot({ workspace, index, count })
          setScanError(String(failure))
        }
      })
      .finally(() => { if (!controller.signal.aborted) setScanning(false) })
    return () => {
      if (flushTimer !== null) clearTimeout(flushTimer)
      controller.abort()
    }
  }, [needsFiles, workspace])
  useEffect(() => {
    const previous = document.activeElement
    root.current?.querySelector<HTMLInputElement>('input')?.focus()
    return () => { request.current += 1; if (previous instanceof HTMLElement && previous.isConnected) previous.focus() }
  }, [])
  const [point, setPoint] = useState<QuickOpenPoint | null>(null)
  const [dragging, setDragging] = useState(false)
  const anchorKind = useRef<QuickOpenAnchorKind>('window')
  const endDrag = useRef<(() => void) | null>(null)
  // 默认用卡片自身的尺寸居中；只有用户拖动过才使用绝对坐标。
  // 两个搜索入口共用手动位置，恢复发生在绘制之前，避免先居中再跳走。
  useLayoutEffect(() => {
    const anchor = resolveQuickOpenAnchor()
    anchorKind.current = anchor.kind
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    const remembered = readQuickOpenPoint(anchor.kind)
    setPoint(remembered ? clampQuickOpenPoint(remembered, viewport) : null)
  }, [])
  useEffect(() => () => endDrag.current?.(), [])
  const startDrag = (event: ReactMouseEvent<HTMLElement>) => {
    // 只认卡片上的左键按下；输入框要能划词选文字，结果行和按钮要能点，都让开。
    if (event.button !== 0 || !(event.target instanceof Element)) return
    const card = event.target.closest(CARD)
    if (!card || event.target.closest('input, button, a, textarea, select')) return
    const rect = card.getBoundingClientRect()
    const dx = event.clientX - rect.left
    const dy = event.clientY - rect.top
    let latest: QuickOpenPoint | null = null
    event.preventDefault() // 按住拖的时候别把页脚那行提示字选中。
    setDragging(true)
    const move = (moved: PointerEvent) => {
      latest = clampQuickOpenPoint({ x: moved.clientX - dx, y: moved.clientY - dy }, { width: window.innerWidth, height: window.innerHeight })
      setPoint(latest)
    }
    const stop = () => { endDrag.current = null; setDragging(false); document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', stop); document.removeEventListener('pointercancel', stop); if (latest) writeQuickOpenPoint(anchorKind.current, latest) }
    endDrag.current = stop
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', stop); document.addEventListener('pointercancel', stop)
  }
  const fileWindow = useMemo(() => fileSnapshot && fileSnapshot.workspace === workspace && (mode === 'files' || mode === 'all')
    ? fileSnapshot.index.window(needle, fileSnapshot.count, mode === 'all' ? 5 : renderLimit, mode === 'files')
    : undefined, [fileSnapshot, workspace, mode, needle, renderLimit])
  const results = useMemo(() => {
    const entries: Result[] = []
    if (manual && (mode === 'help' || mode === 'all')) {
      const pages: Result[] = []
      for (const article of [manual.home, ...manual.groups.flatMap(group => group.articles)]) {
        const entry = (label: string, heading?: string) => ({
          id: 'help:' + article.path + '#' + (heading ?? ''), label, meta: heading ? article.title : uiText('帮助与说明'), group: '帮助' as const, icon: 'skills' as const,
          run: (dock: boolean) => {
            if (!dock) return manualRoute(article.path, heading)
            dockManual(article.path, heading)
            if (pathname === '/help') return manualReturnTo
          },
        })
        if (needle) for (const heading of article.headings) {
          if (heading.title.toLocaleLowerCase().includes(needle)) pages.push(entry(heading.title, heading.title))
        }
        pages.push({ ...entry(article.title), keywords: article.searchText })
      }
      if (needle) {
        const rank = (row: Result) => row.label.toLocaleLowerCase() === needle ? 0 : row.label.toLocaleLowerCase().includes(needle) ? 1 : 2
        pages.sort((left, right) => rank(left) - rank(right))
      }
      for (const page of pages) entries.push(page)
    }
    if (mode === 'sessions' || mode === 'all') {
      const addSession = (sessionId: string, messageId?: string, excerpt?: string) => {
        const session = sessionById.get(sessionId)
        if (!session) return
        entries.push({
          id: JSON.stringify([sessionId, messageId]), label: excerpt ?? session.title,
          meta: messageId ? session.title : uiText('会话'), group: '会话', icon: 'session',
          target: { hbsSessionId: sessionId, hbsMessageId: messageId },
          run: async () => {
            const targetRoute = resolveSessionChatRoute(session, extensions, safeMode)
            const result = await actions.activate({ sessionId })
            if (!result.ok) { if (result.error.code !== 'cancelled') throw new Error(result.error.message); return }
            return targetRoute
          },
        })
      }
      for (const session of sessionById.values()) {
        if (!needle || session.title.toLocaleLowerCase().includes(needle) || session.id.toLocaleLowerCase() === needle) addSession(session.id)
      }
      for (const hit of textSearch.hits) addSession(hit.sessionId, hit.messageId, hit.excerpt)
    }
    if (mode === 'commands' || mode === 'all') for (const [id, command] of Object.entries(KEY_DEFAULTS)) if (isWorkbenchCommandAvailable(id as WorkbenchCommandId, builtinModules)) entries.push({ id, label: uiText(command.label), meta: commands.binding(id as WorkbenchCommandId), group: '命令', icon: 'overview', run: () => commands.execute(id as WorkbenchCommandId) })
    if (mode === 'settings' || mode === 'all') {
      for (const [section, name] of Object.entries(PROTOTYPE_SETTINGS_NAMES)) entries.push({ id: `setting:${section}`, label: uiText(name), meta: uiText("设置"), group: '设置', icon: section as keyof typeof PROTOTYPE_ICONS, run: () => navigate(`/settings?section=${section}`) })
      const agentSectionIcons: Record<(typeof PROTOTYPE_AGENT_SECTIONS)[number][0], keyof typeof PROTOTYPE_ICONS> = {
        overview: 'overview',
        persona: 'prompts',
        method: 'skills',
        tools: 'tools',
        sub: 'subagents',
        hooks: 'hooks',
        context: 'context',
        exec: 'models',
        route: 'route',
        orchestrator: 'orchestrator',
      }
      for (const [section, name] of PROTOTYPE_AGENT_SECTIONS) entries.push({ id: `agent:${section}`, label: uiText(name), meta: 'Agent', group: '设置', icon: agentSectionIcons[section], run: () => navigate(`/agent?section=${section}`) })
      for (const setting of settingEntries) entries.push({
        id: `setting:${setting.section}:${setting.id}`, label: setting.label, keywords: setting.keywords,
        meta: setting.section === 'search' ? `Agent · ${uiText('能力路由')}` : uiText(PROTOTYPE_SETTINGS_NAMES[setting.section as keyof typeof PROTOTYPE_SETTINGS_NAMES] ?? '扩展'), group: '设置',
        icon: setting.section.startsWith('ext:') ? 'ext' : setting.section as keyof typeof PROTOTYPE_ICONS,
        run: () => setting.section === 'search'
          ? navigate('/agent?section=route')
          : navigate(`/settings?section=${encodeURIComponent(setting.section)}#${encodeURIComponent(setting.id)}`),
      })
    }
    if (fileWindow) for (const file of fileWindow.files) entries.push({ id: `file:${file.path}`, label: file.name, meta: file.path, group: '文件', file: file.path, icon: 'fileVer', run: (expanded) => {
      if (onOpenStudioFile && workspace?.path) {
        onOpenStudioFile(file.path, workspace.path, expanded)
        return
      }
      useWorkbenchStore.getState().openWorkbenchSurface('files', { path: file.path, workspacePath: workspace?.path, ...(expanded ? { placement: 'expanded' } : {}) })
      navigate(activeAssistant?.path ?? '/')
    } })
    return !needle ? entries : entries.filter(entry => entry.group === '文件' || entry.group === '会话' || `${entry.label} ${entry.meta} ${entry.keywords ?? ''}`.toLocaleLowerCase().includes(needle))
  }, [actions, activeAssistant?.path, builtinModules, commands, extensions, fileWindow, manual, manualReturnTo, mode, navigate, onOpenStudioFile, pathname, needle, safeMode, sessionById, settingEntries, textSearch.hits, uiText, workspace?.path])
  const totalResults = mode === 'files' ? fileWindow?.total ?? 0 : results.length
  // 「全部」是一眼总览：每类最多五条（母版 qoGrps），要看全就点 chip 或打前缀；单一类按窗口分批渲染，避免一次性挂载数万 DOM 节点。
  const groups = useMemo(() => {
    if (mode === 'all') {
      return (['会话', '文件', '设置', '命令', '帮助'] as const)
        .map((label) => ({ label, hasLabel: true, rows: results.filter((entry) => entry.group === label).slice(0, 5) }))
        .filter((group) => group.rows.length)
    }
    if (mode === 'symbols') {
      return [{ label: MODE_TAB[mode] ?? '', hasLabel: false, rows: [] as Result[] }]
    }
    const capped = results.slice(0, renderLimit)
    const remaining = totalResults - capped.length
    const rows: Result[] = remaining > 0
      ? [
          ...capped,
          {
            id: '__load_more__',
            label: mode === 'sessions' && textSearch.incomplete ? uiText('显示更多结果')
              : uiText('显示更多结果（已显示 {{shown}} / {{total}}）', { shown: capped.length, total: totalResults }),
            meta: '',
            group: MODE_TAB[mode] ?? '文件',
            icon: 'overview',
            run: () => {
              setRenderLimit((prev) => prev + QUICK_OPEN_RENDER_STEP)
            },
          },
        ]
      : capped
    return [{ label: MODE_TAB[mode] ?? '', hasLabel: false, rows }]
  }, [mode, renderLimit, results, textSearch.incomplete, totalResults, uiText])
  const visible = useMemo(() => groups.flatMap((group) => group.rows), [groups])
  const run = async (index: number, expanded = false) => {
    const result = visible[index]
    if (!result) return
    if (result.id === '__load_more__') {
      await result.run(expanded)
      return
    }
    const generation = ++request.current
    try { const destination = await result.run(expanded); if (generation === request.current) { if (destination) navigate(destination, result.target ? { state: result.target } : undefined); onClose() } }
    catch (failure) { if (generation === request.current) setError(failure instanceof Error ? failure.message : String(failure)) }
  }
  const scanNotice = scanError || (unreadablePaths.length ? t('prototype.ui.workspaceFileSearchPartial', { count: unreadablePaths.length, path: unreadablePaths[0] }) : '')
  const searchNotice = textSearch.error || (textSearch.unreadable ? uiText('有 {{count}} 条消息无法读取', { count: textSearch.unreadable }) : '')
  const notice = error || searchNotice || (mode === 'help' ? manualError : '') || (needsFiles ? scanNotice : '') || (mode === 'symbols' ? uiText('符号搜索将在下一轮接入') : !visible.length ? textSearch.scanning ? uiText('正在搜索会话…') : scanning ? uiText('正在读取工作区文件…') : mode === 'files' && !workspace ? uiText('请先选择工作区') : uiText('没有匹配的结果') : '')
  let cursor = 0
  const qoGroups = groups.map((group) => ({ label: uiText(group.label), hasLabel: group.hasLabel, rows: group.rows.map((entry) => {
    const index = cursor++
    const isLoadMore = entry.id === '__load_more__'
    const match = !isLoadMore && needle ? entry.label.toLocaleLowerCase().indexOf(needle) : -1
    const icon = PROTOTYPE_ICONS[entry.icon] ?? PROTOTYPE_ICONS.overview
    return { title: entry.meta, path: entry.file, isFile: Boolean(entry.file), isGlyph: !entry.file, p1: icon[0], p2: icon[1], iconColor: 'var(--text-tertiary)', bg: selected === index ? 'var(--selected)' : 'transparent', pre: match >= 0 ? entry.label.slice(0, match) : entry.label, hit: match >= 0 ? entry.label.slice(match, match + needle.length) : '', post: match >= 0 ? entry.label.slice(match + needle.length) : '', meta: entry.meta, click: (event: SyntheticEvent<HTMLElement>) => { void run(index, 'shiftKey' in event && Boolean(event.shiftKey)) } }
  }) }))
  return createPortal(<div ref={root} className="prototype-quick-open-host" onKeyDown={(event) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') { event.preventDefault(); onClose() }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setSelected((value) => {
        const next = Math.max(0, Math.min(visible.length - 1, value + (event.key === 'ArrowDown' ? 1 : -1)))
        if (event.key === 'ArrowDown' && mode !== 'all' && next >= renderLimit - 5 && totalResults > renderLimit) {
          setRenderLimit((limit) => limit + QUICK_OPEN_RENDER_STEP)
        }
        return next
      })
    }
    if (event.key === 'Enter') { event.preventDefault(); void run(selected, event.shiftKey) }
  }}><div className="prototype-quick-open-shield" onClick={onClose} /><QuickOpenTemplate values={{
    qoDown: startDrag, qoLeft: point ? `${point.x}px` : '50%', qoTop: point ? `${point.y}px` : '50%', qoTransform: point ? 'none' : 'translate(-50%, -50%)', qoSelect: dragging ? 'none' : 'auto',
    qoIsFile: mode === 'help' || mode === 'files' || mode === 'all' || mode === 'settings', qoIsCmd: mode === 'commands', qoIsSess: mode === 'sessions', qoIsSym: mode === 'symbols',
    qoQuery: query, qoInput: (event) => { if (event.currentTarget instanceof HTMLInputElement) { setQuery(event.currentTarget.value); setSelected(0); setRenderLimit(QUICK_OPEN_RENDER_STEP) } },
    qoPlaceholder: isSearch ? t('prototype.chat.quickSearchManualPlaceholder') : uiText('打开文件…'), qoModeName: uiText(MODE_TAB[mode] ?? '符号'),
    qoChipsOn: isSearch, qoTabs: isSearch ? TABS.map((name) => { const on = MODE_TAB[mode] === name; return { name: uiText(name), on, weight: on ? 500 : 400, color: on ? 'var(--text-primary)' : 'var(--text-tertiary)', bg: on ? 'var(--selected)' : 'transparent',
      // 点 chip 就以 chip 为准：把前缀去掉，词留着（母版 qoTabs.click）。
      click: () => { setTab(name); if (prefixed) setQuery(query.trimStart().slice(1).trimStart()); setSelected(0); setRenderLimit(QUICK_OPEN_RENDER_STEP) } } }) : [],
    qoGroups, qoHasNotice: Boolean(notice), qoNotice: notice, qoHintSearch: isSearch, qoHintFiles: !isSearch,
  }} slots={{ FileIcon: (props) => <PrototypeFileIcon {...props} /> }} /></div>, document.body)
}
