// SPDX-License-Identifier: MPL-2.0
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type RefObject, type SyntheticEvent } from 'react'
import { hasDroppedFiles, useGlobalDragReset } from '@/lib/useGlobalDragReset'
import { Archive, ArchiveRestore, ChevronRight, Folder, FolderOpen, MoreHorizontal, PencilLine, Plus, Search, SquarePen } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import { resolveActiveHostChatAssistant } from '@/features/extensions/extensionAssistantChatRoute'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { useWorkbenchStore, type Workspace } from '@/store'
import { pageSessionGroupRows, SESSION_GROUP_BASE_ROWS } from '@/features/sessions/sessionGroupPaging'
import { selectWorkspaceAcrossSurfaces } from '@/features/workspace/workspaceSurfaceSync'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { usePrototypeUi } from './PrototypeUi'
import { useWorkspaceCollections } from './WorkspaceCollections'
import { SessionActivityIndicator, useSidebarTurnActivity } from './SessionActivityIndicator'
import { useActiveComposerDraftSessionIds } from '@/features/chat/composer/composerDraftPersistence'
import { type SidebarItem, type SidebarProject, type SidebarSection } from './sidebarModel'
import { updateSidebarOrganization, useSidebarOrganization } from './sidebarOrganization'
import { SidebarIconButton, SidebarSettings } from './SidebarControls'
import { useSidebarManagement, useSidebarReveal, type SidebarDestination } from './useSidebarManagement'
import './SidebarMotion.css'
import './PrototypeSidebar.css'

export interface PrototypeSidebarLayout {
  width: number
  collapsed: boolean
  peek: boolean
  side?: 'left' | 'right'
  hold: () => void
  release: () => void
}
export function prototypeSidebarLayoutValues(layout: PrototypeSidebarLayout) {
  const peek = layout.collapsed && layout.peek
  const peekInset = layout.side === 'right' ? '36px 46px 0 auto' : '36px auto 0 46px'
  return {
    sbPos: peek ? 'fixed' : 'relative', sbInset: peek ? peekInset : 'auto', sbZ: peek ? 65 : 'auto',
    sbBg: peek ? 'var(--surface-elevated)' : 'transparent', sbShadow: peek ? 'var(--shadow-float)' : 'none',
    sbPeek: peek, sbHidden: layout.collapsed && !peek, peekHold: layout.hold, peekRelease: layout.release,
    chatSidebarWidth: layout.collapsed ? '0px' : `${layout.width}px`, sidebarWidth: layout.collapsed ? '0px' : `${layout.width - 4}px`, sbInnerWidth: `${layout.width}px`, sbInnerWidth2: `${layout.width - 4}px`,
  }
}

type DropTarget = SidebarDestination

interface SessionRowActions {
  prefetch: (id: string) => void
  activate: (id: string) => void
  archive: (id: string) => void
  menu: (id: string, event: SyntheticEvent<HTMLElement>) => void
  hover: (session: SessionInfo, event: SyntheticEvent<HTMLElement>) => void
  leave?: () => void
  dragStart: (key: string, event: DragEvent<HTMLElement>) => void
  dragEnd: () => void
  dragOver: (event: DragEvent<HTMLElement>, key: string, container: string) => void
  drop: (event: DragEvent<HTMLElement>) => void
}

const SessionRow = memo(function SessionRow({ session, container, isBranch, selected, dragging, dropMark, archived, draft, turn, actions }: {
  session: SessionInfo
  container: string
  isBranch: boolean
  selected: boolean
  dragging: boolean
  dropMark?: 'before' | 'after'
  archived: boolean
  draft: boolean
  turn?: ReturnType<typeof useSidebarTurnActivity>[string]
  actions: RefObject<SessionRowActions>
}) {
  const text = usePrototypeText()
  const key = `session:${session.id}`
  return <div className="hbs-sidebar-row hbs-sidebar-session" data-sess-id={session.id} data-sess-side={isBranch || undefined} data-selected={selected || undefined} data-dragging={dragging || undefined} data-drop={dropMark} draggable
    onDragStart={event => actions.current.dragStart(key, event)} onDragEnd={() => actions.current.dragEnd()} onDragOver={event => actions.current.dragOver(event, key, container)} onDrop={event => actions.current.drop(event)}
    onMouseEnter={event => actions.current.hover(session, event)} onMouseLeave={() => actions.current.leave?.()}>
    <button type="button" className="hbs-sidebar-row-main" aria-current={selected ? 'page' : undefined} onPointerDown={() => actions.current.prefetch(session.id)} onClick={() => actions.current.activate(session.id)} onKeyDown={event => {
      if (event.key === 'F10' && event.shiftKey || event.key === 'ContextMenu') { event.preventDefault(); actions.current.menu(session.id, event) }
    }}>
      <SessionActivityIndicator sessionId={session.id} turn={turn} pinned={Boolean(session.pinned)} /><span className="hbs-sidebar-label">{session.title}</span>{draft && <span className="hbs-session-draft" data-has-draft="true" role="img" aria-label={text('有未发送草稿')} title={text('有未发送草稿')}><PencilLine className="hbs-session-draft-icon" aria-hidden="true" /></span>}
    </button>
    <div className="hbs-sidebar-actions" onMouseEnter={() => actions.current.leave?.()}>
      <button type="button" className="hbs-sidebar-icon" aria-label={text('会话操作')} data-hbs-tooltip={text('会话操作')} onClick={event => actions.current.menu(session.id, event)}><MoreHorizontal /></button>
      <SidebarIconButton label={text(archived ? '取消归档' : '归档')} onClick={() => actions.current.archive(session.id)}>{archived ? <ArchiveRestore /> : <Archive />}</SidebarIconButton>
    </div>
  </div>
})

interface SidebarProps {
  layout: PrototypeSidebarLayout
  visible: boolean
  openSessionMenu: (sessionId: string, event: SyntheticEvent<HTMLElement>) => void
  openWorkspaceMenu: (workspace: Workspace | null, event: SyntheticEvent<HTMLElement>, collectionId?: string) => void
  openSearch?: () => void
  searchOpen?: boolean
  searchShortcut?: string
  sessionHover?: (session: SessionInfo, event: SyntheticEvent<HTMLElement>) => void
  workspaceHover?: (workspace: Workspace | null, event: SyntheticEvent<HTMLElement>, collectionId?: string) => void
  hoverLeave?: () => void
}

// Router context updates bypass memo. Keep them outside the session grouping and row paging tree.
export const PrototypeSidebar = memo(function PrototypeSidebar(props: SidebarProps) {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const { layout, visible } = props
  const layoutValues = prototypeSidebarLayoutValues(layout)
  const sessions = useWorkbenchStore(state => visible ? state.sessions : undefined)
  const currentSessionId = useWorkbenchStore(state => visible ? state.currentSessionId : null)
  // Continue recording background completions while the parked tree keeps its previous rows.
  const turnActivity = useSidebarTurnActivity()
  const draftSessions = useActiveComposerDraftSessionIds()
  return <div data-screen-label="会话侧栏" data-surface="chat-sidebar" className="hbs-sidebar-motion" data-closed={layoutValues.sbHidden || undefined} inert={!visible || layoutValues.sbHidden} aria-hidden={!visible || layoutValues.sbHidden || undefined} onMouseEnter={layout.hold} onMouseLeave={layout.release} style={{ position: visible ? 'relative' : 'fixed', display: 'block', visibility: visible ? undefined : 'hidden', contentVisibility: visible ? undefined : 'hidden', flex: 'none', width: layoutValues.chatSidebarWidth, overflow: layoutValues.sbPeek ? 'visible' : 'hidden' }}>
    <SidebarBody {...props} pathname={pathname} navigate={navigate} sessions={sessions}
      currentSessionId={currentSessionId} turnActivity={turnActivity} draftSessions={draftSessions} />
  </div>
})

const SidebarBody = memo(function SidebarBody({ layout, sessions, currentSessionId, turnActivity, draftSessions, openSessionMenu, openWorkspaceMenu, openSearch, searchOpen, searchShortcut, sessionHover, workspaceHover, hoverLeave, pathname, navigate }: SidebarProps & {
  pathname: string
  navigate: ReturnType<typeof useNavigate>
  sessions?: readonly SessionInfo[]
  currentSessionId: string | null
  turnActivity: ReturnType<typeof useSidebarTurnActivity>
  draftSessions: ReadonlySet<string>
}) {
  const text = usePrototypeText(), ui = usePrototypeUi(), collections = useWorkspaceCollections()
  const actions = useHbsSessionActions(), preferences = useSidebarOrganization()
  const { extensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const activeAssistant = resolveActiveHostChatAssistant(pathname, extensions, safeMode)
  const chatTargetPath = activeAssistant?.path ?? '/'
  const [activatingId, setActivatingId] = useState<string | null>(null)
  const [archived, setArchived] = useState(false)
  const [shown, setShown] = useState<ReadonlyMap<string, number>>(new Map())
  const [dragged, setDragged] = useState<string | null>(null)
  const [target, setTarget] = useState<DropTarget | null>(null)
  const [externalDropActive, setExternalDropActive] = useState(false)
  const clearExternalDrop = useCallback(() => setExternalDropActive(false), [])
  useGlobalDragReset(externalDropActive, clearExternalDrop)
  const [revealKey, setRevealKey] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const scroll = useRef<HTMLDivElement>(null), velocity = useRef(0), activation = useRef(0)
  const { model, move, locate, itemsIn } = useSidebarManagement(pathname, sessions, archived)
  useSidebarReveal(setRevealKey, setAnnouncement)
  useEffect(() => { setActivatingId(null) }, [currentSessionId])
  const selectedSessionId = activatingId ?? currentSessionId
  const closed = new Set(preferences.collapsed)
  const layoutValues = prototypeSidebarLayoutValues(layout)
  const attempt = async (operation: () => Promise<unknown> | void) => {
    try { await operation() } catch (error) { ui.notify(error instanceof Error ? text(error.message) : String(error), 'error') }
  }
  const toggleClosed = (id: string) => { void attempt(() => updateSidebarOrganization(current => ({ ...current, collapsed: current.collapsed.includes(id) ? current.collapsed.filter(key => key !== id) : [...current.collapsed, id] }))) }
  const prefetchSession = (sessionId: string) => {
    if (sessionId === currentSessionId) return
    const workbench = window.workbench as Partial<typeof window.workbench> | undefined
    if (workbench?.loadMessagePage) {
      void import('@/features/sessions/sessionMessagePageRequests').then(({ loadRendererMessagePageCoalesced }) =>
        loadRendererMessagePageCoalesced(window.workbench, { sessionId, limit: 64 }),
      ).catch(() => {})
    }
    if (workbench?.loadSessionNavigationOutline) {
      void import('@/features/chat/history/sessionNavigationOutlineStore').then(({ loadSessionNavigationOutlineCoalesced, readCachedSessionNavigationOutline }) => {
        const history = useWorkbenchStore.getState().messageHistoryBySession[sessionId]
        const cached = readCachedSessionNavigationOutline(sessionId)
        if (history && cached && cached.historyRevision === history.historyRevision && (!history.hasMore || cached.turns.length > 0)) return
        return loadSessionNavigationOutlineCoalesced(window.workbench, sessionId)
      }).catch(() => {})
    }
  }
  const activate = async (sessionId: string) => {
    const request = ++activation.current
    if (sessionId !== currentSessionId) setActivatingId(sessionId)
    try {
      const result = await actions.activate({ sessionId })
      if (request !== activation.current) return
      setActivatingId(null)
      if (result.ok) navigate(chatTargetPath, chatTargetPath === '/' ? { state: { hbsSessionId: sessionId } } : undefined)
      else if (result.error.code !== 'cancelled') ui.notify(result.error.message, 'error')
    } catch (failure) {
      if (request === activation.current) {
        setActivatingId(null)
        ui.notify(String(failure), 'error')
      }
    }
  }
  const create = async (workspace?: Workspace | null, collectionId?: string) => {
    const state = useWorkbenchStore.getState()
    await attempt(async () => {
      if (workspace !== undefined) {
        const result = await selectWorkspaceAcrossSurfaces(workspace, { persistSessionPreference: false, beforeCommit: () => state.beginDraftSession({ preserveActiveView: true }) })
        if (!result.committed) return
        useWorkbenchStore.getState().setPreferredWorkspaceCollectionId(collectionId ?? null)
      } else if (!await state.beginDraftSession({ preserveActiveView: true })) return
      navigate(chatTargetPath)
    })
  }
  useEffect(() => {
    if (!revealKey) return
    const container = locate(revealKey)
    const section = model.sections.find(entry => entry.items.some(item => item.key === container))
    const ancestors = [container, ...(section ? [section.id] : [])]
    if (preferences.collapsed.some(id => ancestors.includes(id))) {
      void attempt(() => updateSidebarOrganization(current => ({ ...current, collapsed: current.collapsed.filter(id => !ancestors.includes(id)) })))
      return
    }
    const row = [...scroll.current?.querySelectorAll<HTMLElement>('[data-sess-id], [data-ws-id]') ?? []]
      .find(element => `session:${element.dataset.sessId}` === revealKey || `project:${element.dataset.wsId}` === revealKey)
    if (row) {
      row.querySelector<HTMLButtonElement>('.hbs-sidebar-row-main')?.focus({ preventScroll: true })
      row.scrollIntoView?.({ block: 'nearest' })
      setRevealKey(null)
    } else {
      const count = itemsIn(container).length
      if (count > (shown.get(container) ?? SESSION_GROUP_BASE_ROWS)) setShown(current => new Map(current).set(container, count))
      else setRevealKey(null)
    }
  }, [model, revealKey, preferences.collapsed, shown])
  const stopDrag = () => { setDragged(null); setTarget(null); velocity.current = 0 }
  const dragStart = (key: string, event: DragEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest('.hbs-sidebar-actions')) { event.preventDefault(); return }
    event.stopPropagation(); hoverLeave?.()
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('application/x-hbs-sidebar-item', key)
    setDragged(key)
  }
  const accept = (event: DragEvent<HTMLElement>, destination: DropTarget) => {
    if (!dragged) return
    if (dragged === destination.beside || dragged === destination.container
      || dragged.startsWith('project:') && (destination.container.startsWith('project:') || destination.container === 'recent')) {
      event.stopPropagation(); setTarget(null); velocity.current = 0; event.dataTransfer.dropEffect = 'none'; return
    }
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move'
    setTarget(current => current?.container === destination.container && current.beside === destination.beside && current.after === destination.after ? current : destination)
    const bounds = scroll.current?.getBoundingClientRect()
    if (bounds) velocity.current = event.clientY < bounds.top + 36 ? -8 : event.clientY > bounds.bottom - 36 ? 8 : 0
  }
  const overRow = (event: DragEvent<HTMLElement>, key: string, container: string, project = false) => {
    const bounds = event.currentTarget.getBoundingClientRect(), ratio = (event.clientY - bounds.top) / Math.max(1, bounds.height)
    if (project && dragged?.startsWith('session:') && ratio > .24 && ratio < .76) accept(event, { container: key })
    else accept(event, { container, beside: key, after: ratio >= .5 })
  }
  const drop = (event: DragEvent<HTMLElement>) => {
    if (!dragged) return
    event.preventDefault(); event.stopPropagation()
    if (dragged && target && event.dataTransfer.getData('application/x-hbs-sidebar-item') === dragged) void move(dragged, target)
    stopDrag()
  }
  useEffect(() => {
    if (!dragged) return
    let frame: number
    const tick = () => { if (scroll.current) scroll.current.scrollTop += velocity.current; frame = requestAnimationFrame(tick) }
    frame = requestAnimationFrame(tick)
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') stopDrag() }
    window.addEventListener('keydown', key); window.addEventListener('blur', stopDrag)
    return () => { cancelAnimationFrame(frame); window.removeEventListener('keydown', key); window.removeEventListener('blur', stopDrag) }
  }, [dragged])
  useEffect(() => {
    if (!target || target.beside || !preferences.collapsed.includes(target.container)) return
    const timer = setTimeout(() => { void attempt(() => updateSidebarOrganization(current => ({ ...current, collapsed: current.collapsed.filter(key => key !== target.container) }))) }, 650)
    return () => clearTimeout(timer)
  }, [target, preferences.collapsed])
  const dropMark = (key: string) => target?.beside === key ? target.after ? 'after' : 'before' : undefined
  const actionsForRows: SessionRowActions = {
    prefetch: prefetchSession, activate, menu: openSessionMenu, leave: hoverLeave,
    hover: (session, event) => { if (!dragged) sessionHover?.(session, event) },
    archive: id => void attempt(() => archived ? useWorkbenchStore.getState().unarchiveSession(id) : useWorkbenchStore.getState().archiveSession(id)),
    dragStart, dragEnd: stopDrag, dragOver: overRow, drop,
  }
  const rowActions = useRef(actionsForRows)
  useLayoutEffect(() => { rowActions.current = actionsForRows })
  const renderSession = (item: Extract<SidebarItem, { kind: 'session' }>, container: string) => {
    const { session, isBranch } = item.row
    return <SessionRow key={item.key} session={session} container={container} isBranch={isBranch} selected={session.id === selectedSessionId} dragging={dragged === item.key}
      dropMark={dropMark(item.key)} archived={archived} draft={draftSessions.has(session.id)} turn={turnActivity[session.id]} actions={rowActions} />
  }
  const renderMore = (id: string, hidden: number, next: number) => hidden > 0 && <button type="button" className="hbs-sidebar-more" onClick={() => setShown(current => new Map(current).set(id, (current.get(id) ?? SESSION_GROUP_BASE_ROWS) + next))}>{text('展开显示')}</button>
  const renderProject = (project: SidebarProject, container: string) => {
    const open = !closed.has(project.key)
    const page = pageSessionGroupRows(project.rows, { shown: shown.get(project.key) ?? SESSION_GROUP_BASE_ROWS, activeSessionId: selectedSessionId })
    return <div className="hbs-sidebar-project" key={project.key} data-project-block={project.id} data-drop={target?.container === project.key && !target.beside ? 'inside' : dropMark(project.key)} onDragOver={event => accept(event, { container: project.key })} onDrop={drop}>
      <div className="hbs-sidebar-row hbs-sidebar-project-row" data-ws-id={project.id} data-dragging={dragged === project.key || undefined} draggable onDragStart={event => dragStart(project.key, event)} onDragEnd={stopDrag} onDragOver={event => overRow(event, project.key, container, true)} onMouseEnter={event => { if (!dragged) workspaceHover?.(project.workspace, event, project.collectionId) }} onMouseLeave={hoverLeave}>
        <button type="button" className="hbs-sidebar-row-main" aria-expanded={open} onClick={() => toggleClosed(project.key)} onKeyDown={event => { if (event.key === 'F10' && event.shiftKey || event.key === 'ContextMenu') { event.preventDefault(); openWorkspaceMenu(project.workspace, event, project.collectionId) } }}>
          <span className="hbs-sidebar-folder">{open ? <FolderOpen size={16} /> : <Folder size={16} />}</span><span className="hbs-sidebar-label">{project.name}</span>
        </button>
        <div className="hbs-sidebar-actions" onMouseEnter={hoverLeave}>
          <button type="button" className="hbs-sidebar-icon" aria-label={text('工作区操作')} data-hbs-tooltip={text('工作区操作')} onClick={event => openWorkspaceMenu(project.workspace, event, project.collectionId)}><MoreHorizontal /></button>
          <SidebarIconButton label={text('在此工作区新建对话')} onClick={() => { if (project.collectionId && !project.workspace) collections.open(project.collectionId); else void create(project.workspace, project.collectionId) }}><SquarePen /></SidebarIconButton>
        </div>
      </div>
      {open && <div className="hbs-sidebar-project-children">{page.rows.map(row => renderSession({ kind: 'session', key: `session:${row.session.id}`, row }, project.key))}{renderMore(project.key, page.hiddenCount, page.nextStep)}</div>}
    </div>
  }
  const openNewProject = () => collections.open(undefined, activeAssistant?.app.workspaceSlot ? { defaultSlots: [activeAssistant.app.workspaceSlot] } : undefined)
  const hasProjectsSection = model.sections.some(section => section.id === 'projects')
  const renderSection = (section: SidebarSection) => {
    if (!section.items.length && !section.custom && section.id !== 'projects' && !dragged) return null
    if (section.id === 'projects' && (preferences.view === 'combined' || archived) && !section.items.length) return null
    const open = !closed.has(section.id)
    const rows = section.items.filter((item): item is Extract<SidebarItem, { kind: 'session' }> => item.kind === 'session').map(item => item.row)
    const page = pageSessionGroupRows(rows, { shown: shown.get(section.id) ?? SESSION_GROUP_BASE_ROWS, activeSessionId: selectedSessionId })
    const displayed = new Set(page.rows.map(row => row.session.id))
    return <section key={section.id} className="hbs-sidebar-section" data-sidebar-section={section.id} data-drop={target?.container === section.id && !target.beside ? 'inside' : undefined} onDragOver={event => accept(event, { container: section.id })} onDrop={drop}>
      <div className="hbs-sidebar-section-heading">
        <button type="button" className="hbs-sidebar-section-toggle" aria-expanded={open} onClick={() => toggleClosed(section.id)}><span>{text(section.name)}</span><ChevronRight size={13} style={{ transform: open ? 'rotate(90deg)' : 'rotate(0deg)' }} /></button>
        {section.id === 'projects' && <SidebarIconButton label={text('新建工作区')} onClick={openNewProject}><Plus /></SidebarIconButton>}
      </div>
      {open && <div className="hbs-sidebar-section-items">{section.items.map(item => item.kind === 'project' ? renderProject(item, section.id) : displayed.has(item.row.session.id) ? renderSession(item, section.id) : null)}{renderMore(section.id, page.hiddenCount, page.nextStep)}</div>}
    </section>
  }
  return <nav aria-label={text('对话导航')} data-sidebar-archived={archived || undefined} className="hbs-chat-sidebar" style={{ position: layoutValues.sbPeek ? 'fixed' : 'relative', inset: layoutValues.sbInset, zIndex: layoutValues.sbPeek ? 65 : undefined, boxShadow: layoutValues.sbShadow, width: layout.width, height: layoutValues.sbPeek ? 'calc(100dvh - 44px)' : '100%', borderRadius: layoutValues.sbPeek ? 'var(--hbs-workspace-radius, 12px)' : undefined }}>
      <div className="hbs-sidebar-toolbar">
        <button type="button" className="hbs-sidebar-new" onClick={() => { void create() }}><SquarePen size={16} />{text('新对话')}</button>
        <div className="hbs-sidebar-toolbar-actions">
          <SidebarIconButton label={text(archived ? '返回对话' : '归档')} pressed={archived} onClick={() => { setArchived(!archived); stopDrag() }}><Archive /></SidebarIconButton>
          <SidebarSettings onNewProject={hasProjectsSection ? openNewProject : undefined} />
          <SidebarIconButton label={text('搜索')} shortcut={searchShortcut} pressed={searchOpen} onClick={() => openSearch?.()}><Search /></SidebarIconButton>
        </div>
      </div>
      <div ref={scroll} className="hbs-sidebar-scroll" onDragOver={event => {
        if (dragged || !hasDroppedFiles(event.dataTransfer)) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        setExternalDropActive(true)
      }} onDrop={event => {
        setExternalDropActive(false)
        if (dragged) return
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (!files.length || !window.workbench.registerDroppedWorkspace) return
        event.preventDefault()
        event.stopPropagation()
        void attempt(async () => {
          let lastRegistered: Workspace | null = null
          for (const file of files) {
            const registered = await window.workbench.registerDroppedWorkspace!(file)
            if (!registered) continue
            const state = useWorkbenchStore.getState()
            const exists = state.workspaces.some(item => item.id === registered.id)
            const nextWorkspace: Workspace = {
              ...(state.workspaces.find(item => item.id === registered.id) ?? {}),
              ...registered,
            }
            state.setWorkspaces(
              exists
                ? state.workspaces.map(item => item.id === registered.id ? nextWorkspace : item)
                : [...state.workspaces, nextWorkspace],
            )
            lastRegistered = nextWorkspace
          }
          if (!lastRegistered) {
            ui.notify(text('请拖入文件夹以注册并打开工作区。'), 'error')
            return
          }
          await create(lastRegistered)
        })
      }} onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setTarget(null)
          setExternalDropActive(false)
          velocity.current = 0
        }
      }}>
        {model.sections.map(renderSection)}
        {archived && !model.sections.some(section => section.items.length) && <div className="hbs-sidebar-empty">{text('暂无已归档对话')}</div>}
      </div>
      {externalDropActive && (
        <div
          data-hbs-sidebar-dropzone="1"
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: '42px 6px 6px',
            zIndex: 12,
            pointerEvents: 'none',
            borderRadius: '10px',
            border: '1.5px dashed var(--accent)',
            background: 'color-mix(in srgb, color-mix(in srgb, var(--surface-1) 90%, var(--accent) 10%) 86%, transparent)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '12px',
            textAlign: 'center',
            color: 'var(--accent)',
            fontSize: '12.5px',
            fontWeight: 500,
          }}
        >
          {text('松开文件夹以打开工作区')}
        </div>
      )}
      <span className="hbs-sidebar-sr" role="status" aria-live="polite">{announcement}</span>
  </nav>
}, (_previous, next) => !next.visible)
