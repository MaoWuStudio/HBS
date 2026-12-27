// SPDX-License-Identifier: MPL-2.0
import { formatHongbaoshuShellAddress as formatHongbaoshuAddress } from '@shared/links/codec'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { lazy, Suspense, useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import { useWorkbenchStore, type Workspace } from '@/store'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { ImageTransferPermission } from '@shared/permissions/toolApprovals'
import type { ProviderResponseRecordingState } from '@shared/providers/providerResponseRecording'
import { isSessionArchived } from '@/features/sessions/sessionArchive'
import { formatForkSessionTitle } from '@/features/sessions/forkSessionTitle'
import { useI18n } from '@/i18n/I18nProvider'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { Archive, ArchiveRestore, Copy, Download, FileText, Folder, GitBranch, GitFork, Link, Monitor, MoreHorizontal, Pencil, Pin, PinOff, Settings2, ShieldCheck, Trash2, type LucideIcon } from 'lucide-react'
import { SidebarItemMenu, type SidebarMenuEntry } from './SidebarItemMenu'
import { ScopedPredictionSettings } from '../settings/ScopedPredictionSettings'
import { useSidebarManagement } from './useSidebarManagement'
import { SessionHoverTemplate } from '../templates/SessionHoverTemplate'
import { WorkspaceHoverTemplate } from '../templates/WorkspaceHoverTemplate'
import { usePrototypeUi } from './PrototypeUi'
import { useWorkspaceCollections } from './WorkspaceCollections'
import { ensureSessionWorkspace } from '@/features/sessions/sessionWorkspace'
import { removeWorkspaceAcrossSurfaces } from '@/features/workspace/workspaceSurfaceSync'
import { resolveSessionBaseWorkspace } from '@/features/sessions/sessionWorkspaceSelectors'
import { getSessionWorkspacePath, isUserFacingSession, normalizeWorkspacePath } from '@/features/sessions/sessionVisibility'
import { isDraftSessionTitle } from '@/features/chat/history/chatSessionLifecycle'
import { ensureMainConversationDraft } from '@/features/chat/composer/prototypeSessionDraft'
import { resolveSessionChatRoute } from '@/features/extensions/extensionAssistantChatRoute'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useThemeOptional } from '@/theme/ThemeProvider'

const ImageTransferPermissions = lazy(() => import('@/features/chat/composer/ImageTransferPermissions'))
const EMPTY_MENU_SESSIONS: SessionInfo[] = []
const EMPTY_MENU_WORKSPACES: Workspace[] = []
type Menu = { sessionId?: string; workspace?: Workspace | null; collectionId?: string; x: number; y: number; trigger?: HTMLElement; archived?: boolean }
export function usePrototypeSessionMenu() {
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const collections = useWorkspaceCollections()
  const { t, locale } = useI18n()
  const navigate = useNavigate()
  const actions = useHbsSessionActions()
  const { extensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const [menu, setMenu] = useState<Menu | null>(null)
  const [profileTarget, setProfileTarget] = useState<SessionInfo>()
  const [mediaGrants, setMediaGrants] = useState<{ menu: Menu; grants: ImageTransferPermission[] }>()
  const [mediaTarget, setMediaTarget] = useState<{ sessionId: string; title: string; grants: ImageTransferPermission[] }>()
  const [hovered, setHovered] = useState<{ session?: SessionInfo; collectionId?: string; x: number; y?: number; bottom?: number } | null>(null)
  const [rename, setRename] = useState<{ sessionId: string; value: string } | null>(null)
  const renameRef = useRef<{ sessionId: string; value: string } | null>(null)
  const syncRename: typeof setRename = (next) => {
    const resolved = typeof next === 'function' ? next(renameRef.current) : next
    renameRef.current = resolved
    setRename(resolved)
  }
  const startRename = (sessionId: string, currentTitle: string) => syncRename({ sessionId, value: currentTitle })
  const updateRename = (value: string) => syncRename((current) => current ? { ...current, value } : null)
  const cancelRename = () => syncRename(null)
  const [recording, setRecording] = useState<ProviderResponseRecordingState | null>(null)
  const needsSessions = Boolean(menu || hovered?.collectionId)
  const sessions = useWorkbenchStore((state) => needsSessions ? state.sessions : EMPTY_MENU_SESSIONS)
  const workspaces = useWorkbenchStore((state) => menu?.sessionId ? state.workspaces : EMPTY_MENU_WORKSPACES)
  const currentSessionId = useWorkbenchStore((state) => menu?.sessionId ? state.currentSessionId : null)
  const currentWorkspace = useWorkbenchStore((state) => menu?.sessionId && state.currentSessionId === menu.sessionId ? state.currentWorkspace : null)
  const liveMessageCount = useWorkbenchStore((state) => {
    if (!menu?.sessionId) return 0
    const persistedCount = state.sessions.find((entry) => entry.id === menu.sessionId)?.messageCount ?? 0
    const cachedCount = state.currentSessionId === menu.sessionId
      ? state.messages.length
      : state.messagesBySession[menu.sessionId]?.length ?? 0
    return Math.max(persistedCount, cachedCount)
  })
  const session = sessions.find(entry => entry.id === menu?.sessionId)
  const management = useSidebarManagement(
    useLocation().pathname,
    menu ? sessions : undefined,
    Boolean(menu?.archived || sessions.some(entry => entry.id === menu?.sessionId && isSessionArchived(entry))),
  )
  const pending = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useNativeSurfaceOverlay(Boolean(menu || hovered), () => Array.from(document.querySelectorAll('[data-screen-label="会话菜单"],[data-screen-label="会话悬停卡"],[data-screen-label="工作区悬停卡"]')))
  const clearTimer = () => { if (timer.current) clearTimeout(timer.current); timer.current = null }
  const hoverLeave = () => { clearTimer(); timer.current = setTimeout(() => setHovered(null), 180) }
  const close = (restoreFocus = false) => { if (restoreFocus) menu?.trigger?.focus({ preventScroll: true }); setMenu(null); setHovered(null); clearTimer() }
  const run = async (operation: () => Promise<unknown>) => {
    if (pending.current) return
    pending.current = true; close(true)
    try { await operation() } catch (failure) { ui.notify(failure instanceof Error ? failure.message : String(failure), 'error') }
    finally { pending.current = false }
  }
  const openAt = (value: Menu) => { clearTimer(); setHovered(null); setMenu({ ...value, archived: Boolean(value.trigger?.closest('[data-sidebar-archived]')) }) }
  const open = (sessionId: string, event: SyntheticEvent<HTMLElement>) => {
    if (menu?.trigger === event.currentTarget && menu.sessionId === sessionId) { close(); return }
    const box = event.currentTarget.getBoundingClientRect()
    openAt({ sessionId, x: box.left, y: box.bottom + 4, trigger: event.currentTarget })
  }
  const openWorkspace = (workspace: Workspace | null, event: SyntheticEvent<HTMLElement>, collectionId?: string) => {
    if (menu?.trigger === event.currentTarget && menu.workspace?.id === workspace?.id && menu.collectionId === collectionId) { close(); return }
    const box = event.currentTarget.getBoundingClientRect()
    openAt({ workspace, collectionId, x: box.left, y: box.bottom + 4, trigger: event.currentTarget })
  }
  const hover = (session: SessionInfo, event: SyntheticEvent<HTMLElement>) => {
    if (menu) return
    clearTimer(); setHovered(null)
    const box = event.currentTarget.getBoundingClientRect()
    timer.current = setTimeout(() => setHovered({ session, x: box.right + 8, y: box.top }), 450)
  }
  const showWorkspaceCard = (workspace: Workspace | null, event: SyntheticEvent<HTMLElement>, collectionId?: string, side: 'above' | 'below' | 'beside' = 'above', delayed = false) => {
    const collection = collections.entries.find((entry) => entry.id === collectionId || !collectionId && entry.workspaceIds.includes(workspace?.id ?? ''))
    if (!collection) return
    clearTimer(); setMenu(null)
    const rect = event.currentTarget.getBoundingClientRect()
    const position = { collectionId: collection.id, x: Math.max(8, Math.min(side === 'beside' ? rect.right + 8 : rect.left, window.innerWidth - 274)), ...(side === 'above' ? { bottom: window.innerHeight - rect.top + 8 } : { y: Math.max(40, Math.min(side === 'beside' ? rect.top : rect.bottom + 8, window.innerHeight - 180)) }) }
    if (delayed) { setHovered(null); timer.current = setTimeout(() => setHovered(position), 450) }
    else setHovered(position)
  }
  const hoverWorkspace = (workspace: Workspace | null, event: SyntheticEvent<HTMLElement>, collectionId?: string) => { if (!menu) showWorkspaceCard(workspace, event, collectionId, 'beside', true) }
  useEffect(() => {
    let current = true
    setRecording(null)
    if (menu?.sessionId && window.workbench?.getProviderResponseRecording) {
      void window.workbench.getProviderResponseRecording({ sessionId: menu.sessionId }).then(state => { if (current) setRecording(state) }, () => { if (current) ui.notify(uiText('无法读取原始响应记录状态。'), 'error') })
    }
    return () => { current = false }
  }, [menu?.sessionId])
  // Only query the menu's target. A delayed response must never follow the user to a different chat.
  useEffect(() => {
    let current = true
    setMediaGrants(undefined)
    if (menu && session?.id && window.workbench?.imageTransferPermissions) {
      void window.workbench.imageTransferPermissions({ action: 'list', sessionId: session.id }).then(
        grants => { if (current && grants.length) setMediaGrants({ menu, grants }) },
        () => { if (current) ui.notify(t('image.transfer.failed'), 'error') },
      )
    }
    return () => { current = false }
  }, [menu, session?.id])
  useEffect(() => {
    const context = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return
      const row = event.target.closest<HTMLElement>('[data-sess-id]')
      if (row?.dataset.sessId) { event.preventDefault(); openAt({ sessionId: row.dataset.sessId, x: event.clientX, y: event.clientY, trigger: row.querySelector<HTMLElement>('.hbs-sidebar-row-main') ?? row }); return }
      const workspaceRow = event.target.closest<HTMLElement>('[data-ws-id]')
      const collection = collections.entries.find((entry) => entry.id === workspaceRow?.dataset.wsId)
      if (collection) { event.preventDefault(); openAt({ workspace: collection.roots[0] ?? null, collectionId: collection.explicit ? collection.id : undefined, x: event.clientX, y: event.clientY, trigger: workspaceRow?.querySelector<HTMLElement>('.hbs-sidebar-row-main') ?? workspaceRow ?? undefined }) }
    }
    document.addEventListener('contextmenu', context)
    return () => { document.removeEventListener('contextmenu', context); clearTimer() }
  }, [collections.entries])
  useEffect(() => {
    if (!menu && !hovered) return
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); close(true) } }
    const outside = (event: MouseEvent) => { if (event.target instanceof Element && !menu?.trigger?.contains(event.target) && !event.target.closest('[data-screen-label="会话菜单"], [data-screen-label="会话悬停卡"], [data-screen-label="工作区悬停卡"]')) close() }
    document.addEventListener('keydown', key); document.addEventListener('mousedown', outside, true)
    const blur = () => close()
    window.addEventListener('blur', blur)
    return () => { document.removeEventListener('keydown', key); document.removeEventListener('mousedown', outside, true); window.removeEventListener('blur', blur) }
  }, [hovered, menu])
  useEffect(() => {
    const row = menu?.trigger?.closest<HTMLElement>('.hbs-sidebar-row')
    if (!row) return
    row.dataset.menuOpen = 'true'
    return () => { delete row.dataset.menuOpen }
  }, [menu])
  const exportMarkdown = async (sessionId: string, file = false) => {
    const { createConversationExportMarkdownFormatter } = await import('@/features/chat/history/conversationExport')
    const formatter = createConversationExportMarkdownFormatter({ t, exportedAt: new Date() })
    const pages: ReturnType<typeof formatter.formatPage>[] = []
    let beforeMessageId: string | undefined, revision: number | undefined
    while (true) {
      const page = await window.workbench.loadMessagePage({
        sessionId,
        ...(beforeMessageId ? { beforeMessageId } : {}),
        ...(revision !== undefined ? { expectedHistoryRevision: revision } : {}),
        ...(typeof window.workbench.readToolResultText === 'function' ? { deferLargeToolResults: true } : {}),
      })
      if (revision !== undefined && page.historyRevision !== revision) throw new Error(uiText("会话历史已变化，请重新复制。"))
      revision = page.historyRevision
      if (page.messages.length > 0) pages.push(formatter.formatPage(page.messages))
      if (!page.hasMore) break
      const next = page.messages[0]?.id
      if (!next || next === beforeMessageId) throw new Error(uiText("会话历史分页未能继续。"))
      beforeMessageId = next
    }
    const content = formatter.build([...pages].reverse()).content
    if (file) {
      const result = await window.workbench.saveConversationExport({ content, defaultBaseName: useWorkbenchStore.getState().sessions.find((entry) => entry.id === sessionId)?.title, extension: 'md' })
      if (!result.ok && !result.canceled) throw new Error(result.error ?? uiText('导出失败'))
    } else await navigator.clipboard.writeText(content)
  }
  const item = (label: string, operation: () => Promise<unknown> | void, Icon: LucideIcon = MoreHorizontal, danger = false): SidebarMenuEntry => ({ label: uiText(label), icon: <Icon />, danger, action: () => { void run(async () => operation()) } })
  const submenu = (label: string, children: SidebarMenuEntry[], Icon: LucideIcon): SidebarMenuEntry => ({ label: uiText(label), icon: <Icon />, children })
  const separator: SidebarMenuEntry = { separator: true }
  const collection = collections.entries.find(entry => entry.id === menu?.collectionId || !menu?.collectionId && entry.workspaceIds.includes(menu?.workspace?.baseWorkspaceId ?? menu?.workspace?.id ?? ''))
  const projectKey = collection ? `project:${collection.id}` : ''
  const belongsToProject = (entry: SessionInfo, id: string) => isUserFacingSession(entry) && (entry.workspaceCollectionId ? entry.workspaceCollectionId === id : collections.entries.find(candidate => candidate.roots.some(root => normalizeWorkspacePath(root.path) === normalizeWorkspacePath(getSessionWorkspacePath(entry))))?.id === id)
  const roots = menu?.workspace?.kind === 'worktree' ? [menu.workspace, ...(collection?.roots.filter(root => root.path !== menu.workspace?.path) ?? [])] : collection?.roots ?? (menu?.workspace ? [menu.workspace] : [])
  const directoryAction = (label: string, action: (workspace: Workspace) => Promise<unknown>, Icon: LucideIcon, allAction?: SidebarMenuEntry): SidebarMenuEntry => roots.length === 1
    ? item(label, () => action(roots[0]), Icon)
    : { ...submenu(label, [...roots.map(root => ({ ...item('', () => action(root), Folder), label: roots.filter(other => other.name === root.name).length > 1 ? root.path : root.name, title: root.path })), ...(allAction ? [separator, allAction] : [])], Icon), disabled: roots.length === 0 }
  const openDirectory = async (workspace: Workspace) => {
    const result = await window.workbench.openPathInSystem({ folderPath: workspace.path, relativePath: '.', ...(workspace.kind === 'worktree' && workspace.sessionId ? { context: { sessionId: workspace.sessionId } } : {}) })
    if (!result.ok) throw new Error(result.message ?? uiText('打开目录失败'))
  }
  const archiveProject = async () => {
    if (!collection) return
    const targets = useWorkbenchStore.getState().sessions.filter(entry => belongsToProject(entry, collection.id) && !isSessionArchived(entry))
    if (!targets.length || !await ui.confirm({ title: uiText('归档此工作区的对话'), body: uiText('将归档「{{name}}」绑定的 {{count}} 个未归档对话（包括置顶对话）。可在归档列表中恢复。', { name: collection.name, count: targets.length }), label: uiText('归档') })) return
    const { failures } = await useWorkbenchStore.getState().changeSessionArchives({
      operation: 'archive', entries: targets.map(entry => ({ sessionId: entry.id })),
    })
    if (failures.length) {
      const titles = new Map(targets.map(entry => [entry.id, entry.title]))
      throw new Error(uiText('部分对话未能归档：{{errors}}', { errors: failures.map(failure => `${titles.get(failure.sessionId)} (${failure.message})`).join(' · ') }))
    }
  }
  const forkSession = async (target: SessionInfo, intoWorktree: boolean) => {
    const state = useWorkbenchStore.getState()
    const preferences = Object.fromEntries(
      Object.entries(target.metadata ?? {}).filter(
        ([key]) => key.startsWith('preferred') || key === 'workContext' || key === 'agentConfig' || key === 'extensionAssistantApp' || key === 'workspaceSlot',
      ),
    )
    const cloned = await state.cloneMessagesToBranch(target.id, {
      title: formatForkSessionTitle(target.title, uiText('会话'), (baseTitle) => uiText('{{title}} · 分叉', { title: baseTitle })),
      backendType: target.backendType,
      model: target.model,
      parentSessionId: target.id,
      metadata: {
        ...preferences,
        parentSessionId: target.id,
        preferredUseWorktree: intoWorktree,
        ...(intoWorktree ? { preferredExecEnvironment: 'local' } : {}),
      },
    })
    const branchId = cloned.session.id
    const targetRoute = resolveSessionChatRoute(cloned.session, extensions, safeMode)
    const activation = await actions.activate({ sessionId: branchId })
    if (activation.ok) {
      navigate(targetRoute, targetRoute === '/' ? { state: { hbsSessionId: branchId } } : undefined)
      if (!cloned.rendererHydrated) ui.notify(uiText('分叉已保存，列表仍在同步。'), 'warning')
    }
    if (intoWorktree) {
      await ensureSessionWorkspace(branchId, { announce: true })
    }
    if (!activation.ok && activation.error.code !== 'cancelled') {
      throw new Error(activation.error.message)
    }
  }
  const forkMenu = (target: SessionInfo): SidebarMenuEntry => {
    const hasMessages = liveMessageCount > 0
    const baseWorkspace = resolveSessionBaseWorkspace(target, workspaces)
      ?? (target.id === currentSessionId ? currentWorkspace : null)
    const canForkWorktree = hasMessages && Boolean(baseWorkspace?.path && baseWorkspace.isGitRepo === true)
    const emptyHint = uiText('当前会话暂无消息可分叉')
    return {
      ...submenu('分叉', [
        {
          ...item('创建聊天分支', () => forkSession(target, false), Monitor),
          disabled: !hasMessages,
          title: !hasMessages ? emptyHint : undefined,
        },
        {
          ...item('在新工作树中创建聊天分支', () => forkSession(target, true), GitBranch),
          disabled: !canForkWorktree,
          title: !hasMessages
            ? emptyHint
            : !canForkWorktree
              ? uiText('请先将会话绑定到本地 Git 仓库后再创建工作树分支')
              : undefined,
        },
      ], GitFork),
      disabled: !hasMessages,
      title: !hasMessages ? emptyHint : undefined,
    }
  }
  const items: SidebarMenuEntry[] = session ? [
    item('重命名', async () => { const result = await actions.activate({ sessionId: session.id }); if (result.ok) { navigate('/'); syncRename({ sessionId: session.id, value: session.title }) } else if (result.error.code !== 'cancelled') throw new Error(result.error.message) }, Pencil),
    item(session.pinned ? '取消置顶' : '置顶', () => management.togglePin(`session:${session.id}`), session.pinned ? PinOff : Pin),
    forkMenu(session),
    ...(!isSessionArchived(session) && (!session.sessionKind || session.sessionKind === 'conversation') && typeof window.workbench?.reviewPredictionLearning === 'function'
      ? [item('预测与压缩', () => setProfileTarget(session), Settings2)] : []),
    ...(mediaGrants && mediaGrants.menu === menu
      ? [item(t('image.transfer.manage'), () => setMediaTarget({ sessionId: session.id, title: session.title, grants: mediaGrants.grants }), ShieldCheck)] : []),
    submenu('复制', [item('复制为 Markdown', () => exportMarkdown(session.id), FileText), item('复制链接', () => navigator.clipboard.writeText(formatHongbaoshuAddress({ kind: 'session', sessionId: session.id })), Link), item('复制会话 ID', () => navigator.clipboard.writeText(session.id), Copy), ...(session.workspacePath ? [item('复制工作目录', () => navigator.clipboard.writeText(session.workspacePath!), Folder)] : [])], Copy),
    item('导出为 Markdown 文件', () => exportMarkdown(session.id, true), Download),
    ...(recording?.sessionId === session.id && (recording.supported || recording.enabled) ? [submenu('原始响应记录', [
      item(recording.enabled ? '停止记录 Gemini 原始响应' : '开启 Gemini 原始响应记录', async () => {
        const state = await window.workbench.setProviderResponseRecording({ sessionId: session.id, enabled: !recording.enabled })
        setRecording(state)
        ui.notify(uiText(state.enabled ? '已开启：从下一次 API 请求开始记录，仅保存在本机。' : '已停止原始响应记录，已有文件保留。'))
      }, FileText),
      item('打开原始响应记录目录', () => window.workbench.openProviderResponseRecordings({ sessionId: session.id }), Folder),
      ...(recording.lastError ? [item('响应记录失败，查看原因', () => ui.notify(recording.lastError!, 'error'), MoreHorizontal, true)] : []),
    ], FileText)] : []),
    separator,
    item(isSessionArchived(session) ? '取消归档' : '归档', () => isSessionArchived(session) ? useWorkbenchStore.getState().unarchiveSession(session.id) : useWorkbenchStore.getState().archiveSession(session.id), isSessionArchived(session) ? ArchiveRestore : Archive),
    ...(isSessionArchived(session) ? [item('永久删除', async () => {
      if (!await ui.confirm({ title: uiText('永久删除'), body: uiText('「{{name}}」将被永久删除，无法再恢复。', { name: session.title }), label: uiText('永久删除') })) return
      await useWorkbenchStore.getState().removeSession(session.id)
      await window.workbench.trashDeletePermanent({ itemId: session.id, kind: 'session' })
    }, Trash2, true)] : []),
  ] : collection || menu?.workspace ? [
    ...(collection ? [item(collection.pinned ? '取消置顶' : '置顶', () => management.togglePin(projectKey), collection.pinned ? PinOff : Pin)] : []),
    directoryAction('在资源管理器中打开', openDirectory, Folder),
    directoryAction('复制路径', workspace => navigator.clipboard.writeText(workspace.path), Copy, item('复制全部路径', () => navigator.clipboard.writeText(roots.map(root => root.path).join('\n')), Copy)),
    item('编辑工作区…', () => collections.open(menu?.collectionId ?? menu?.workspace?.baseWorkspaceId ?? menu?.workspace?.id, menu?.workspace?.kind === 'worktree' && menu.workspace.sessionId ? { memorySessionId: menu.workspace.sessionId } : undefined), Settings2),
    ...(collection ? [
      item('归档此工作区的对话…', archiveProject, Archive),
      separator,
      item('删除工作区', async () => {
        if (collections.remove) {
          await collections.remove(collection.id)
        } else {
          for (const workspaceId of collection.workspaceIds) {
            await removeWorkspaceAcrossSurfaces(workspaceId, { persistSessionPreference: false })
          }
        }
      }, Trash2, true),
    ] : []),
  ] : []
  const commitRename = () => {
    const value = renameRef.current
    if (!value || pending.current) return
    const trimmed = value.value.trim()
    if (!trimmed) {
      syncRename(null)
      return
    }
    if (!value.sessionId) {
      if (isDraftSessionTitle(trimmed, uiText('新对话'))) {
        syncRename(null)
        return
      }
      void run(async () => {
        const createdId = await ensureMainConversationDraft(uiText)
        await useWorkbenchStore.getState().renameSession(createdId, trimmed)
        syncRename(null)
      })
      return
    }
    const existing = useWorkbenchStore.getState().sessions.find((entry) => entry.id === value.sessionId)
    if (existing && existing.title.trim() === trimmed) {
      syncRename(null)
      return
    }
    void run(async () => {
      await useWorkbenchStore.getState().renameSession(value.sessionId, trimmed)
      syncRename(null)
    })
  }
  const hoveredSession = hovered?.session
  const hoveredCollection = collections.entries.find((entry) => entry.id === hovered?.collectionId)
  const collectionSessions = hoveredCollection ? sessions.filter(entry => belongsToProject(entry, hoveredCollection.id)).length : 0
  const overlay = createPortal(<>
    {mediaTarget && <Suspense fallback={null}>
      <ImageTransferPermissions key={mediaTarget.sessionId} {...mediaTarget} close={() => setMediaTarget(undefined)} />
    </Suspense>}
    {profileTarget && <ScopedPredictionSettings kind="session" name={profileTarget.title} sessionId={profileTarget.id}
      workspacePath={profileTarget.workspacePath} onClose={() => setProfileTarget(undefined)} />}
    {menu && <SidebarItemMenu key={`${menu.sessionId ?? menu.collectionId ?? menu.workspace?.id}:${menu.x}:${menu.y}`} items={items} x={menu.x} y={menu.y} label={uiText(session ? '会话操作' : '工作区操作')} onClose={() => close(true)} onRootClose={() => close(true)} />}

    {hovered && hoveredSession && !menu && <SessionHoverTemplate values={{ sessCardLeft: `${Math.max(8, Math.min(hovered.x, window.innerWidth - 282))}px`, sessCardTop: `${Math.max(40, Math.min(hovered.y ?? 40, window.innerHeight - 130))}px`, sessCardTitle: hoveredSession.title, sessCardTime: new Date(hoveredSession.lastMessageAt ?? hoveredSession.updatedAt).toLocaleString(locale), sessCardWs: hoveredSession.workspacePath ?? uiText('未绑定工作区'), sessCardBranch: '', sessCardPinTitle: uiText(hoveredSession.pinned ? '取消置顶' : '置顶'), sessCardPinColor: hoveredSession.pinned ? 'var(--accent)' : 'var(--text-faint)', sessCardPin: () => { void run(() => useWorkbenchStore.getState().setSessionPinned(hoveredSession.id, !hoveredSession.pinned)) }, sessCardArchive: () => { void run(() => useWorkbenchStore.getState().archiveSession(hoveredSession.id)) }, sessCardHold: clearTimer, sessCardLeave: hoverLeave }} />}
    {hovered && hoveredCollection && !menu && <WorkspaceHoverTemplate values={{ wsCardName: hoveredCollection.name, wsCardSess: uiText('{{count}} 个会话', { count: collectionSessions }), wsCardPaths: hoveredCollection.roots.map((root) => ({ p: root.path })), wsCardLeft: `${hovered.x}px`, wsCardTop: hovered.y === undefined ? 'auto' : `${hovered.y}px`, wsCardBottom: hovered.bottom === undefined ? 'auto' : `${hovered.bottom}px`, wsCardHold: clearTimer, wsCardLeave: hoverLeave, wsCardPinTitle: uiText(hoveredCollection.pinned ? '取消置顶' : '置顶此工作区'), wsCardPinColor: hoveredCollection.pinned ? 'var(--accent)' : 'var(--text-faint)', wsCardPin: () => { clearTimer(); void collections.togglePin(hoveredCollection.id).catch((error) => ui.notify(String(error), 'error')) }, wsCardEdit: () => { close(); collections.open(hoveredCollection) } }} />}
  </>, document.body)
  return { open, openWorkspace, showWorkspaceCard, hover, hoverWorkspace, hoverLeave, overlay, rename, setRename: syncRename, startRename, updateRename, cancelRename, commitRename }
}
