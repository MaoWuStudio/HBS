// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeContextLedger } from '@shared/runtime/runtimeContextLedger'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import {
  beginStudioProjectDraft,
  enterStudioProject,
  getStudioProjectState,
  openStudioSurface,
  resetStudioProjectStateForTests,
  selectStudioProjectSession,
} from '@/features/extensions/studioProjectSessionState'
import { I18nProvider } from '@/i18n/I18nProvider'
import * as compaction from '@/features/chat/context/manualContextCompaction'
import { initialState, useWorkbenchStore } from '@/store'
import type { ResolvedWorkspaceCollection } from '../shell/WorkspaceCollections'
import type { WorkbenchSurfaceTemplateValues } from '../templates/WorkbenchSurfaceTemplate'

const fixture = vi.hoisted(() => ({
  entries: [] as ResolvedWorkspaceCollection[],
  openMemory: vi.fn(async () => {}),
  overrideLedger: false,
  ledger: null as RuntimeContextLedger | null,
  readLedgerIds: [] as string[],
  overrideOriginal: false,
  readOriginal: vi.fn(async (..._args: unknown[]) => ({
    sourceKind: 'retained-project-memory',
    title: 'MEMORY.md',
    content: 'ORIGINAL REQUEST MEMORY',
    format: 'text',
  })),
  agentTasksBySession: {} as Record<string, Array<{
    id: string
    rootSessionId: string
    parentSessionId: string
    childSessionId: string
    title: string
    status?: string
    model?: string
    prompt?: string
    revision?: number
    executions: Array<{ id: string; status: 'running' | 'completed' | 'failed' | 'queued' | 'cancelled' | 'interrupted' }>
  }>>,
}))

vi.mock('@/features/chat/context/runtimeContextLedgerRead', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/chat/context/runtimeContextLedgerRead')>()
  return {
    ...actual,
    readSessionContextDrawerRuntimeLedger: async (args: { sessionId: string }) => {
      if (fixture.overrideLedger) {
        fixture.readLedgerIds.push(args.sessionId)
        return fixture.ledger
      }
      return actual.readSessionContextDrawerRuntimeLedger(args as never)
    },
  }
})

vi.mock('@/features/chat/context/readRuntimeContextOriginal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/chat/context/readRuntimeContextOriginal')>()
  return {
    ...actual,
    readFullRuntimeContextOriginal: (...args: Parameters<typeof actual.readFullRuntimeContextOriginal>) =>
      fixture.overrideOriginal ? fixture.readOriginal(...args) : actual.readFullRuntimeContextOriginal(...args),
  }
})

vi.mock('../shell/WorkspaceCollections', () => ({
  useWorkspaceCollections: () => ({ entries: fixture.entries, openMemory: fixture.openMemory }),
  useWorkspaceCollectionsOptional: () => ({ entries: fixture.entries, openMemory: fixture.openMemory }),
}))

vi.mock('../chat/PrototypeMessageStream', () => ({
  PrototypeMessageStream: ({ messages }: { messages?: readonly { id: string; content: string }[] }) => (
    <div data-testid="range-stream">{(messages ?? []).map((msg) => <div key={msg.id}>{msg.content}</div>)}</div>
  ),
}))

vi.mock('../content/PrototypeCodeBlock', () => ({
  PrototypeCodeBlock: ({ text }: { text: string }) => <pre data-testid="subview-code">{text}</pre>,
}))

vi.mock('@/components/content/MarkdownContent', () => ({
  MarkdownContent: ({ text }: { text: string }) => <div data-testid="subview-markdown">{text}</div>,
}))

vi.mock('@/features/agent/useAgentTasks', () => ({
  useAgentTasks: (sessionId: string | null | undefined, enabled = true) => ({
    tasks: enabled && sessionId ? (fixture.agentTasksBySession[sessionId] ?? []) : [],
    loading: false,
    available: true,
    error: null,
    version: 1,
    refresh: vi.fn(async () => {}),
  }),
  requestAgentTask: vi.fn(async () => ({ ok: true, detail: { messages: [], hasMore: false } })),
}))

vi.mock('@/features/workbench/nativeSurfaceVisibility', () => ({ useNativeSurfaceOverlay: () => {} }))

vi.mock('../templates/ConfigurationTemplate', () => ({
  ConfigurationTemplate: ({ values, slots }: { values: { v: { edCrumb: string } }; slots: { EditorDocument: () => import('react').ReactNode } }) => (
    <div role="dialog">{values.v.edCrumb}<slots.EditorDocument /></div>
  ),
}))

vi.mock('../templates/WorkbenchSurfaceTemplate', () => ({
  WorkbenchSurfaceTemplate: ({ values }: { values: WorkbenchSurfaceTemplateValues }) => (
    <div>
      {values.entries?.map((group, index) => (
        <section key={index}>
          <h3>{group.name}</h3>
          <div>{group.sub}</div>
          {group.kids?.map((item, child) => (
            <div key={child}>
              {item.name}
              {item.peek && <button type="button" onClick={item.peek}>{item.peekLabel ?? '查看原文'}</button>}
            </div>
          ))}
        </section>
      ))}
    </div>
  ),
}))

import { ContextLineageHost } from './ContextLineageHost'
import * as ledgerAccounting from './contextLedgerAccounting'
import { WorkbenchLedgerSurface } from './WorkbenchLedgerSurface'

function createRichLedger(sessionId: string): RuntimeContextLedger {
  return {
    version: 1,
    detailLevel: 'full',
    generatedAt: '2026-12-06T00:00:00.000Z',
    session: { id: sessionId, title: '长会话测试', messageCount: 4598 },
    workspace: {
      path: 'E:/novel',
      folders: [
        {
          path: 'E:/novel', name: 'novel',
          instructions: { present: true, fileName: 'AGENTS.md', mode: 'inline', totalLines: 30, estimatedTokens: 900, budgetTokens: 10_000, excerpt: '保持设定一致', content: '# 设定规范\n保持人物设定一致。' },
        },
        { path: 'D:/tavern', name: 'tavern', instructions: { present: false, estimatedTokens: 0, budgetTokens: 10_000 } },
      ],
    },
    route: { backendType: 'native_agent', apiProvider: 'google', model: 'default::sonnet' },
    contextPolicy: { profileId: 'default', profileName: '默认', scope: 'profile', globalTokenBudget: 996_100, activeSources: [], sources: [], updatedAt: null },
    stats: { estimatedTotalTokens: 576_100, contextScopeTokens: 800, promptAppendTokens: 3_000, promptBlockTokens: 5_900, documentTokens: 0, historyTokens: 11_800, historyMessages: 4598 },
    prompt: {
      profileId: 'default', profileName: '默认', libraryAccessEnabled: true,
      resolvedPromptModuleIds: [], unresolvedPromptModuleIds: [], disabledPromptModuleIds: [],
      hashes: null, blocks: [], chatDispatchSystemPromptMirror: null, providerTurnSettlementProjection: null,
    },
    documents: { manifestPath: null, pinned: [], excluded: [] },
    plan: { includedInContextScope: false, assignedPlanId: null, assignedStepId: null, sessionPlan: null, globalPlan: null, scope: null },
    tools: {
      requestSnapshot: null, allowedTools: [],
      compiledSurface: { schemaVersion: '1', source: 'runtime-context-ledger', toolsSourceEnabled: true, visible: 0, executable: 0, visibleToolNames: [], executableToolNames: [] },
      commandSurface: null, toolScopes: [], mcpServers: [],
      capabilitySummary: { total: 0, availability: { ready: 0, unavailable: 0 }, risk: {} },
      capabilities: [], channels: [],
    },
    lineage: { parentSessionId: 'root-main', branchedFromMessageId: 'msg-1200', branchBoundarySequence: 1200 },
    compaction: {
      checkpoints: [
        {
          id: 'cp-1', ordinal: 0, createdAt: '2026-12-05T10:00:00.000Z', trigger: 'automatic', sourceProjection: 'full',
          summary: '## 第一阶段摘要\n已建立核心设定。', summaryTokens: 3_200, startSequence: 1, endSequence: 1200,
          visibleMessageCount: 380, firstVisibleMessageId: 'msg-1', lastVisibleMessageId: 'msg-1200',
          estimatedTokensBefore: 640_000, estimatedTokensAfter: 18_000, inherited: true,
        },
        {
          id: 'cp-2', ordinal: 1, createdAt: '2026-12-06T08:00:00.000Z', trigger: 'manual', sourceProjection: 'full',
          summary: '## 第二阶段摘要\n完成了全卷资产对齐。', summaryTokens: 4_800, startSequence: 1201, endSequence: 4450,
          visibleMessageCount: 920, firstVisibleMessageId: 'msg-1201', lastVisibleMessageId: 'msg-4450',
          estimatedTokensBefore: 720_000, estimatedTokensAfter: 24_000, inherited: false,
        },
      ],
      activeWindow: {
        afterSequence: 4450, visibleMessageCount: 148, firstVisibleMessageId: 'msg-4451', lastVisibleMessageId: 'msg-4598',
        conversationTokens: 38_000, toolResultTokens: 210_000, activeSummaryTokens: 4_800,
        providerAnchorTokens: 576_100, contextWindowTokens: 996_100,
        activeToolCalls: [{ messageId: 'msg-4590', callId: 'call-1', name: 'read', hasResult: true }],
      },
    },
  }
}

function makeGameCollection(path = 'E:/TestGame') {
  const root = { id: 'ws-game', name: '测试游戏项目', path, branch: 'main' }
  const collection: ResolvedWorkspaceCollection = {
    id: 'col-game', name: '测试游戏项目', workspaceIds: [root.id], roots: [root], explicit: true, slots: ['sample-workspace.authoring'],
  }
  return { root, collection }
}

describe('ContextLineageModal', () => {
  let host: HTMLDivElement
  let root: Root

  async function renderModal(onJumpToSession?: (sessionId: string) => void) {
    await act(async () => { root.render(<ContextLineageHost onJumpToSession={onJumpToSession} />) })
    await act(async () => { await vi.dynamicImportSettled() })
  }

  async function openModal() {
    await act(async () => { useWorkbenchStore.setState(state => ({ ledgerDialog: { ...state.ledgerDialog, open: true } })) })
    await act(async () => { await vi.dynamicImportSettled() })
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    fixture.overrideLedger = false
    fixture.overrideOriginal = false
    fixture.entries = []
    fixture.openMemory = vi.fn(async () => {})
    fixture.agentTasksBySession = {
      'child-branch': [{
        id: 'task-1', rootSessionId: 'child-branch', parentSessionId: 'child-branch', childSessionId: 'subagent-1',
        title: '索引校验子任务', status: 'completed', model: 'default::sonnet', executions: [{ id: 'exec-1', status: 'completed' }],
      }],
    }
    resetStudioProjectStateForTests()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: 'child-branch',
      sessions: [
        { id: 'root-main', title: '主干源会话', createdAt: 1, updatedAt: 2, messageCount: 1200 },
        { id: 'child-branch', title: '长会话分叉 11', parentSessionId: 'root-main', createdAt: 3, updatedAt: 4, messageCount: 4598 },
        { id: 'side-1', title: '侧边核对', createdAt: 5, updatedAt: 6, messageCount: 12 },
      ],
      messages: [],
      messagesBySession: {},
      workbenchPanel: { ...initialState.workbenchPanel, open: true, sessionId: 'side-1', tabs: ['session'], activeSurface: 'session' },
      ledgerDialog: { open: true, scope: 'chat', collectionId: null, sessionId: null, primarySessionId: null, sideSessionId: null, primaryKindLabel: null },
    })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    useWorkbenchStore.getState().closeLedgerDialog()
    useWorkbenchStore.setState({ ...initialState })
    vi.unstubAllGlobals()
  })

  it('only accounts for visible history and preserves the active tab across close and reopen', async () => {
    const account = vi.spyOn(ledgerAccounting, 'computeAuthoritativeLedgerBreakdown')
    const getRuntimeContextLedger = vi.fn(async ({ sessionId }: { sessionId: string }) => createRichLedger(sessionId))
    vi.stubGlobal('workbench', { getRuntimeContextLedger })
    const { closeLedgerDialog } = useWorkbenchStore.getState()
    try {
      closeLedgerDialog()
      await renderModal()
      expect(account).not.toHaveBeenCalled()
      await openModal()
      expect(account).toHaveBeenCalled()
      const timeline = () => document.querySelectorAll<HTMLButtonElement>('.hbs-ctx-tab')[1]!
      await act(async () => { timeline().click() })
      await act(async () => { closeLedgerDialog() })
      account.mockClear()
      const messages = [{ id: 'stream', role: 'assistant' as const, content: '新回复', timestamp: 1 }]
      await act(async () => { useWorkbenchStore.setState(state => ({ messages, sessions: [...state.sessions] })) })
      expect(account).not.toHaveBeenCalled()
      expect(getRuntimeContextLedger).toHaveBeenCalledOnce()
      await openModal()
      expect(account).toHaveBeenCalledWith(expect.objectContaining({ messages }))
      expect(timeline().getAttribute('aria-selected')).toBe('true')
    } finally {
      account.mockRestore()
    }
  })

  it('keeps an in-flight manual compaction attached to its session across reopen', async () => {
    const getRuntimeContextLedger = vi.fn(async ({ sessionId }: { sessionId: string }) => createRichLedger(sessionId))
    vi.stubGlobal('workbench', { getRuntimeContextLedger })
    let finish!: () => void
    const compact = vi.spyOn(compaction, 'runManualContextCompaction').mockImplementationOnce(() =>
      new Promise(resolve => { finish = () => resolve({ status: 'compacted', sourceTokens: 100, replacementTokens: 20, savedTokens: 80 }) }))
    const button = () => document.querySelector<HTMLButtonElement>('.hbs-ctx-modal-actions .is-primary')!
    try {
      await renderModal()
      await act(async () => { button().click() })
      expect(compact).toHaveBeenCalledWith('child-branch')
      await act(async () => { useWorkbenchStore.getState().closeLedgerDialog() })
      await openModal()
      expect(button().disabled).toBe(true)
      getRuntimeContextLedger.mockClear()
      await act(async () => { finish() })
      expect(button().disabled).toBe(false)
      expect(getRuntimeContextLedger).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'child-branch' }))
    } finally {
      compact.mockRestore()
    }
  })

  it('switches between a local estimate and measured requests without confusing missing readings with zero', async () => {
    const previewInstructionPrediction = vi.fn(async () => ({
      target: 'local', mode: 'full', estimate: 111, sources: [], input: '', systemPrompt: '', reason: '',
      breakdown: { input: 111, reusable: 90, added: 21, basis: 'verified', reply: 6, instruction: 10, rules: 0, profile: 3, reference: 2, draft: 0 },
    }))
    const readPredictionLedger = vi.fn(async () => [
      { id: 'p1', kind: 'prediction', at: 4, input: 109, read: 0, write: 86, output: 11 },
      { id: 'p2', kind: 'prediction', at: 2, input: 505, read: null, write: null, output: 27 },
    ])
    vi.stubGlobal('workbench', { readPredictionLedger, previewInstructionPrediction,
      getRuntimeContextLedger: async ({ sessionId }: { sessionId: string }) => createRichLedger(sessionId) })
    await renderModal()
    const select = document.querySelector<HTMLSelectElement>('select.hbs-ctx-request')!
    const show = async (value: string) => {
      await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) })
      return document.querySelector('.hbs-ctx-summary-band')!.textContent
    }
    expect(previewInstructionPrediction).not.toHaveBeenCalled()
    expect(await show('next')).toContain('可复用前缀上限 90')
    expect(await show('p1')).toContain('未缓存输入 109')
    expect(await show('p2')).toContain('未缓存输入 —')
    expect(await show('')).toContain('上下文占用')
    expect(previewInstructionPrediction).toHaveBeenCalledOnce()
  })

  it('renders lineage tree, reconciles segmented bar width to total usage, shows multi-root workspace AGENTS.md, and explores compacted ranges on demand', async () => {
    const getRuntimeContextLedger = vi.fn(async ({ sessionId }: { sessionId: string }) => createRichLedger(sessionId))
    const loadMessagePage = vi.fn(async () => ({
      messages: [
        { id: 'msg-1', role: 'user', content: '第一轮历史消息', timestamp: 1, historySequence: 1 },
        { id: 'msg-2', role: 'assistant', content: '第一轮回复内容', timestamp: 2, historySequence: 2 },
        { id: 'msg-1201', role: 'user', content: '超出该区间的消息', timestamp: 3, historySequence: 1201 },
      ],
      hasMore: false, hasNewer: true, historyRevision: 10, firstHistorySequence: 1, lastHistorySequence: 1201,
    }))
    vi.stubGlobal('workbench', { getRuntimeContextLedger, loadMessagePage })

    await renderModal()

    const modal = document.querySelector('[data-context-lineage-modal="true"]')!
    expect(modal).not.toBeNull()
    expect(modal.textContent).toContain('主干源会话')
    expect(modal.textContent).toContain('长会话分叉 11')
    expect(modal.textContent).toContain('侧边核对')
    expect(modal.textContent).toContain('索引校验子任务')

    const segNodes = [...modal.querySelectorAll<HTMLElement>('[data-segment-id]')]
    const sumWidthPct = segNodes.reduce((sum, node) => sum + parseFloat(node.style.width || '0'), 0)
    expect(sumWidthPct).toBeGreaterThan(56)
    expect(sumWidthPct).toBeLessThan(60)

    expect(modal.textContent).toContain('已压缩 2 次')
    expect(modal.textContent).toContain('novel')
    expect(modal.textContent).toContain('AGENTS.md')
    expect(modal.textContent).toContain('tavern')

    const timelineTab = [...modal.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => el.textContent?.includes('压缩脉络与历史回溯'))!
    await act(async () => { timelineTab.click() })
    expect(modal.textContent).toContain('第 1 次压缩')
    expect(modal.textContent).toContain('继承自分叉前')
    expect(modal.textContent).toContain('第 2 次压缩')

    const inspectRangeBtn = [...modal.querySelectorAll<HTMLButtonElement>('[data-checkpoint-ordinal="0"] button')].find((el) => el.textContent?.includes('翻阅此区间对话'))!
    await act(async () => { inspectRangeBtn.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })

    expect(loadMessagePage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'child-branch', aroundMessageId: 'msg-1', limit: 50 }))
    const streamText = modal.querySelector('[data-testid="range-stream"]')?.textContent ?? ''
    expect(streamText).toContain('第一轮历史消息')
    expect(streamText).not.toContain('超出该区间的消息')
  })

  it('keeps deep linear ancestor chains unindented on the main spine while indenting off-trunk and child forks', async () => {
    const chainSessions = Array.from({ length: 10 }, (_, index) => {
      const num = index + 1
      return { id: `s${num}`, title: `主干节点 ${num}`, ...(num > 1 ? { parentSessionId: `s${num - 1}` } : {}), createdAt: num, updatedAt: num, messageCount: num * 100 }
    })
    useWorkbenchStore.setState({
      currentSessionId: 's10',
      sessions: [
        ...chainSessions,
        { id: 's5-branch', title: '中段旁支分叉', parentSessionId: 's5', createdAt: 50, updatedAt: 50, messageCount: 520 },
        { id: 's10-child', title: '主会话后续分叉', parentSessionId: 's10', createdAt: 100, updatedAt: 100, messageCount: 1020 },
      ],
      workbenchPanel: { ...useWorkbenchStore.getState().workbenchPanel, open: false, sessionId: null, tabs: [] },
      ledgerDialog: { open: true, scope: 'chat', collectionId: null, sessionId: null, primarySessionId: 's10', sideSessionId: null, primaryKindLabel: null },
    })
    vi.stubGlobal('workbench', { getRuntimeContextLedger: vi.fn(async ({ sessionId }: { sessionId: string }) => createRichLedger(sessionId)) })

    await renderModal()

    const modal = document.querySelector('[data-context-lineage-modal="true"]')!
    const options = [...modal.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    expect(options).toHaveLength(12)
    for (let num = 1; num <= 10; num += 1) {
      const node = options.find((el) => el.getAttribute('title') === `主干节点 ${num}`)!
      expect(node).toBeDefined()
      expect(node.getAttribute('data-indented')).toBeNull()
      expect(node.style.paddingLeft).toBe('')
    }
    const siblingFork = options.find((el) => el.getAttribute('title') === '中段旁支分叉')!
    expect(siblingFork.getAttribute('data-indented')).toBe('1')
    expect(siblingFork.style.paddingLeft).toBe('20px')
    const childFork = options.find((el) => el.getAttribute('title') === '主会话后续分叉')!
    expect(childFork.getAttribute('data-indented')).toBe('1')
    expect(childFork.style.paddingLeft).toBe('20px')
    expect(options.find((el) => el.getAttribute('title') === '主干节点 10')!.getAttribute('aria-selected')).toBe('true')
  })

  it('isolates an unsent Studio project draft from global Main Chat sessions and previews workspace context', async () => {
    const { root: gameRoot, collection: gameCollection } = makeGameCollection()
    fixture.entries = [gameCollection]
    useWorkbenchStore.setState({
      currentSessionId: 'fanren-10',
      sessions: [
        { id: 'fanren-10', title: '凡人修仙传 · 分叉 10', workspacePath: 'E:/novel', createdAt: 1, updatedAt: 2, messageCount: 1472 },
        { id: 'side-fanren', title: '凡人侧边核对', workspacePath: 'E:/novel', createdAt: 3, updatedAt: 4, messageCount: 24 },
      ],
      workbenchPanel: { ...useWorkbenchStore.getState().workbenchPanel, open: true, sessionId: 'side-fanren', tabs: ['session'], activeSurface: 'session' },
    })
    enterStudioProject({ extensionId: 'ext-workspace', slotId: 'sample-workspace.authoring', collectionId: 'col-game' })
    beginStudioProjectDraft('col-game')
    openStudioSurface('col-game', 'ledger', { project: gameCollection, primarySessionId: null })

    const getRuntimeContextLedger = vi.fn(async ({ sessionId }: { sessionId: string }) => createRichLedger(sessionId))
    const readWorkspaceContextSummary = vi.fn(async () => ({
      folders: [{
        key: gameRoot.id, workspaceId: gameRoot.id, workspacePath: gameRoot.path, folderName: gameRoot.name,
        instructions: { present: true, fileName: 'AGENTS.md' as const, mode: 'inline' as const, totalLines: 20, estimatedTokens: 640, budgetTokens: 10_000, excerpt: '保持剧情状态一致', content: '# 游戏工程约定\n保持剧情状态一致。' },
        memory: { enabled: true, status: 'ready' as const, estimatedTokens: 1_200, storedTokens: 1_200, content: '# 游戏项目记忆\n主角初始属性。' },
        pinnedDocuments: { estimatedTokens: 0, excludedCount: 0, entries: [] },
        assets: { skillTokens: 0, skills: [], mcpServers: [] },
      }],
    }))
    vi.stubGlobal('workbench', { getRuntimeContextLedger, readWorkspaceContextSummary })

    await renderModal()

    const modal = document.querySelector('[data-context-lineage-modal="true"]')!
    expect(modal.getAttribute('data-ledger-scope')).toBe('studio')
    expect(getRuntimeContextLedger).not.toHaveBeenCalled()
    expect(readWorkspaceContextSummary).toHaveBeenCalledWith({ targets: [{ workspaceId: 'ws-game' }] })
    expect(modal.textContent).toContain('测试游戏项目')
    expect(modal.textContent).toContain('项目草稿')
    expect(modal.textContent).toContain('新对话')
    expect(modal.textContent).toContain('AGENTS.md')
    expect(modal.textContent).toContain('.hongbaoshu/memory/MEMORY.md')
    expect(modal.textContent).not.toContain('凡人修仙传')
    expect(modal.textContent).not.toContain('凡人侧边核对')
    expect(modal.textContent).not.toContain('整理上下文')
  })

  it('switches sibling sessions within StudioProjectDock without leaving to Main Chat', async () => {
    const { root: gameRoot, collection: gameCollection } = makeGameCollection()
    fixture.entries = [gameCollection]
    useWorkbenchStore.setState({
      currentSessionId: 'global-chat',
      sessions: [
        { id: 'global-chat', title: '主对话其他工作区', workspacePath: 'E:/novel', createdAt: 1, updatedAt: 2, messageCount: 50 },
        { id: 'game-s1', title: '角色设定讨论', workspacePath: gameRoot.path, workspaceCollectionId: 'col-game', createdAt: 10, updatedAt: 20, messageCount: 18 },
        { id: 'game-s2', title: '关卡结构推演', workspacePath: gameRoot.path, workspaceCollectionId: 'col-game', createdAt: 30, updatedAt: 40, messageCount: 9 },
      ],
    })
    enterStudioProject({ extensionId: 'ext-workspace', slotId: 'sample-workspace.authoring', collectionId: 'col-game' })
    selectStudioProjectSession('col-game', 'game-s1')
    openStudioSurface('col-game', 'ledger', { project: gameCollection, primarySessionId: 'game-s1' })

    const onJumpToSession = vi.fn()
    vi.stubGlobal('workbench', { getRuntimeContextLedger: vi.fn(async ({ sessionId }: { sessionId: string }) => createRichLedger(sessionId)) })

    await renderModal(onJumpToSession)

    const modal = document.querySelector('[data-context-lineage-modal="true"]')!
    expect(modal.textContent).toContain('角色设定讨论')
    expect(modal.textContent).not.toContain('主对话其他工作区')
    expect(modal.textContent).not.toContain('切换到此会话')

    const expandBtn = [...modal.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.includes('项目其他会话'))!
    await act(async () => { expandBtn.click() })
    const siblingBtn = [...modal.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((el) => el.getAttribute('title') === '关卡结构推演')!
    await act(async () => { siblingBtn.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })

    const switchBtn = [...modal.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.includes('切换到此会话'))!
    expect(switchBtn).toBeDefined()
    await act(async () => { switchBtn.click() })

    expect(getStudioProjectState().selectedSessionByProject['col-game']).toBe('game-s2')
    expect(useWorkbenchStore.getState().ledgerDialog.open).toBe(false)
    expect(onJumpToSession).not.toHaveBeenCalled()
  })

  it('filters out stale side sessions belonging to an unrelated workspace in Chat scope', async () => {
    useWorkbenchStore.setState({
      currentSessionId: 'novel-main',
      workspaces: [
        { id: 'ws-novel', name: 'novel', path: 'E:/novel', branch: 'main' },
        { id: 'ws-other', name: 'other', path: 'D:/other-unrelated', branch: 'main' },
      ],
      sessions: [
        { id: 'novel-main', title: '小说主会话', workspacePath: 'E:/novel', createdAt: 1, updatedAt: 2, messageCount: 30 },
        { id: 'stale-side', title: '其他工作区旧侧边会话', workspacePath: 'D:/other-unrelated', createdAt: 3, updatedAt: 4, messageCount: 10 },
      ],
      workbenchPanel: { ...useWorkbenchStore.getState().workbenchPanel, open: true, sessionId: 'stale-side', tabs: ['session'], activeSurface: 'session' },
      ledgerDialog: { open: true, scope: 'chat', collectionId: null, sessionId: null, primarySessionId: null, sideSessionId: null, primaryKindLabel: null },
    })
    vi.stubGlobal('workbench', { getRuntimeContextLedger: vi.fn(async ({ sessionId }: { sessionId: string }) => createRichLedger(sessionId)) })

    await renderModal()

    const modal = document.querySelector('[data-context-lineage-modal="true"]')!
    expect(modal.textContent).toContain('小说主会话')
    expect(modal.textContent).not.toContain('其他工作区旧侧边会话')
  })

  it('displays full effectivePromptSegments (model-tuning, scene-contract, persona-preset) and opens full original text', async () => {
    const rich = createRichLedger('child-branch')
    rich.stats.systemPromptTokens = 1_450
    rich.prompt.segmentBasis = 'sampled'
    rich.prompt.effectivePromptSegments = [
      { id: 'narration-guidance', title: '协作与进度沟通', category: 'host-policy', source: 'buildNarrationGuidance', placement: 'policy-system', cacheAffinity: 'policy', enabled: true, estimatedTokens: 320, contentHash: 'h1', excerpt: '直接推进任务。', content: '直接推进任务，仅在关键节点简短汇报。' },
      { id: 'model-tuning', title: '模型调优', category: 'model-tuning', source: 'resolveModelTuning', placement: 'persona-system', cacheAffinity: 'persona', enabled: true, estimatedTokens: 410, contentHash: 'h2', excerpt: '中文协作用直白自然的短句。', content: '中文协作用直白自然的短句。遇到疑点先用工具核实。', family: 'deepseek', builtinFamilyEnabled: true, matchedRules: [{ id: 'model:deepseek-chat', matcher: 'deepseek-chat' }], traits: ['natural_human_tone'] },
      { id: 'sample-authoring', title: '项目工作区契约', category: 'scene-contract', source: 'plugin:example.workspace', placement: 'persona-system', cacheAffinity: 'persona', enabled: true, estimatedTokens: 720, contentHash: 'h3', excerpt: '你当前位于「示例 · 工作区」项目工作区。', content: '# 项目工作区协作契约\n\n优先使用引擎服务与工作区文件工具。', scene: { extensionId: 'ext-games', packageId: 'example.workspace', extensionName: '游戏', slotId: 'sample-workspace.authoring' } },
    ]
    vi.stubGlobal('workbench', { getRuntimeContextLedger: vi.fn(async () => rich) })

    await renderModal()

    const modal = document.querySelector('[data-context-lineage-modal="true"]')!
    expect(modal.textContent).toContain('实测采样 · 3 项')
    expect(modal.textContent).toContain('模型调优')
    expect(modal.textContent).toContain('家族适配 · DeepSeek')
    expect(modal.textContent).toContain('已命中 1 条规则')
    expect(modal.textContent).toContain('场景契约')
    expect(modal.textContent).toContain('游戏 · sample-workspace.authoring')

    await act(async () => { modal.querySelector('[data-prompt-segment-id="model-tuning"] button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(modal.textContent).toContain('遇到疑点先用工具核实。')
  })

  it('preloads draft prompt layers via previewDraftPromptContext with Studio extensionId and slotId', async () => {
    const { root: gameRoot, collection: gameCollection } = makeGameCollection('E:/games/demo')
    fixture.entries = [gameCollection]
    enterStudioProject({ extensionId: 'ext-games', slotId: 'sample-workspace.authoring', collectionId: 'col-game' })
    beginStudioProjectDraft('col-game')
    useWorkbenchStore.setState({
      currentSessionId: 'unrelated-main',
      selectedBackendType: 'native_agent',
      selectedModel: 'deepseek-chat',
      availableModels: [{ id: 'deepseek::deepseek-chat', modelId: 'deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek', providerId: 'deepseek', channelName: 'DeepSeek', channelType: 'api', available: true, backendType: 'native_agent', contextWindow: 128_000 }],
      sessions: [],
      workspaces: [gameRoot],
      ledgerDialog: { open: true, scope: 'studio', collectionId: 'col-game', sessionId: null, primarySessionId: null, sideSessionId: null, primaryKindLabel: '项目会话' },
    })

    const previewDraftPromptContext = vi.fn(async () => ({
      route: { backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' },
      modelTuning: { family: 'deepseek', builtinFamilyEnabled: true, matchedRules: [], traits: [], disabledPromptBlockIds: [], content: '中文协作用直白自然的短句。' },
      scene: { extensionId: 'ext-games', packageId: 'example.workspace', extensionName: '游戏', slotId: 'sample-workspace.authoring', selectedMcpServerIds: ['plugin:ext-games:engine'] },
      effectivePromptSegments: [
        { id: 'model-tuning', title: '模型调优', category: 'model-tuning' as const, source: 'resolveModelTuning', placement: 'persona-system' as const, cacheAffinity: 'persona' as const, enabled: true, estimatedTokens: 260, contentHash: 'mt1', excerpt: '中文协作用直白自然的短句。', content: '中文协作用直白自然的短句。', family: 'deepseek', builtinFamilyEnabled: true, matchedRules: [], traits: [] },
        { id: 'sample-authoring', title: '项目工作区契约', category: 'scene-contract' as const, source: 'plugin:example.workspace', placement: 'persona-system' as const, cacheAffinity: 'persona' as const, enabled: true, estimatedTokens: 640, contentHash: 'sc1', excerpt: '项目工作区协作契约', content: '项目工作区协作契约正文', scene: { extensionId: 'ext-games', packageId: 'example.workspace', extensionName: '游戏', slotId: 'sample-workspace.authoring' } },
      ],
      estimatedSystemPromptTokens: 900,
      pendingPromptBlockIds: ['runtime-permissions'],
      diagnostics: [],
    }))
    vi.stubGlobal('workbench', { readWorkspaceContextSummary: vi.fn(async () => ({ folders: [] })), previewDraftPromptContext })

    await renderModal()

    expect(previewDraftPromptContext).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: 'E:/games/demo', extensionId: 'ext-games', slotId: 'sample-workspace.authoring', model: 'deepseek-chat' }))
    const modal = document.querySelector('[data-context-lineage-modal="true"]')!
    expect(modal.textContent).toContain('草稿实时预载 · 2 项')
    expect(modal.textContent).toContain('项目工作区契约')
    expect(modal.textContent).toContain('家族适配 · DeepSeek')
    expect(modal.textContent).toContain('部分动态块（如本轮权限）将在发送时按工作区授权生成。')
    expect(modal.querySelector('a[href="#/agent?section=context&dialog=model-tuning"]')).not.toBeNull()
  })

  it('renders plugin-context segments and active compaction prompt source in session ledger', async () => {
    const base = createRichLedger('session-primary')
    const ledger: RuntimeContextLedger = {
      ...base,
      prompt: {
        ...base.prompt,
        segmentBasis: 'sampled',
        effectivePromptSegments: [{
          id: 'somatic-drive', title: '生理与激素状态', category: 'plugin-context', source: 'extension-agent:contextBlocks',
          placement: 'user-turn-tail', cacheAffinity: 'tail', enabled: true, estimatedTokens: 140, contentHash: 'pc1',
          excerpt: '心率 112bpm，肾上腺素升高。', content: '心率 112bpm，肾上腺素升高。',
          scene: { extensionId: 'ext-games', packageId: 'example.workspace', extensionName: '游戏', sessionProfileId: 'stage-actor' },
        }],
      },
      contextPolicy: {
        ...base.contextPolicy,
        compactionPrompt: { mode: 'host_summary', source: 'plugin-scene', title: '角色主观记忆压缩指引', instruction: '以角色第一人称视角整理记忆。', promptModuleId: 'sample-memory-compaction' },
      },
    }
    useWorkbenchStore.setState({
      currentSessionId: 'session-primary',
      sessions: [{ id: 'session-primary', title: 'NPC 舞台会话', createdAt: 1, updatedAt: 2, messageCount: 4, workspacePath: 'E:/games/demo' }],
    })
    vi.stubGlobal('workbench', { getRuntimeContextLedger: vi.fn(async () => ledger), readWorkspaceContextSummary: vi.fn(async () => ({ folders: [] })) })

    await renderModal()

    const modal = document.querySelector('[data-context-lineage-modal="true"]')!
    expect(modal.textContent).toContain('生效压缩提示词')
    expect(modal.textContent).toContain('角色主观记忆压缩指引')
    expect(modal.textContent).toContain('插件上下文')
    expect(modal.textContent).toContain('生理与激素状态')
    expect(modal.textContent).toContain('游戏 · stage-actor')

    const compactionBtn = [...modal.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.trim() === '查看压缩提示词')
    await act(async () => { compactionBtn?.click() })
    expect(modal.textContent).toContain('以角色第一人称视角整理记忆。')
  })
})

describe('WorkbenchLedgerSurface', () => {
  let container: HTMLDivElement, root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {}, getRuntimeContextLedger: vi.fn() })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'session', messages: [] })
    fixture.overrideLedger = true
    fixture.overrideOriginal = true
    fixture.readLedgerIds = []
    fixture.agentTasksBySession = {}
    fixture.openMemory = vi.fn(async () => {})
    fixture.readOriginal.mockReset().mockResolvedValue({
      sourceKind: 'retained-project-memory', title: 'MEMORY.md', content: 'ORIGINAL REQUEST MEMORY', format: 'text',
    })
    fixture.ledger = {
      contextPolicy: {}, prompt: { blocks: [] }, tools: { compiledSurface: { visible: 0, visibleToolNames: [] } },
      session: { id: 'session', title: '主对话', messageCount: 0 }, route: { backendType: null, apiProvider: null, model: null },
      documents: { pinned: [] }, stats: { documentTokens: 0, estimatedTotalTokens: 0, contextScopeTokens: 0, promptAppendTokens: 0, promptBlockTokens: 0, historyTokens: 0, historyMessages: 0 },
      workspace: { path: 'D:\\project' },
      projectMemory: {
        source: 'project-memory', workspaceId: 'project', workspacePath: 'D:\\project', relativePath: PROJECT_MEMORY_RELATIVE_PATH,
        enabled: true, status: 'ready', turnId: 'retained-turn', sourceVersion: 'sha256:previous', estimatedTokens: 123, originalAvailable: true,
      },
    } as unknown as RuntimeContextLedger
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    fixture.overrideLedger = false
    fixture.overrideOriginal = false
    useWorkbenchStore.setState({ ...initialState })
    vi.unstubAllGlobals()
  })

  it('separates retained request content from opening the current disk file', async () => {
    await act(async () => root.render(<I18nProvider><WorkbenchLedgerSurface sessionId="session" visible /></I18nProvider>))
    const snapshot = [...container.querySelectorAll('button')].find((b) => b.textContent === '本轮载入的记忆')!
    await act(async () => snapshot.click())
    expect(fixture.readOriginal).toHaveBeenCalledWith({ kind: 'project-memory', sessionId: 'session', turnId: 'retained-turn' })
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('ORIGINAL REQUEST MEMORY')
    const current = [...container.querySelectorAll('button')].find((b) => b.textContent === '打开当前文件')!
    await act(async () => current.click())
    expect(fixture.openMemory).toHaveBeenCalledWith({ workspacePath: 'D:\\project', relativePath: PROJECT_MEMORY_RELATIVE_PATH })
  })

  it('labels manual compaction provenance and does not offer an unavailable retained body', async () => {
    fixture.ledger!.projectMemory = {
      ...fixture.ledger!.projectMemory!, status: 'disabled', enabled: false,
      requestKind: 'compaction', estimatedTokens: 0, originalAvailable: false,
    }
    await act(async () => root.render(<I18nProvider><WorkbenchLedgerSurface sessionId="session" visible /></I18nProvider>))
    expect(container.textContent).toContain('最近压缩请求 · 记忆已关闭')
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === '本轮载入的记忆')).toBe(false)
    expect(container.textContent).toContain('打开当前文件')
  })

  it.each(['dispatch_agent_task', 'spawn_agent'])('lists and reads the exact retained tool identity %s', async (recordedName) => {
    fixture.ledger!.tools.compiledSurface.visibleToolNames = ['wrong_current_candidate']
    fixture.ledger!.tools.requestSnapshot = { tools: [{ name: recordedName, revision: 'spawn-revision' }, { name: 'run_tool_script', revision: 'program-revision' }] }
    fixture.readOriginal.mockResolvedValueOnce({ sourceKind: 'current-tool-definition', title: recordedName, content: JSON.stringify({ name: recordedName }), format: 'json' })
    await act(async () => root.render(<I18nProvider><WorkbenchLedgerSurface sessionId="session" visible /></I18nProvider>))
    const group = [...container.querySelectorAll('section')].find((s) => s.querySelector('h3')?.textContent === '工具定义')!
    expect(group.textContent).toContain('最近一次模型请求')
    expect(group.textContent).toContain('派发子任务')
    expect(group.textContent).toContain(recordedName)
    expect(group.textContent).toContain('run_tool_script')
    expect(group.textContent).not.toContain('wrong_current_candidate')
    await act(async () => group.querySelector('button')!.click())
    expect(fixture.readOriginal).toHaveBeenCalledWith({ kind: 'tool-definition', sessionId: 'session', name: recordedName, expectedRevision: 'spawn-revision' })
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(recordedName)
    if (recordedName === 'spawn_agent') expect(document.body.querySelector('[role="dialog"]')?.textContent).not.toContain('dispatch_agent_task')
  })

  it('switches between primary session, side session, and subagent targets and heals stale session ids on primary change', async () => {
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: 'main-1',
      sessions: [
        { id: 'main-1', title: '凡人修仙传主线', createdAt: 1, updatedAt: 1, messageCount: 4 },
        { id: 'side-1', title: '设定核对侧边', createdAt: 2, updatedAt: 2, messageCount: 2, parentSessionId: 'main-1' },
        { id: 'main-2', title: '另一个工程', createdAt: 3, updatedAt: 3, messageCount: 1 },
      ],
    })
    fixture.agentTasksBySession = {
      'main-1': [{
        id: 'task-1', rootSessionId: 'main-1', parentSessionId: 'main-1', childSessionId: 'subagent-1',
        title: '代码架构巡检', prompt: '检查上下文账本', revision: 1, executions: [{ id: 'exec-1', status: 'completed' }],
      }],
    }
    const onSelect = vi.fn()
    await act(async () => root.render(
      <I18nProvider>
        <WorkbenchLedgerSurface sessionId="main-1" primarySessionId="main-1" sideSessionId="side-1" onSelectSessionId={onSelect} visible />
      </I18nProvider>,
    ))

    const bar = container.querySelector('[data-ledger-target-bar]')!
    expect(bar.textContent).toContain('主会话')
    expect(bar.textContent).toContain('凡人修仙传主线')

    const trigger = bar.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!
    await act(async () => trigger.click())
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    expect(options.map((node) => node.textContent)).toEqual([
      expect.stringContaining('凡人修仙传主线'),
      expect.stringContaining('设定核对侧边'),
      expect.stringContaining('代码架构巡检'),
    ])
    await act(async () => options[2]!.click())
    expect(onSelect).toHaveBeenCalledWith('subagent-1')

    fixture.readLedgerIds = []
    await act(async () => root.render(
      <I18nProvider>
        <WorkbenchLedgerSurface sessionId="side-1" primarySessionId="main-2" sideSessionId={null} onSelectSessionId={onSelect} visible />
      </I18nProvider>,
    ))
    expect(container.querySelector('[data-ledger-target-bar]')?.textContent).toContain('另一个工程')
    expect(fixture.readLedgerIds.at(-1)).toBe('main-2')
  })
})
