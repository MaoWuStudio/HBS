// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { initialState, useWorkbenchStore, type Workspace } from '@/store'
import { formatForkSessionTitle } from './forkSessionTitle'
import { orderSessionBranchRows } from './orderSessionBranches'
import { isSessionArchived, isSessionArchiveExcluded, normalizePositiveTimestamp } from './sessionArchive'
import { deriveSessionDomainObjects } from './sessionDomainObjects'
import { pageSessionGroupRows, SESSION_GROUP_BASE_ROWS } from './sessionGroupPaging'
import { deriveResultSessionObjects } from './sessionObjects'
import { getSessionWorkspacePath, isUserFacingSession } from './sessionVisibility'
import { ensureActiveSessionWorkspace, ensureSessionWorkspace } from './sessionWorkspace'
import { canUseSessionWorktree, resolveActiveSessionBaseWorkspace, resolveActiveSessionExecutionWorkspace } from './sessionWorkspaceSelectors'

describe('formatForkSessionTitle', () => {
  const zhBranch = (base: string) => `${base} · 分叉`
  const enBranch = (base: string) => `${base} · Branch`

  it('appends single branch suffix on first fork and falls back when title is empty', () => {
    expect(formatForkSessionTitle('凡人修仙传设定集', '会话', zhBranch)).toBe('凡人修仙传设定集 · 分叉')
    expect(formatForkSessionTitle('', '会话', zhBranch)).toBe('会话 · 分叉')
    expect(formatForkSessionTitle(undefined, 'Chat', enBranch)).toBe('Chat · Branch')
  })

  it('increments a numeric counter instead of stacking repeated branch suffixes', () => {
    const fork1 = formatForkSessionTitle('凡人修仙传设定集', '会话', zhBranch)
    const fork2 = formatForkSessionTitle(fork1, '会话', zhBranch)
    const fork3 = formatForkSessionTitle(fork2, '会话', zhBranch)
    expect(fork1).toBe('凡人修仙传设定集 · 分叉')
    expect(fork2).toBe('凡人修仙传设定集 · 分叉 2')
    expect(fork3).toBe('凡人修仙传设定集 · 分叉 3')
  })

  it('collapses legacy stacked branch suffixes cleanly on the next fork', () => {
    expect(formatForkSessionTitle('凡人修仙传设定集 · 分叉 · 分叉 · 分叉', '会话', zhBranch)).toBe('凡人修仙传设定集 · 分叉 4')
    expect(formatForkSessionTitle('Project Plan · Branch · Branch', 'Chat', enBranch)).toBe('Project Plan · Branch 3')
  })
})

describe('session archive and visibility compatibility projection', () => {
  function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
    return { id: 'session-1', title: 'Session 1', createdAt: 1, updatedAt: 1, messageCount: 0, ...overrides }
  }

  it('preserves top-level and legacy metadata archive timestamps', () => {
    expect(isSessionArchived(session())).toBe(false)
    expect(isSessionArchived(session({ archivedAt: 0 }))).toBe(true)
    expect(isSessionArchived(session({ metadata: { archivedAt: 42 } }))).toBe(true)
    expect(isSessionArchived(session({ metadata: { archivedAt: '42' } }))).toBe(true)
    expect(isSessionArchived(session({ metadata: { archivedAt: 0 } }))).toBe(false)
  })

  it('preserves legacy archive exclusion and timestamp normalization', () => {
    expect(isSessionArchiveExcluded(session({ archiveExcluded: true }))).toBe(true)
    expect(isSessionArchiveExcluded(session({ metadata: { archiveExcluded: true } }))).toBe(true)
    expect(normalizePositiveTimestamp('12')).toBe(12)
    expect(normalizePositiveTimestamp('invalid')).toBeUndefined()
  })

  it('keeps internal sessions hidden without their full metadata document', () => {
    expect(isUserFacingSession(session({ sessionKind: 'local_tool' }))).toBe(false)
    expect(isUserFacingSession(session({ sessionKind: 'selection_ai' }))).toBe(false)
    expect(isUserFacingSession(session({ sessionKind: 'ephemeral' }))).toBe(false)
    expect(isUserFacingSession(session({ sessionKind: 'conversation' }))).toBe(true)
  })

  it('keeps workspace grouping available from the compact path', () => {
    expect(getSessionWorkspacePath(session({ workspacePath: 'D:/workspace/a' }))).toBe('D:/workspace/a')
  })
})

describe('session group paging', () => {
  const session = (id: string, updatedAt: number, extra: Partial<SessionInfo> = {}): SessionInfo => ({ id, title: id, createdAt: 1, updatedAt, messageCount: 1, ...extra })
  const ids = (rows: ReturnType<typeof pageSessionGroupRows>) => rows.rows.map((row) => row.session.id)
  const plain = (count: number) => orderSessionBranchRows(Array.from({ length: count }, (_, index) => session(`s-${index}`, 100 - index)))

  it('opens five rows and reports what is left in capped steps', () => {
    const page = pageSessionGroupRows(plain(20), { shown: SESSION_GROUP_BASE_ROWS })
    expect(ids(page)).toEqual(['s-0', 's-1', 's-2', 's-3', 's-4'])
    expect(page).toMatchObject({ hiddenCount: 15, nextStep: 10, canCollapse: false })
    expect(pageSessionGroupRows(plain(20), { shown: 15 })).toMatchObject({ hiddenCount: 5, nextStep: 5, canCollapse: true })
  })

  it('has nothing to reveal or collapse once a group fits', () => {
    expect(pageSessionGroupRows(plain(3), { shown: SESSION_GROUP_BASE_ROWS })).toMatchObject({ hiddenCount: 0, nextStep: 0, canCollapse: false })
  })

  it('counts a session and its side sessions as one row of the budget', () => {
    const rows = orderSessionBranchRows([
      session('a', 100), session('a-side', 99, { parentSessionId: 'a' }), session('a-side-2', 98, { parentSessionId: 'a' }),
      session('b', 90), session('c', 80), session('d', 70), session('e', 60),
    ])
    expect(ids(pageSessionGroupRows(rows, { shown: SESSION_GROUP_BASE_ROWS }))).toEqual(['a', 'a-side', 'a-side-2', 'b', 'c', 'd', 'e'])
  })

  it('never folds away the session you are currently in, or its side sessions', () => {
    const rows = orderSessionBranchRows([
      ...Array.from({ length: 8 }, (_, index) => session(`s-${index}`, 100 - index)),
      session('old', 1), session('old-side', 0, { parentSessionId: 'old' }),
    ])
    expect(ids(pageSessionGroupRows(rows, { shown: SESSION_GROUP_BASE_ROWS }))).not.toContain('old')
    expect(ids(pageSessionGroupRows(rows, { shown: SESSION_GROUP_BASE_ROWS, activeSessionId: 'old' }))).toEqual(['s-0', 's-1', 's-2', 's-3', 's-4', 'old', 'old-side'])
    expect(ids(pageSessionGroupRows(rows, { shown: SESSION_GROUP_BASE_ROWS, activeSessionId: 'old-side' }))).toContain('old')
  })

  it('marks an explicitly pinned branch as its own top-level row', () => {
    const rows = orderSessionBranchRows([session('source', 100), session('branch', 1, { pinned: true, parentSessionId: 'source' })])
    expect(rows.map((row) => [row.session.id, row.isBranch])).toEqual([['branch', false], ['source', false]])
  })
})

describe('deriveResultSessionObjects', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('parses each structured tool result only once across its projections', () => {
    const parseSpy = vi.spyOn(JSON, 'parse')
    const results = deriveResultSessionObjects([{
      id: 'assistant-1', role: 'assistant', content: '', timestamp: 1,
      toolCalls: [{ id: 'tool-1', name: 'read_file', arguments: {}, status: 'completed', result: JSON.stringify({ data: { path: 'notes.md', start_line: 3, end_line: 4 } }) }],
    }])
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(results).toHaveLength(1)
    expect(results[0]?.path).toBe('notes.md')
    expect(results[0]?.startLine).toBe(3)
    expect(results[0]?.endLine).toBe(4)
  })

  it('reuses the parsed result across domain objects, evidence, and lifecycle indexing', () => {
    const parseSpy = vi.spyOn(JSON, 'parse')
    const domain = deriveSessionDomainObjects({
      messages: [{
        id: 'assistant-1', role: 'assistant', content: '', timestamp: 1,
        toolCalls: [{ id: 'tool-1', name: 'read_file', arguments: {}, status: 'completed', result: '{"data":{"path":"notes.md","start_line":3,"end_line":4}}' }],
      }],
      commandEvents: [],
    })
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(domain.tasks[0]?.path).toBe('notes.md')
    expect(domain.evidence.some((item) => item.path === 'notes.md')).toBe(true)
  })

  it('keeps structured parsing linear across many task groups', () => {
    const parseSpy = vi.spyOn(JSON, 'parse')
    const messages = Array.from({ length: 40 }, (_, index) => ({
      id: `assistant-${index}`, role: 'assistant' as const, content: '', timestamp: index + 1,
      toolCalls: [{ id: `tool-${index}`, name: 'read_file', arguments: {}, status: 'completed' as const, result: `{"data":{"path":"notes-${index}.md"}}` }],
    }))
    const domain = deriveSessionDomainObjects({ messages, commandEvents: [] })
    expect(parseSpy).toHaveBeenCalledTimes(messages.length)
    expect(domain.tasks).toHaveLength(20)
  })
})

describe('session worktree admission and selector rendering', () => {
  const baseWorkspace = { id: 'workspace-1', name: 'Workspace', path: 'D:\\workspace', branch: 'main' }
  const session: SessionInfo = {
    id: 'session-1', title: 'Session', createdAt: 1, updatedAt: 1, messageCount: 0,
    metadata: { preferredWorkspaceId: 'workspace-chat', preferredWorkspacePath: 'D:\\workspace\\chat' },
  }
  const chatWorkspace: Workspace = { id: 'workspace-chat', name: 'Chat workspace', path: 'D:\\workspace\\chat', branch: 'main', isGitRepo: true }
  const browsingWorkspace: Workspace = { id: 'workspace-browsing', name: 'Browsing workspace', path: 'D:\\workspace\\browsing', branch: 'main', isGitRepo: false }
  const sessionWorktree: Workspace = {
    ...chatWorkspace, id: 'worktree-session-1', path: 'D:\\worktrees\\session-1', branch: 'hongbaoshu/session-1',
    kind: 'worktree', baseWorkspaceId: chatWorkspace.id, basePath: chatWorkspace.path, sessionId: session.id,
  }

  afterEach(() => {
    useWorkbenchStore.getState().reset()
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
  })

  it('prepares a non-active side worktree from its own binding while keeping the selected conversation and workspace untouched', async () => {
    const side = { ...session, metadata: { ...session.metadata, preferredUseWorktree: true, preferredExecEnvironment: 'local' } }
    const ensureSessionWorktree = vi.fn().mockResolvedValue({ created: true, workspace: sessionWorktree })
    vi.stubGlobal('window', { workbench: { ensureSessionWorktree } })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main-session', sessions: [side], currentWorkspace: browsingWorkspace, workspaces: [chatWorkspace, browsingWorkspace], useWorktree: false, execEnvironment: 'remote' })
    await expect(ensureSessionWorkspace(side.id, { requireHostBinding: true })).resolves.toEqual(sessionWorktree)
    expect(ensureSessionWorktree).toHaveBeenCalledExactlyOnceWith({ sessionId: side.id, folderPath: chatWorkspace.path, workspaceId: chatWorkspace.id })
    expect(useWorkbenchStore.getState().sessionWorktrees[side.id]).toEqual(sessionWorktree)
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main-session')
    expect(useWorkbenchStore.getState().currentWorkspace).toBe(browsingWorkspace)
  })

  it('does not treat an unknown Git status as permission to create a worktree', async () => {
    const ensureSessionWorktree = vi.fn()
    vi.stubGlobal('window', { workbench: { ensureSessionWorktree } })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'session-1', currentWorkspace: baseWorkspace, workspaces: [baseWorkspace], useWorktree: true, execEnvironment: 'local' })
    expect(canUseSessionWorktree(useWorkbenchStore.getState())).toBe(false)
    await expect(ensureActiveSessionWorkspace()).resolves.toBe(baseWorkspace)
    expect(ensureSessionWorktree).not.toHaveBeenCalled()
  })

  it('creates a session worktree only after Main has confirmed the workspace is Git', async () => {
    const gitWorkspace = { ...baseWorkspace, isGitRepo: true }
    const createdWorktree = { ...gitWorkspace, id: 'worktree-1', path: 'D:\\worktrees\\session-1', kind: 'worktree' as const, baseWorkspaceId: gitWorkspace.id, basePath: gitWorkspace.path, sessionId: 'session-1' }
    const ensureSessionWorktree = vi.fn().mockResolvedValue({ created: true, workspace: createdWorktree })
    vi.stubGlobal('window', { workbench: { ensureSessionWorktree } })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'session-1', currentWorkspace: gitWorkspace, workspaces: [gitWorkspace], useWorktree: true, execEnvironment: 'local' })
    expect(canUseSessionWorktree(useWorkbenchStore.getState())).toBe(true)
    await expect(ensureActiveSessionWorkspace()).resolves.toEqual(createdWorktree)
    expect(ensureSessionWorktree).toHaveBeenCalledWith({ folderPath: gitWorkspace.path, sessionId: 'session-1', workspaceId: gitWorkspace.id })
    expect(useWorkbenchStore.getState().sessionWorktrees['session-1']).toEqual(createdWorktree)
  })

  it('keeps browsing workspace B separate while provisioning session workspace A', async () => {
    const ensureSessionWorktree = vi.fn().mockResolvedValue({ created: true, workspace: sessionWorktree })
    vi.stubGlobal('window', { workbench: { ensureSessionWorktree } })
    useWorkbenchStore.setState({ ...initialState, sessions: [session], currentSessionId: session.id, currentWorkspace: browsingWorkspace, workspaces: [chatWorkspace, browsingWorkspace], useWorktree: true, execEnvironment: 'local' })
    const state = useWorkbenchStore.getState()
    expect(state.currentWorkspace).toBe(browsingWorkspace)
    expect(resolveActiveSessionBaseWorkspace(state)).toBe(chatWorkspace)
    expect(canUseSessionWorktree(state)).toBe(true)
    await expect(ensureActiveSessionWorkspace()).resolves.toEqual(sessionWorktree)
    expect(ensureSessionWorktree).toHaveBeenCalledWith({ folderPath: chatWorkspace.path, sessionId: session.id, workspaceId: chatWorkspace.id })
    expect(useWorkbenchStore.getState().currentWorkspace).toBe(browsingWorkspace)
  })

  it('uses a matching cached worktree only while the local worktree preference is enabled', () => {
    useWorkbenchStore.setState({ ...initialState, sessions: [session], currentSessionId: session.id, currentWorkspace: browsingWorkspace, workspaces: [chatWorkspace, browsingWorkspace], sessionWorktrees: { [session.id]: sessionWorktree }, useWorktree: true, execEnvironment: 'local' })
    expect(resolveActiveSessionExecutionWorkspace(useWorkbenchStore.getState())).toBe(sessionWorktree)
    useWorkbenchStore.setState({ useWorktree: false })
    expect(resolveActiveSessionExecutionWorkspace(useWorkbenchStore.getState())).toBe(chatWorkspace)
    expect(useWorkbenchStore.getState().sessionWorktrees[session.id]).toBe(sessionWorktree)
    useWorkbenchStore.setState({ useWorktree: true })
    expect(resolveActiveSessionExecutionWorkspace(useWorkbenchStore.getState())).toBe(sessionWorktree)
  })

  it('rejects a stale cached worktree from browsing workspace B and reprovisions from session workspace A', async () => {
    const staleWorktree: Workspace = { ...sessionWorktree, id: 'worktree-stale', path: 'D:\\worktrees\\stale', baseWorkspaceId: browsingWorkspace.id, basePath: browsingWorkspace.path }
    const ensureSessionWorktree = vi.fn().mockResolvedValue({ created: false, workspace: sessionWorktree })
    vi.stubGlobal('window', { workbench: { ensureSessionWorktree } })
    useWorkbenchStore.setState({ ...initialState, sessions: [session], currentSessionId: session.id, currentWorkspace: browsingWorkspace, workspaces: [chatWorkspace, browsingWorkspace], sessionWorktrees: { [session.id]: staleWorktree }, useWorktree: true, execEnvironment: 'local' })
    expect(resolveActiveSessionExecutionWorkspace(useWorkbenchStore.getState())).toBe(chatWorkspace)
    await expect(ensureActiveSessionWorkspace()).resolves.toBe(sessionWorktree)
    expect(ensureSessionWorktree).toHaveBeenCalledWith({ folderPath: chatWorkspace.path, sessionId: session.id, workspaceId: chatWorkspace.id })
    expect(useWorkbenchStore.getState().sessionWorktrees[session.id]).toBe(sessionWorktree)
  })

  it('does not cache a worktree that Main returns for a different base workspace', async () => {
    const mismatchedWorktree: Workspace = { ...sessionWorktree, baseWorkspaceId: browsingWorkspace.id, basePath: browsingWorkspace.path }
    const ensureSessionWorktree = vi.fn().mockResolvedValue({ created: true, workspace: mismatchedWorktree })
    vi.stubGlobal('window', { workbench: { ensureSessionWorktree } })
    useWorkbenchStore.setState({ ...initialState, sessions: [session], currentSessionId: session.id, currentWorkspace: browsingWorkspace, workspaces: [chatWorkspace, browsingWorkspace], useWorktree: true, execEnvironment: 'local' })
    await expect(ensureActiveSessionWorkspace()).rejects.toThrow('基础工作区与当前会话绑定不一致')
    expect(useWorkbenchStore.getState().sessionWorktrees[session.id]).toBeUndefined()
  })

  it.each([true, false])('renders an unregistered session workspace and switches without a snapshot loop (metadata: %s)', async withMetadata => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const oldSession: SessionInfo = {
      id: 'old', title: 'Existing chat', createdAt: 1, updatedAt: 1, messageCount: 3,
      ...(withMetadata ? { metadata: { preferredWorkspacePath: 'F:/not-registered' } } : { workspacePath: 'F:/not-registered' }),
    }
    useWorkbenchStore.setState({ ...initialState, currentSessionId: oldSession.id, sessions: [oldSession], workspaces: [] })
    const container = document.createElement('div'); document.body.append(container)
    const root = createRoot(container)
    function Probe() { const workspace = useWorkbenchStore(resolveActiveSessionExecutionWorkspace); return <output>{workspace?.path ?? 'new chat'}</output> }
    try {
      await act(async () => root.render(<Probe />))
      expect(container.textContent).toBe('F:/not-registered')
      await act(async () => useWorkbenchStore.setState({ connectionStatus: 'connected' }))
      expect(container.textContent).toBe('F:/not-registered')
      const registered: Workspace = { id: 'registered', name: 'Registered', path: 'F:/not-registered', branch: 'main', isGitRepo: true }
      await act(async () => useWorkbenchStore.setState({ workspaces: [registered] }))
      expect(resolveActiveSessionExecutionWorkspace(useWorkbenchStore.getState())).toBe(registered)
      await act(async () => useWorkbenchStore.setState({ currentSessionId: null, currentWorkspace: null }))
      expect(container.textContent).toBe('new chat')
    } finally { await act(async () => root.unmount()); container.remove() }
  })
})
