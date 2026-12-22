// SPDX-License-Identifier: MPL-2.0
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { useWorkbenchStore, type Workspace } from '@/store'
import { useTheme } from '@/theme/ThemeProvider'
import { usePrototypeComposerModel, type PrototypeComposerOptions } from '@/features/chat/composer/prototypeComposerModel'
import { PrototypeComposerSurface } from '@/features/chat/composer/PrototypeComposer'
import { usePendingUserTurn } from '@/features/chat/composer/pendingUserTurnProjection'
import { useConversationColumnDrop } from '@/features/chat/composer/useConversationColumnDrop'
import { usePrototypeSessionDraft } from '@/features/chat/composer/prototypeSessionDraft'
import { resetChatContext } from '@/features/chat/context/resetChatContext'
import { runManualContextCompaction, describeManualContextCompactionResult } from '@/features/chat/context/manualContextCompaction'
import { useWorkspaceGuideInitializer } from '@/features/chat/context/useWorkspaceGuideInitializer'
import { selectWorkspaceAcrossSurfaces } from '@/features/workspace/workspaceSurfaceSync'
import { useWorkspaceGitSummary } from '@/features/diff/useWorkspaceGitSummary'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { useWorkspaceCollections } from '../shell/WorkspaceCollections'
import { BUILTIN_CHAT_WORKSPACE_SLOT_ID, workspaceHasSlot } from '@shared/workspace/workspaceCollections'
import { insertIntoComposer } from '@/features/chat/composer/composerInsertion'
import type { ActiveHostChatAssistant } from '@/features/extensions/extensionAssistantChatRoute'
import { ExtensionActions } from '@/features/extensions/ExtensionActions'
import { resolveExtensionIconUrl } from '@/features/extensions/ExtensionRegistry'
import { openExtensionApp } from '@/features/extensions/extensionWorkbenchViews'
import { isChatWebReferenceSource } from '@shared/chat/chatReferenceSource'
import { openDocumentReferenceSource } from '@/features/documents/documentReferenceNavigation'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { useI18n } from '@/i18n/I18nProvider'
import { ChatSurfaceTemplate } from '../templates/ChatSurfaceTemplate'
import { WorkspaceMenuTemplate } from '../templates/WorkspaceMenuTemplate'
// 运行位置菜单只在点开胶囊时使用，按需加载以减少 Chat 启动依赖。
const RunLocationMenuTemplate = lazy(() => import('../templates/RunLocationMenuTemplate').then((module) => ({ default: module.RunLocationMenuTemplate })))
import { PrototypeMarkdown } from '../content/PrototypeMarkdown'
import { PrototypeFileIcon } from '../content/PrototypeFileIcon'
import { PrototypeMessageStream } from './PrototypeMessageStream'
import type { PrototypeMessageScrollControls } from './usePrototypeMessageViewport'
import type { RunStatusTasks } from './PrototypeRunStatus'
import { useWorkbenchFileActions } from '../workbench/WorkbenchFileActions'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { WorkbenchFindBar, useSurfaceFindShortcut } from '../shell/WorkbenchFindBar'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useReadingWidth } from '@/features/content/readingWidthPreferences'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'

export interface PrototypeChatProps {
  visible: boolean
  assistant?: ActiveHostChatAssistant | null
  findShortcutEnabled?: boolean
  onQuickOpen: (mode?: 'search' | 'files' | 'sessions') => void
  onSessionMenu: (sessionId: string, event: SyntheticEvent<HTMLElement>) => void
  onWorkspaceMenu: (workspace: Workspace | null, event: SyntheticEvent<HTMLElement>, collectionId?: string, side?: 'above' | 'below') => void
  onComposerOptions: (options: PrototypeComposerOptions) => void
  rename?: { sessionId: string; value: string } | null
  onRenameStart?: () => void
  onRenameChange?: (value: string) => void
  onRenameCommit?: () => void
  onRenameCancel?: () => void
  onOpenGit?: (event: SyntheticEvent<HTMLElement>) => void
  taskActivity?: RunStatusTasks
}

type ComposerPresentation = {
  sessionId: string | null
  workspacePath: string | null
  generating: boolean
  hasRewindMarkers: boolean
}

// Draft text, selection and menus belong to the editor. Only the presentation
// facts used by the surrounding chat cross this boundary.
const ChatComposer = memo(function ChatComposer({ options, header, externalDragActive, externalDragAnnotate, onExternalDragReset, onDropReady, onPresentation }: {
  options: PrototypeComposerOptions
  header:HTMLElement|null
  externalDragActive?: boolean
  externalDragAnnotate?: boolean
  onExternalDragReset?: () => void
  onDropReady?: PrototypeComposerOptions['onDropReady']
  onPresentation: (presentation: ComposerPresentation) => void
}) {
  const model = usePrototypeComposerModel({ ...options, externalDragActive, externalDragAnnotate, onExternalDragReset, onDropReady })
  const workspacePath = model.workspacePath
  const generating = model.draft.generating
  const hasRewindMarkers = Boolean(model.draft.history?.rewindStatus?.markers.length)
  useLayoutEffect(() => {
    onPresentation({ sessionId: options.sessionId ?? null, workspacePath, generating, hasRewindMarkers })
  }, [generating, hasRewindMarkers, onPresentation, options.sessionId, workspacePath])
  return <>{header&&model.draft.visible&&createPortal(model.commands.header.map(entry=>
    <button key={entry.id} type="button" className="hbs-action-item" aria-label={entry.label} data-hbs-tooltip={entry.label}
      onClick={event=>model.commands.dispatch(entry.id,'button',event.currentTarget)}>{Array.from(entry.label)[0]}</button>
  ),header)}<PrototypeComposerSurface model={model} slots={{ FileIcon: (props) => <PrototypeFileIcon {...props} /> }} /></>
})

type ChatComposerDependencies = Pick<PrototypeComposerOptions, 'sessionId' | 'ensureSessionBeforeSend' | 'ensureProvisionalSession' | 'prepareSessionBeforeSend'> & {
  chatRoutePath: string
  navigate: (path: string) => void
  onQuickOpen: PrototypeChatProps['onQuickOpen']
  openFile: ReturnType<typeof useWorkbenchFileActions>['openFile']
  openInit: ReturnType<typeof useWorkspaceGuideInitializer>['openInit']
  notify: ReturnType<typeof usePrototypeUi>['notify']
  t: ReturnType<typeof useI18n>['t']
  composerAnchor: { readonly current: HTMLDivElement | null }
  setWorkspaceMenu: (menu: { left: number; bottom: number } | null) => void
  setWorkspaceQuery: (query: string) => void
}

const renderComposerPreview: NonNullable<PrototypeComposerOptions['renderPreview']> = (content, workspacePath, id) => <PrototypeMarkdown content={content} workspaceRoot={workspacePath ?? undefined} sessionId={id ?? undefined} />

// Options also feed the side composer. Keep their closures outside the chat
// render scope: shell callbacks there retain the previous workbench/options.
function createChatComposerBindings(input: ChatComposerDependencies) {
  const openWorkspace = (element: HTMLElement) => {
    const box = element.getBoundingClientRect()
    input.setWorkspaceMenu({ left: Math.max(8, Math.min(box.left, window.innerWidth - 234)), bottom: Math.max(8, window.innerHeight - box.top + 6) })
    input.setWorkspaceQuery('')
  }
  const options: PrototypeComposerOptions = {
    sessionId: input.sessionId,
    onOpenExtensionApp: (extension, appId, params) => openExtensionApp(extension, appId, input.navigate,params),
    onCommand: async (id) => {
      const state = useWorkbenchStore.getState()
      if (id === 'help') { input.navigate('/help'); return }
      if (id === 'config') { input.navigate('/settings'); return }
      if (id === 'files') { input.onQuickOpen('files'); return }
      if (id === 'resume') { input.onQuickOpen('sessions'); return }
      if (id === 'init') { await input.openInit(); return }
      if (id === 'clear') { if (input.sessionId) { const result = await resetChatContext(input.sessionId); if (!result.ok) input.notify(result.error.message, 'error') }; return }
      if (id === 'compact') { if (input.sessionId) { const result = describeManualContextCompactionResult(await runManualContextCompaction(input.sessionId)); if (result.type !== 'success') input.notify(input.t(result.messageKey, result.values), result.type) }; return }
      if (id === 'workspace') { const anchor = input.composerAnchor.current; if (anchor) openWorkspace(anchor); return }
      if (id === 'mcp') { input.navigate('/plugins?tab=installed&kind=mcp'); return }
      if (id === 'usage') { input.navigate('/agent?section=overview'); return }
      if (id === 'diff' || id === 'terminal' || id === 'context') { state.openWorkbenchSurface(id === 'context' ? 'ledger' : id, id === 'terminal' ? { initializeTerminal: true } : undefined); input.navigate(input.chatRoutePath); return }
    },
    onOpenPermissions: () => input.navigate('/settings?section=conversation'),
    onOpenLedger: () => useWorkbenchStore.getState().openWorkbenchSurface('ledger'),
    onOpenSource: (source) => { if (isChatWebReferenceSource(source)) { void openPreferredBrowserLink({ url: source.url }).catch((failure) => input.notify(String(failure), 'error')) } else if (source.document) { void openDocumentReferenceSource(source) } else input.openFile(source) },
    ensureSessionBeforeSend: input.ensureSessionBeforeSend,
    ensureProvisionalSession: input.ensureProvisionalSession,
    prepareSessionBeforeSend: input.prepareSessionBeforeSend,
    renderPreview: renderComposerPreview,
  }
  return { options, openWorkspace }
}

export const PrototypeChat = memo(function PrototypeChat({ visible, assistant = null, findShortcutEnabled, onQuickOpen, onSessionMenu, onWorkspaceMenu, onComposerOptions, rename, onRenameStart, onRenameChange, onRenameCommit, onRenameCancel, onOpenGit, taskActivity }: PrototypeChatProps) {
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const collections = useWorkspaceCollections()
  const selectedCollectionId = useWorkbenchStore((state) => state.preferredWorkspaceCollectionId)
  const { t } = useI18n()
  const navigate = useNavigate()
  const navigateRef = useRef(navigate)
  useLayoutEffect(() => { navigateRef.current = navigate }, [navigate])
  const navigateComposer = useCallback((path: string) => { navigateRef.current(path) }, [])
  const theme = useTheme()
  const readingWidth = useReadingWidth()
  const files = useWorkbenchFileActions()
  const sessionId = useWorkbenchStore((state) => state.currentSessionId)
  const session = useWorkbenchStore((state) => selectSessionById(state, sessionId))
  const hasMessages = useWorkbenchStore((state) => state.messages.length > 0)
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const currentWorkspace = useWorkbenchStore((state) => state.currentWorkspace)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const panelOpen = useWorkbenchStore((state) => state.workbenchPanel.open)
  const provisional = usePrototypeSessionDraft(assistant?.target ?? null)
  const chatRoutePath = assistant?.path ?? '/'
  const guide = useWorkspaceGuideInitializer({ sessionId, onOpenFile: files.openFile })
  const [workspaceMenu, setWorkspaceMenu] = useState<{ left: number; bottom: number } | null>(null)
  const [workspaceQuery, setWorkspaceQuery] = useState('')
  const workspaceMenuRef = useRef<HTMLDivElement>(null)
  // 工作区后面的「运行位置」胶囊（母版 ctxHost）：本地是唯一接入的运行时，云端沙箱列出来但置灰未接入。
  const [hostMenu, setHostMenu] = useState<{ right: number; bottom: number } | null>(null)
  const hostMenuRef = useRef<HTMLDivElement>(null)
  const composerAnchor = useRef<HTMLDivElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const messageScrollControls = useRef<PrototypeMessageScrollControls | null>(null)
  const [scrolledUp, setScrolledUp] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusTicket, setFindFocusTicket] = useState(0)
  const openFind = useCallback(() => {
    setFindOpen(true)
    setFindFocusTicket((ticket) => ticket + 1)
  }, [])
  useSurfaceFindShortcut(findShortcutEnabled ?? visible, openFind)
  const columnDrop = useConversationColumnDrop(visible)
  useNativeSurfaceOverlay(Boolean(workspaceMenu) || Boolean(hostMenu), () => [
    ...Array.from(workspaceMenuRef.current?.children ?? []), ...Array.from(hostMenuRef.current?.children ?? []),
  ])
  const ensureSessionBeforeSend = !sessionId ? provisional.ensureSessionBeforeSend : undefined
  const ensureProvisionalSession = !sessionId ? provisional.ensureProvisionalSession : undefined
  const prepareSessionBeforeSend = provisional.isPendingDraftSession(sessionId) ? provisional.ensureSessionBeforeSend : undefined
  const { options, openWorkspace } = useMemo(() => createChatComposerBindings({
    sessionId, chatRoutePath, navigate: navigateComposer, onQuickOpen, openFile: files.openFile, openInit: guide.openInit,
    notify: ui.notify, t, composerAnchor, setWorkspaceMenu, setWorkspaceQuery,
    ensureSessionBeforeSend, ensureProvisionalSession, prepareSessionBeforeSend,
  }), [sessionId, chatRoutePath, navigateComposer, onQuickOpen, files.openFile, guide.openInit, ui.notify, t, ensureSessionBeforeSend, ensureProvisionalSession, prepareSessionBeforeSend])
  const [composerPresentation, setComposerPresentation] = useState<ComposerPresentation | null>(null)
  const receiveComposerPresentation = useCallback((next: ComposerPresentation) => {
    setComposerPresentation(previous => previous?.sessionId === next.sessionId
      && previous.workspacePath === next.workspacePath && previous.generating === next.generating
      && previous.hasRewindMarkers === next.hasRewindMarkers ? previous : next)
  }, [])
  const presentation = composerPresentation?.sessionId === sessionId ? composerPresentation : null
  const pendingMainTurn = usePendingUserTurn('main', sessionId)
  const generating = (presentation?.generating ?? false) || Boolean(pendingMainTurn)
  const hasRewindMarkers = presentation?.hasRewindMarkers ?? false
  const hasConversation = hasMessages || hasRewindMarkers || Boolean(pendingMainTurn)
  useEffect(() => { onComposerOptions(options) }, [onComposerOptions, options])
  const workspacePath = presentation?.workspacePath ?? currentWorkspace?.path
  const workspace = [...workspaces, ...Object.values(worktrees)].find((entry) => entry.path === workspacePath) ?? currentWorkspace
  const selectedCollection = collections.entries.find((entry) => entry.id === selectedCollectionId)
  const workspaceName = selectedCollection?.name ?? workspace?.name ?? uiText('选择工作区')
  // Git 按钮共用分支与修改数的轻量摘要；点开仍复用现有提交浮层。
  const gitSummaryContext = useMemo(
    () => buildWorkspaceFileOperationContext({ workspace, workspaceRoot: workspace?.path ?? '', source: 'chat', bindSession: false }),
    [workspace?.id, workspace?.kind, workspace?.sessionId, workspace?.path],
  )
  // 工作区保存的分支可能过期；分支与修改状态都以当前 Git 查询为准。
  // 普通目录也参与探测，重新聚焦或文件变化后可识别新建的仓库。
  const gitSummary = useWorkspaceGitSummary(workspace?.path ?? '', gitSummaryContext, visible, null, workspace?.branch)
  const gitState = !gitSummary.notGitRepo && !gitSummary.error ? gitSummary.value : null
  const gitDirtyCount = gitState?.files.length ?? 0
  const gitBranchName = gitState ? gitState.branch ?? uiText('分离 HEAD') : ''
  const gitChipText = gitDirtyCount ? uiText('{{count}} 处修改', { count: gitDirtyCount }) : uiText('干净')
  useEffect(() => {
    if (!workspaceMenu) return
    const close = (event: MouseEvent) => { if (event.target instanceof Node && !workspaceMenuRef.current?.contains(event.target)) setWorkspaceMenu(null) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setWorkspaceMenu(null) }
    document.addEventListener('mousedown', close); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key) }
  }, [workspaceMenu])
  useEffect(() => {
    if (!hostMenu) return
    const close = (event: MouseEvent) => { if (event.target instanceof Node && !hostMenuRef.current?.contains(event.target)) setHostMenu(null) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setHostMenu(null) }
    document.addEventListener('mousedown', close); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key) }
  }, [hostMenu])
  const jumpToBottom = useCallback(() => {
    messageScrollControls.current?.scrollToLatest()
  }, [])
  const mainComposerOptions = useMemo(
    () => ({ ...options, visible, onMessageSubmitted: jumpToBottom }),
    [jumpToBottom, options, visible],
  )
  const chooseWorkspace = async (next: Workspace | null, collectionId: string | null = null) => {
    if (sessionId && useWorkbenchStore.getState().messages.length) return
    const result = await selectWorkspaceAcrossSurfaces(next, { persistSessionPreference: false, beforeCommit: sessionId ? () => useWorkbenchStore.getState().beginDraftSession() : undefined })
    if (!result.committed) return
    useWorkbenchStore.getState().setPreferredWorkspaceCollectionId(collectionId)
    setWorkspaceMenu(null)
  }
  const [commandHeader,setCommandHeader]=useState<HTMLSpanElement|null>(null)
  const renderComposerSlot = useCallback(
    () => <WorkbenchErrorBoundary boundaryName="chat-composer" resetKeys={[sessionId]}><div ref={composerAnchor} data-hbs-live-main-composer={visible ? '' : undefined} data-browser-login-session={visible ? sessionId ?? undefined : undefined}><div data-browser-login-notice /><ChatComposer header={commandHeader} options={mainComposerOptions} externalDragActive={columnDrop.dragActive} externalDragAnnotate={columnDrop.dragAnnotate} onExternalDragReset={columnDrop.clearDrag} onDropReady={columnDrop.registerDropHandler} onPresentation={receiveComposerPresentation} /></div></WorkbenchErrorBoundary>,
    [visible, commandHeader, sessionId, mainComposerOptions, columnDrop.dragActive, columnDrop.dragAnnotate, columnDrop.clearDrag, columnDrop.registerDropHandler, receiveComposerPresentation],
  )
  const workspaceSlotFilter = assistant?.app.workspaceSlot ?? BUILTIN_CHAT_WORKSPACE_SLOT_ID
  const availableWorkspaces = collections.entries.filter(
    (entry) =>
      workspaceHasSlot(entry, workspaceSlotFilter)
      && entry.name.toLocaleLowerCase().includes(workspaceQuery.toLocaleLowerCase()),
  )
  const isDark = theme.resolvedThemePreset === 'dark'
  const assistantIconUrl = assistant ? resolveExtensionIconUrl(assistant.extension, isDark) : undefined
  const emptyWorkspaceDescription = (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 4,
        textAlign: 'center',
        lineHeight: 1.5,
      }}
    >
      <div>{uiText('会话与文件保存在本地')}</div>
      {workspace?.name ? (
        <div>{uiText('当前工作区：{{name}}', { name: workspace.name })}</div>
      ) : null}
    </div>
  )
  const assistantEmptyState = assistant ? (
    <div
      data-screen-label="状态A 助手空白会话"
      data-extension-assistant={`${assistant.extension.packageId}:${assistant.app.id}`}
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 14,
        padding: '40px 24px',
        textAlign: 'center',
      }}
    >
      {assistantIconUrl ? (
        <div
          style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: 'var(--surface-2)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flex: 'none',
          }}
        >
          <img
            src={assistantIconUrl}
            alt={assistant.app.title}
            style={{ width: 24, height: 24, objectFit: 'contain' }}
          />
        </div>
      ) : null}
      <div style={{ fontSize: 17, fontWeight: 500, color: 'var(--text-primary)' }}>
        {assistant.app.title}
      </div>
      <div style={{ maxWidth: 480, fontSize: 12.5, lineHeight: 1.6, color: 'var(--text-tertiary)' }}>
        {assistant.app.description ?? assistant.extension.description ?? emptyWorkspaceDescription}
      </div>
      {assistant.app.starterPrompts?.length ? (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'center',
            gap: 8,
            maxWidth: 560,
            marginTop: 4,
          }}
        >
          {assistant.app.starterPrompts.map((prompt, index) => (
            <button
              key={`${index}:${prompt}`}
              type="button"
              data-assistant-starter-prompt={index}
              onClick={() => insertIntoComposer(prompt)}
              style={{
                padding: '7px 12px',
                borderRadius: 9,
                border: '1px solid var(--border-subtle)',
                background: 'var(--surface-2)',
                color: 'var(--text-secondary)',
                fontSize: 12.5,
                lineHeight: 1.4,
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              {prompt}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  ) : undefined
  const renameTargetId = sessionId ?? ''
  const isRenaming = Boolean(rename && rename.sessionId === renameTargetId)
  return <>
    <ChatSurfaceTemplate values={{
      // 显隐只听壳层的 visible：放大态由它算（含进出场动画那段），这里再看一遍 placement 会把动画底下的会话提前撤掉。
      chatSurfaceDisplay: visible ? 'flex' : 'none',
      columnDragActive: columnDrop.dragActive,
      columnDragEnter: columnDrop.columnDragProps.onDragEnter,
      columnDragOver: columnDrop.columnDragProps.onDragOver,
      columnDragLeave: columnDrop.columnDragProps.onDragLeave,
      columnDrop: columnDrop.columnDragProps.onDrop,
      ctxTitle: session?.title ?? (assistant ? assistant.app.title : uiText('新对话')), sessRenameOff: !isRenaming, sessRenameOn: isRenaming, sessRenameVal: rename?.value,
      sessRenameClick: onRenameStart ? () => onRenameStart() : undefined, sessRenameTooltip: uiText('重命名会话'),
      sessRenameInput: (event) => { if (event.currentTarget instanceof HTMLInputElement) onRenameChange?.(event.currentTarget.value) }, sessRenameCommit: onRenameCommit,
      sessRenameKey: (event) => {
        if (!('key' in event)) return
        const native = 'nativeEvent' in event ? (event.nativeEvent as KeyboardEvent) : (event as unknown as KeyboardEvent)
        if (event.key === 'Enter') {
          event.preventDefault()
          if (native.isComposing || native.keyCode === 229) return
          onRenameCommit?.()
        } else if (event.key === 'Escape') {
          if (native.isComposing || native.keyCode === 229) return
          event.preventDefault()
          onRenameCancel?.()
        }
      },
      tipHeadWs: ui.tip(selectedCollection?.name ?? workspace?.name ?? uiText('工作区')), headWsClick: (event) => onWorkspaceMenu(workspace, event, selectedCollectionId ?? undefined, 'below'), tipSessOps: ui.tip(uiText('会话操作')), headSessMenu: sessionId ? (event) => onSessionMenu(sessionId, event) : undefined, headMenuColor: 'var(--text-tertiary)', headMenuBg: 'transparent',
      panelToggleTitle: panelOpen ? uiText('收起工作面板') : uiText('展开工作面板'), togglePanelOpen: () => { const current = useWorkbenchStore.getState(); current.setWorkbenchPanelOpen(!current.workbenchPanel.open) }, hdrPanelColor: 'var(--text-secondary)', hdrPanelBg: panelOpen ? 'var(--selected)' : 'transparent',
      messageScrollRef: scroll,
      // 母版 T3：钮常驻，靠 opacity / pointer-events 淡入淡出；提示走悬停提示那一个实例，不加原生 title
      scrollBottomOpacity: scrolledUp && hasMessages ? '1' : '0', scrollBottomHit: scrolledUp && hasMessages ? 'auto' : 'none', tipToBottom: ui.tip(uiText('回到底部')), scrollBottomTitle: uiText('回到底部'), onScrollBottom: jumpToBottom,
      isEmpty: !hasConversation,
      isChat: hasConversation && !generating,
      isRunning: hasConversation && generating,
      readingWidthPx: theme.fullWidthPage ? '100%' : `${Math.max(720, readingWidth - 40)}px`, brandLight: theme.resolvedThemePreset !== 'dark', brandDark: theme.resolvedThemePreset === 'dark', emptyWorkspaceDescription,
      ctxWsPickable: !hasMessages, ctxWsLocked: hasMessages, ctxWsName: workspaceName, ctxWsBtnColor: 'var(--text-tertiary)', toggleCtxWs: (event) => openWorkspace(event.currentTarget), ctxWsMenuOpen: Boolean(workspaceMenu), ctxWsCardClick: (event) => onWorkspaceMenu(workspace, event, selectedCollectionId ?? undefined), ctxWsTooltip: workspacePath ? `${workspaceName} · ${workspacePath}` : workspaceName,
      // 未确认仓库状态时不显示 Git 按钮，也不以空 files 伪报「干净」。
      ctxShowGit: gitState !== null, toggleGitPop: onOpenGit, ctxBranchName: gitBranchName,
      gitChipText, gitChipLabel: `Git · ${gitBranchName} · ${gitChipText}`,
      gitChipColor: gitDirtyCount ? 'var(--warning-text)' : 'var(--text-faint)',
      gitChipDot: gitDirtyCount ? 'var(--warning)' : 'transparent', gitChipDotBd: gitDirtyCount ? 'none' : '1.5px solid var(--text-faint)',
      ctxShowWorktree: workspace?.kind === 'worktree', destChipColor: 'var(--text-tertiary)', destChipText: uiText('工作树'), destChipD: 'M6 3v12', destChipD2: 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', toggleDest: () => navigate('/settings?section=worktrees'),
      // 菜单定位照母版 chipPos：贴着胶囊右缘、浮在它上方；同一颗再点一下就收。
      ctxShowHost: true, ctxHostMenuOpen: Boolean(hostMenu), toggleCtxHost: (event) => { if (hostMenu) { setHostMenu(null); return } const box = event.currentTarget.getBoundingClientRect(); setHostMenu({ right: Math.max(8, window.innerWidth - box.right - 5), bottom: Math.max(8, window.innerHeight - box.top + 6) }) },
    }} slots={{
      HeaderActions: <WorkbenchErrorBoundary boundaryName="chat-header-actions" resetKeys={[sessionId]}><span style={{display:"contents"}} ref={setCommandHeader}/><ExtensionActions placement="context-bar" context={{draftScope:"main",sessionId,workspacePath:workspace?.path??null,workspaceId:workspace?.id??null}} /></WorkbenchErrorBoundary>,
      FindBar: <WorkbenchFindBar open={findOpen} active={visible} focusTicket={findFocusTicket} containerRef={scroll} scopeKey={sessionId ?? 'draft'} onClose={() => setFindOpen(false)} />,
      EmptyState: assistantEmptyState,
      Messages: <WorkbenchErrorBoundary boundaryName="chat-messages" resetKeys={[sessionId]}><PrototypeMessageStream sessionId={sessionId} visible={visible} findActive={findOpen && visible} generating={generating} taskActivity={taskActivity} scrollControlsRef={messageScrollControls} onScrolledUpChange={setScrolledUp} /></WorkbenchErrorBoundary>,
      Composer: renderComposerSlot,
    }} />
    {workspaceMenu && createPortal(<div ref={workspaceMenuRef}><WorkspaceMenuTemplate values={{ chipLeft: `${workspaceMenu.left}px`, chipBottom: `${workspaceMenu.bottom}px`, wsQVal: workspaceQuery, wsQInput: (event) => { if (event.currentTarget instanceof HTMLInputElement) setWorkspaceQuery(event.currentTarget.value) }, ctxWsNoHit: availableWorkspaces.length === 0, ctxWsOptions: availableWorkspaces.map((entry) => ({ name: entry.name, active: entry.explicit ? entry.id === selectedCollectionId : !selectedCollectionId && entry.roots[0]?.path === workspacePath, pick: () => { if (!entry.roots[0]) { setWorkspaceMenu(null); collections.open(entry) } else void chooseWorkspace(entry.roots[0], entry.explicit ? entry.id : null).catch((failure) => ui.notify(String(failure), 'error')) } })), ctxWsManage: () => { setWorkspaceMenu(null); navigate('/settings?section=workspaces') }, ctxWsNew: () => { setWorkspaceMenu(null); collections.open(undefined, assistant?.app.workspaceSlot ? { defaultSlots: [assistant.app.workspaceSlot] } : undefined) }, wsDetachClick: () => { void chooseWorkspace(null) } }} /></div>, document.body)}
    {hostMenu && createPortal(<div ref={hostMenuRef}><Suspense fallback={null}><RunLocationMenuTemplate values={{ chipRight: `${hostMenu.right}px`, chipBottom: `${hostMenu.bottom}px`, ctxHostOptions: [
      { name: uiText('本地'), meta: uiText('本机运行时'), active: true, click: () => setHostMenu(null) },
      { name: uiText('云端沙箱'), meta: uiText('未接入'), active: false, disabled: true, tooltip: uiText('云端沙箱尚未接入') },
    ] }} /></Suspense></div>, document.body)}
    {guide.initializer}
  </>
})
