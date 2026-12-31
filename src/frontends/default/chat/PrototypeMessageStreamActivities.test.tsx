// SPDX-License-Identifier: MPL-2.0
import { sessionImagePreview } from './test-support/session-image-preview.fixture'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ARTIFACT_DELIVERY_RESULT_TYPE } from '@shared/chat/chatArtifactDelivery'
import { withToolCallProgress, projectCoreToolResultForDisplay } from '@shared/runtime/readback/toolCallDisplay'
import type { ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import { RENDERER_MESSAGE_PAGE_SIZE, type RendererHistoryMessage, type RendererMessagePage, type RendererMessagePageRequest } from '@shared/chat/rendererMessagePage'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import { MCP_REISSUED_CALL_MESSAGE } from '@shared/extensions/mcp'
import type { HbsApprovalReviewDisplay, HbsApprovalReviewEvent } from '@shared/permissions/approvalReview'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import { TODO_WRITE_TOOL_NAME } from '@shared/runtime/runtimeTodoContracts'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import { resetHistoryImageReadbackCacheForTests } from '@/features/chat/attachments/historyImageReadback'
import { resetWorkspaceImagePreviewCacheForTests } from '@/features/chat/attachments/workspaceImagePreviewCache'
import { reusableSettings, turnGenerationHistory } from '@/features/chat/attachments/generationHistory'
import { receiveComposerInsertions } from '@/features/chat/composer/composerInsertion'
import { buildOptimisticUserTurnMessage, resetAllPendingUserTurns, setPendingUserTurn } from '@/features/chat/composer/pendingUserTurnProjection'
import { resetAllPendingRetries } from '@/features/chat/turn-control/pendingRetryProjection'
import { BuiltinModuleRegistryProvider } from '@/features/extensions/BuiltinModuleRegistry'
import { initialState, useWorkbenchStore } from '@/store'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { WorkbenchFileActionsProvider } from '../workbench/WorkbenchFileActions'
import { PrototypeMessageStream } from './PrototypeMessageStream'

const mocks = vi.hoisted(() => ({ openWeb: vi.fn(), continueChat: vi.fn(), showTurnEditedFilesSummary: true }))
vi.mock('@/features/browser/browserWorkbenchBridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/browser/browserWorkbenchBridge')>(),
  openBrowserWorkbench: mocks.openWeb,
  openPreferredBrowserLink: mocks.openWeb,
}))
vi.mock('@/i18n/I18nProvider', async () => {
  const { createTranslator } = await import('@shared/i18n/core')
  return { useI18n: () => ({ locale: 'zh-CN' as const, t: createTranslator('zh-CN') }) }
})
vi.mock('@/theme/ThemeProvider', () => ({
  useThemeOptional: () => undefined,
  useTheme: () => ({ resolvedThemePreset: 'light', showTurnEditedFilesSummary: mocks.showTurnEditedFilesSummary }),
}))
vi.mock('@/components/brand/ProductActivityLogo', () => ({ ProductActivityLogo: ({ active }: { active: boolean }) => <span data-activity-logo={active} /> }))

const question = (index: number): ChatMessage => ({ id: `u-${index}`, role: 'user', content: `Question ${index}`, timestamp: index * 2 + 1 })
const answer = (index: number): ChatMessage => ({ id: `a-${index}`, role: 'assistant', content: `Answer ${index}`, timestamp: index * 2 + 2, isComplete: true })
const rect = (left: number, top: number, width: number, height: number): DOMRect => ({ left, right: left + width, top, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) })

function editToolResult(path: string, additions = 4, deletions = 2): string {
  return JSON.stringify({
    ok: true, status: 'completed', capabilityName: 'edit',
    data: { ok: true, toolName: 'edit', data: { workspaceFile: path, editDiff: { additions, deletions, truncated: false, lines: [{ id: '1', type: 'remove', oldLineNumber: 1, content: 'old' }, { id: '2', type: 'add', newLineNumber: 1, content: 'new' }] } } },
  })
}

describe('PrototypeMessageStream activities, reviews, galleries & long-session UX', () => {
  let container: HTMLDivElement, root: Root, width: number

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
    width = 800; mocks.openWeb.mockReset().mockResolvedValue({}); mocks.continueChat.mockReset(); mocks.showTurnEditedFilesSummary = true
    vi.stubGlobal('workbench', { continueChat: mocks.continueChat, readWorkspaceFile: vi.fn() })
    const workspace = { id: 'original', name: 'Original', path: 'F:/original', branch: 'main' }
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', sessions: [{ id: 'main', title: 'Main', createdAt: 1, updatedAt: 1, messageCount: 4 }], currentWorkspace: workspace, workspaces: [workspace] })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? width : 40 })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? 600 : 120 })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? 2000 : 120 })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? rect(0, 0, width, 600) : rect(40, 40, width - 80, 120) })
    HTMLElement.prototype.scrollIntoView = vi.fn()
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => {
    resetAllPendingUserTurns(); resetAllPendingRetries()
    await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals()
  })

  const render = async (node: ReactNode) => {
    await act(async () => root.render(<MemoryRouter><BuiltinModuleRegistryProvider><PrototypeUiProvider><WorkbenchFileActionsProvider>{node}</WorkbenchFileActionsProvider></PrototypeUiProvider></BuiltinModuleRegistryProvider></MemoryRouter>))
    await act(async () => vi.dynamicImportSettled())
  }
  const click = async (element: Element | null) => { expect(element).not.toBeNull(); await act(async () => (element as HTMLElement).click()); await act(async () => vi.dynamicImportSettled()) }
  const column = (id: string, messages: readonly ChatMessage[], generating?: boolean) => <div data-hbs-msgscroll={id}><div><PrototypeMessageStream sessionId={id} messages={messages} generating={generating} /></div></div>

  it('keeps project memory quiet, surfaces isolation failures inline, and paginates retained command/glob/grep outputs on demand', async () => {
    const projectMemory = { workspaceId: 'original', workspacePath: 'F:/original', relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready' as const, sourceVersion: 'sha256:captured' }
    await render(column('main', [question(1), { ...answer(1), meta: { projectMemory } }, { ...answer(2), meta: { projectMemory }, isComplete: false }]))
    expect(container.querySelector('[data-project-memory-state="ready"]')).toBeNull(); expect(container.textContent).not.toContain('已载入记忆')

    const isoCall = { id: 'failed-command', name: 'exec_command', arguments: { cmd: 'npm test' }, status: 'failed' as const, displayJson: JSON.stringify({ commandIsolationFailure: { setupIssueCodes: ['elevation_required'], windowsErrorCode: 1223 } }) }
    await render(column('main', [question(1), { ...answer(1), content: '', toolCalls: [isoCall] }]))
    expect(container.textContent).toContain('命令隔离没准备好 · 未执行'); expect(container.querySelector('section[aria-label="命令隔离准备状态"]')).toBeNull()

    // Retained command output paging
    const locator = { sessionId: 'main', messageId: 'a-1', historySequence: 2, toolCallId: 'saved-command', resultVersion: 'a'.repeat(64) }
    const readToolResultText = vi.fn().mockImplementation(async ({ offset }: { offset: number }) => offset === 0 ? { text: 'retained first page', offset, nextOffset: 19 } : { text: 'retained second page', offset, nextOffset: null })
    vi.stubGlobal('workbench', { ...window.workbench, readToolResultText })
    const cmdCall = { id: locator.toolCallId, name: 'exec_command', arguments: { cmd: 'npm test' }, status: 'completed' as const, result: JSON.stringify({ output: 'inline preview', exit_code: 0 }), resultReadback: locator, displayJson: JSON.stringify({ approvalReview: { requestId: 'approved', state: 'allowed', rationale: 'Approved.', riskLevel: 'low' } }) }
    await render(column('main', [question(1), { ...answer(1), content: '', toolCalls: [cmdCall] }]))
    expect(readToolResultText).not.toHaveBeenCalled()
    await click(container.querySelector('[role="button"][aria-expanded="false"]'))
    const readback = container.querySelector('[data-hbs-tool-readback="retained-output"]')!
    const btn = (l: string) => [...readback.querySelectorAll('button')].find((e) => e.textContent === l) ?? null
    await click(btn('读取完整输出')); expect(readToolResultText).toHaveBeenLastCalledWith({ ...locator, offset: 0 }); expect(readback.textContent).toContain('retained first page')
    await click(btn('下一页')); expect(readback.textContent).toContain('retained second page'); expect(readback.textContent).not.toContain('retained first page')

    // Deferred glob & grep exact totals + on-demand load
    const globLoc = { sessionId: 'main', messageId: 'a-1', historySequence: 2, toolCallId: 'big-glob', resultVersion: 'b'.repeat(64) }
    const grepLoc = { sessionId: 'main', messageId: 'a-1', historySequence: 2, toolCallId: 'big-grep', resultVersion: 'c'.repeat(64) }
    readToolResultText.mockReset().mockResolvedValue({ text: 'src/file-0.ts\nsrc/file-1.ts', offset: 0, nextOffset: null })
    await render(column('main', [question(1), { ...answer(1), content: '', toolCalls: [
      { id: globLoc.toolCallId, name: 'glob', arguments: { pattern: 'src/**/*.ts' }, status: 'completed' as const, result: JSON.stringify({ ok: true, data: { totalCount: 400, entries: ['src/file-0.ts'] } }), resultReadback: globLoc },
      { id: grepLoc.toolCallId, name: 'grep', arguments: { pattern: 'symbol' }, status: 'completed' as const, result: JSON.stringify({ ok: true, data: { totalMatches: 300, rows: [{ path: 'src/a.ts', line: 10, text: 'const symbol = 1' }] } }), resultReadback: grepLoc },
    ] }]))
    await click([...container.querySelectorAll('button, [role="button"]')].find((el) => el.textContent?.includes('已搜索 2 次')) ?? null)
    expect(container.textContent).toContain('400 项'); expect(container.textContent).toContain('300 处匹配')
    await click(container.querySelector('[role="button"][aria-expanded="false"]'))
    await click([...container.querySelector('[data-hbs-tool-readback="retained-output"]')!.querySelectorAll('button')].find((e) => e.textContent === '读取完整输出') ?? null)
    expect(readToolResultText).toHaveBeenCalledWith({ ...globLoc, offset: 0 })
  })

  it('renders approval reviews (denied, allowed tool readbacks, incomplete states, live judging & circuit stops)', async () => {
    const denied: HbsApprovalReviewDisplay = { requestId: 'apr-1', state: 'denied', rationale: 'Original English reason.\nDo not translate.' }
    await render(column('main', [question(1), { ...answer(1), content: '', toolCalls: [{ id: 'c1', name: 'exec_command', arguments: { cmd: 'git push' }, status: 'failed', displayJson: JSON.stringify({ approvalReview: denied }) }] }]))
    expect(container.textContent).toContain('批准代理没有放行 · 未执行'); expect(container.textContent).not.toContain(denied.rationale)
    await click(container.querySelector('[role="button"][aria-expanded="false"]'))
    expect(container.textContent).toContain(denied.rationale)
    for (const removed of ['诊断详情', '风险：', '判断模型', '请求编号']) expect(container.textContent).not.toContain(removed)

    // Allowed execution details preserved across tool families
    const allowedReview = { requestId: 'allowed', state: 'allowed', riskLevel: 'low', rationale: 'Approved reason.', model: 'reviewer', durationMs: 10, attemptCount: 1 }
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['exec_command', { output: 'PRESERVED_COMMAND_OUTPUT' }, 'PRESERVED_COMMAND_OUTPUT'],
      ['manage_settings', { schemaVersion: 1, kind: 'settings', status: 'changed', values: [], units: [], changes: [{ key: 'appearance.fontScale', label: '界面缩放', before: 100, after: 110 }] }, '修改前'],
      ['file_move', { schemaVersion: 1, kind: 'file-operations', action: 'move', status: 'completed', sessionId: 'main', items: [{ operation: 'move', path: 'before.md', destinationPath: 'after.md', state: 'completed' }] }, 'before.md'],
      ['trash_files', { schemaVersion: 1, kind: 'file-operations', action: 'delete', status: 'completed', sessionId: 'main', trash: 'system', items: [{ operation: 'delete', path: 'removed.md', state: 'completed' }] }, '已将 1 个文件送入系统回收站'],
    ]
    for (const [idx, [name, result, expected]] of cases.entries()) {
      await render(column('main', [question(1), { ...answer(1), id: `a-allow-${idx}`, content: '', toolCalls: [{ id: `rev-${idx}`, name, arguments: {}, status: 'completed', result: JSON.stringify(result), displayJson: JSON.stringify({ approvalReview: allowedReview }) }] }]))
      expect(container.textContent).not.toContain('批准代理已放行')
      await click(container.querySelector('[role="button"][aria-expanded="false"]'))
      expect(container.textContent).toContain('批准代理已放行')
      expect(container.textContent).toContain('Approved reason.'); expect(container.textContent).toContain(expected)
    }

    // Incomplete reviews distinguished from risk denials
    for (const incomplete of ['timed_out', 'failed_closed', 'aborted'] as const) {
      const rev = { requestId: 'apr-inc', state: 'incomplete', riskLevel: null, rationale: '', incomplete, model: 'reviewer', durationMs: 90_000, attemptCount: 1 }
      await render(column('main', [question(1), { ...answer(1), id: `a-${incomplete}`, content: '', toolCalls: [{ id: `inc-${incomplete}`, name: 'exec_command', arguments: { cmd: 'git push' }, status: 'failed', displayJson: JSON.stringify({ approvalReview: rev }) }] }]))
      expect(container.textContent).toContain('批准代理没能完成判断 · 未执行')
      await click(container.querySelector('[role="button"][aria-expanded="false"]'))
      expect(container.textContent).toContain('不代表这条操作有风险')
    }

    // Live judging event + terminal circuit stop reasons
    let listener!: (event: HbsApprovalReviewEvent) => void
    const providerToolCallRef = { schemaVersion: 1 as const, authority: 'host-provider-transcript' as const, protocol: 'openai-compatible' as const, transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 1, toolCallId: 'call' }
    Object.assign(window.workbench, { onApprovalReviewChanged: (next: typeof listener) => { listener = next; return () => {} }, getApprovalReviews: async () => [] })
    await render(<div data-hbs-msgscroll="main"><div><PrototypeMessageStream key="live-review" sessionId="main" messages={[question(1), { ...answer(1), content: '', isComplete: false, toolCalls: [{ id: 'call', name: 'exec_command', arguments: { cmd: 'git push' }, status: 'running', providerToolCallRef }] }]} /></div></div>)
    const judging: HbsApprovalReviewDisplay = { requestId: 'apr-live', state: 'judging', rationale: '' }
    await act(async () => listener({ sessionId: 'other', providerToolCallRef, revision: 1, review: judging }))
    expect(container.textContent).not.toContain('批准代理正在判断')
    await act(async () => listener({ sessionId: 'main', providerToolCallRef, revision: 2, review: judging }))
    await act(async () => vi.dynamicImportSettled())
    expect(container.textContent).toContain('批准代理正在判断')
    for (const circuit of ['consecutive_denials', 'repeated_denials'] as const) {
      const events = [1, 2, 3].map((n) => ({ sessionId: 'main', providerToolCallRef: { ...providerToolCallRef, toolCallId: `d-${n}` }, revision: n + 3, review: { ...judging, requestId: `apr-${n}`, state: 'denied' as const, riskLevel: 'high' as const, rationale: `Reason ${n}`, ...(n === 3 ? { circuit } : {}) } }))
      await render(column('main', [question(1), { ...answer(1), meta: { hbsApprovalReviews: events } }]))
      const stop = container.querySelector('[role="status"][aria-label="批准代理停止说明"]')!
      expect(stop.textContent).toBe(circuit === 'consecutive_denials' ? '这一轮已停止：批准代理连续 3 次没有放行。' : '这一轮已停止：批准代理多次没有放行。')
    }
  })

  it('joins multi-step replies, surfaces slow search & Codex MCP progress, and formats todo snapshots & MCP reissues', async () => {
    const search = { id: 's1', name: 'web_search', arguments: { query: 'GPT-6 Astra release' }, status: 'completed' as const, result: 'ok' }
    const fetches = [{ id: 'f1', name: 'web_fetch', arguments: { url: 'https://openai.com/a' }, status: 'completed' as const, result: 'ok' }, { id: 'f2', name: 'web_fetch', arguments: { url: 'https://example.com/b' }, status: 'completed' as const, result: 'ok' }]
    await render(column('main', [
      question(0),
      { ...answer(0), content: '', toolCalls: [search], segments: [{ type: 'thinking', content: 'Plan search' }, { type: 'tool', toolCallId: 's1' }] },
      { ...answer(1), content: 'Found it', toolCalls: fetches, segments: [{ type: 'thinking', content: 'Read results' }, { type: 'text', content: 'Found it' }, { type: 'tool', toolCallId: 'f1' }, { type: 'tool', toolCallId: 'f2' }] },
    ]))
    expect(container.querySelectorAll('[data-hbs-reply]')).toHaveLength(1)
    expect([...container.querySelectorAll('button.hbs-activity-1')].map((b) => b.textContent)).toEqual(['已搜索网页 GPT-6 Astra release', '已读取 2 个网页'])
    await click(container.querySelector('button.hbs-activity-1'))
    expect(container.textContent).toMatch(/Plan search.*已搜索网页 GPT-6 Astra release.*Read results.*Found it.*已读取 2 个网页/s)

    // Live transition + slow search & Codex MCP progress
    width = 320
    const fastCall = { id: 'search', name: 'grep', arguments: { pattern: 'needle', path: 'C:/long/path' }, status: 'running' as const, displayJson: JSON.stringify({ searchProgress: { kind: 'file_search', phase: 'scanning', visitedEntries: 120, scannedFiles: 82, readBytes: 838_860, matchCount: 0, elapsedMs: 800 } }) }
    const fastMsg: ChatMessage = { ...answer(0), content: '', isComplete: false, toolCalls: [fastCall], segments: [{ type: 'tool', toolCallId: 'search' }] }
    await render(column('main', [question(0), fastMsg]))
    expect(container.querySelector('[data-tool-progress]')).toBeNull(); expect(container.querySelector('button.hbs-activity-1')?.textContent).toBe('正在搜索 needle')
    const slowMatched = { ...fastCall, displayJson: JSON.stringify({ searchProgress: { kind: 'file_search', phase: 'scanning', visitedEntries: 1600, scannedFiles: 1280, readBytes: 5_242_880, matchCount: 12, elapsedMs: 9000 } }) }
    await render(column('main', [question(0), { ...fastMsg, toolCalls: [slowMatched] }]))
    expect(container.querySelector('button.hbs-activity-1')?.textContent).toBe('正在搜索 needle · 已扫 1280 个文件 · 12 处匹配')
    await click(container.querySelector('button.hbs-activity-1'))
    expect(container.querySelector('.hbs-activity-step')?.textContent).toContain('正在扫描 · 已检查 1280 个文件 · 已读 5.0 MiB · 12 处匹配')

    const mcpCall = { id: 'mcp', name: 'Codex MCP (catalog/lookup)', arguments: {}, status: 'running' as const, executionProvenance: 'provider_observed' as const, providerName: 'codex_cli', displayJson: JSON.stringify({ codexMcpProgress: { kind: 'codex_mcp', message: 'Reading catalog' } }) }
    await render(column('main', [question(0), { ...answer(0), id: 'a-mcp', content: '', isComplete: false, toolCalls: [mcpCall], segments: [{ type: 'tool', toolCallId: 'mcp' }] }]))
    expect(container.querySelector('button.hbs-activity-1 [data-tool-progress]')?.textContent).toBe('Reading catalog')
    await click(container.querySelector('button.hbs-activity-1'))
    expect(container.querySelector('.hbs-activity-step')?.textContent).toContain('Reading catalog')
    width = 800

    // Todo snapshots stay independent, hide colors, and reveal full list behind one click
    const makeTodo = (id: string, running: number, titles = ['探测工作区', '验证 CRUD', '验证命令执行']) => ({ id, name: TODO_WRITE_TOOL_NAME, status: 'completed' as const, result: 'ok', arguments: { todos: titles.map((t, i) => ({ id: `t${i}`, title: t, status: i < running ? 'completed' : i === running ? 'in_progress' : 'pending' })) } })
    const failedTodo = { id: 'p1', name: TODO_WRITE_TOOL_NAME, status: 'completed' as const, result: 'ok', arguments: { todos: [{ id: 't1', title: '步骤1', status: 'completed' }, { id: 't2', title: '对齐 props 契约', status: 'in_progress' }, { id: 't3', title: 'verify_typecheck 全绿', status: 'failed' }, { id: 't4', title: '回归', status: 'pending' }] } }
    const reads = [0, 1].map((i) => ({ id: `r${i}`, name: 'file_read', status: 'completed' as const, result: 'ok', arguments: { path: `src/a${i}.ts` } }))
    await render(column('main', [question(0), { ...answer(0), id: 'a-todo', content: '', toolCalls: [...reads, failedTodo], segments: [{ type: 'tool', toolCallId: 'r0' }, { type: 'tool', toolCallId: 'r1' }, { type: 'tool', toolCallId: 'p1' }] }]))
    expect(container.querySelector('button.hbs-activity-1')?.textContent).toBe('已读取 2 个文件 · 已更新待办 1/4 项')
    await click(container.querySelector('button.hbs-activity-1'))
    expect(container.querySelector('[data-hbs-activity-panel]')?.textContent).toContain('已更新待办 · 1/4 项 · 对齐 props 契约')
    await click([...container.querySelectorAll('.hbs-activity-step')].find((s) => s.textContent?.includes('已更新待办')) ?? null)
    expect(container.querySelector('[data-hbs-reply]')?.textContent).toContain('verify_typecheck 全绿 · 失败')
    expect(container.querySelector('[data-hbs-reply]')?.innerHTML).not.toMatch(/var\(--success\)|var\(--danger\)/u)

    await render(column('main', [question(0), { ...answer(0), id: 'a-todo-2', content: '中间说明', toolCalls: [makeTodo('p1', 1), makeTodo('p2', 3, ['写报告', '交付', '验证'])], segments: [{ type: 'tool', toolCallId: 'p1' }, { type: 'text', content: '中间说明' }, { type: 'tool', toolCallId: 'p2' }] }]))
    expect([...container.querySelectorAll('button.hbs-activity-1')].map((l) => l.textContent)).toEqual(['已更新待办 1/3 项', '已更新待办 3/3 项'])

    // MCP reissue note stays inside expanded step
    const reissued = JSON.stringify({ ok: true, status: 'completed', data: { ok: true, toolName: 'write', data: { toolName: 'write', ok: true, status: 'ok', errors: [], reissued: 1, warnings: [MCP_REISSUED_CALL_MESSAGE] } } })
    await render(column('main', [question(0), { ...answer(0), id: 'a-reissue', content: '', toolCalls: [{ id: 'mcp-r', name: 'write', status: 'completed', result: reissued, arguments: { value: 7 } }], segments: [{ type: 'tool', toolCallId: 'mcp-r' }] }]))
    const note = '响应中断后已重发 1 次，操作可能执行了不止一次'
    expect(container.textContent).not.toContain(note)
    const line = container.querySelector('button.hbs-activity-1'); if (line) await click(line)
    await click(container.querySelector('.hbs-activity-step'))
    expect(container.textContent).toContain(note)
  })

  it('renders inline artifact deliveries, single-row overflow dialogs, and multi-run lightweight bottom folds', async () => {
    const makeDeliver = (callId: string, artifact: Record<string, unknown>): ToolCall => ({ id: callId, name: 'deliver_artifact', status: 'completed', arguments: { path: artifact.path }, result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact }) })
    // Auto-compaction stays inside the run while delivery card lands inline before prose
    const oneArt = { id: 'one', kind: 'md', path: 'F:/original/one.md', name: 'one.md' }
    await render(column('main', [question(0), { ...answer(0), content: '收尾说明。', toolCalls: [{ id: 'r0', name: 'file_read', status: 'completed', result: 'ok', arguments: { path: 'src/a.ts' } }, makeDeliver('d0', oneArt)], segments: [{ type: 'context-compaction', fold: { id: 'c0', summary: '纪要', trigger: 'auto_budget' } }, { type: 'tool', toolCallId: 'r0' }, { type: 'tool', toolCallId: 'd0' }, { type: 'text', content: '收尾说明。' }] }]))
    expect(container.querySelector('button.hbs-activity-1')?.textContent).toBe('已读取 a.ts · 已交付产出物 · 上下文已压缩')
    const order = [...(container.querySelector('[data-hbs-reply-member]')?.children ?? [])].map((n) => n.textContent ?? '')
    expect(order.findIndex((t) => t.includes('one.md'))).toBeLessThan(order.findIndex((t) => t.includes('收尾说明。')))

    // Single run with 6 unique + 1 duplicate -> 4 inline cards + View-all 6 dialog
    const items = Array.from({ length: 6 }, (_, i) => ({ id: `art-${i}`, kind: 'md', path: `F:/original/doc-${i}.md`, workspacePath: 'F:/original', name: `doc-${i}.md`, lineCount: i + 2 }))
    const sixCalls = [...items.map((item, i) => makeDeliver(`d-${i}`, item)), makeDeliver('d-dup', items[0]!)]
    await render(column('main', [question(0), { ...answer(0), id: 'a-six', content: '全部就绪。', toolCalls: sixCalls, segments: [...sixCalls.map((c) => ({ type: 'tool' as const, toolCallId: c.id })), { type: 'text', content: '全部就绪。' }] }]))
    expect(container.querySelectorAll('[role="button"][data-hbs-file]')).toHaveLength(4)
    const plus = container.querySelector<HTMLButtonElement>('button.hbs-artifacts-2')!
    expect(plus.textContent).toBe('查看全部 6 项'); expect(plus.getAttribute('aria-haspopup')).toBe('dialog')
    await click(plus)
    expect(document.body.querySelectorAll('[data-screen-label="产出物全列表"] [role="link"]')).toHaveLength(6)
    await click(plus); expect(document.body.querySelector('[data-screen-label="产出物全列表"]')).toBeNull()

    // Multi-run deliveries keep inline cards + lightweight bottom summary fold
    const part = (i: number) => ({ id: `p-${i}`, kind: 'md', path: `F:/original/part-${i}.md`, workspacePath: 'F:/original', name: `part-${i}.md`, lineCount: 10 + i })
    const web = { id: 'p-web', kind: 'web', path: 'https://preview.example.com/report', name: '在线预览' }
    const multiCalls = [makeDeliver('m0', part(0)), makeDeliver('m1', part(1)), makeDeliver('m2', part(2)), makeDeliver('m3', part(0)), makeDeliver('m4', web)]
    await render(column('main', [question(0), { ...answer(0), id: 'a-multi', content: '第一阶段。\n\n完毕。', toolCalls: multiCalls, segments: [{ type: 'tool', toolCallId: 'm0' }, { type: 'tool', toolCallId: 'm1' }, { type: 'tool', toolCallId: 'm2' }, { type: 'text', content: '第一阶段。' }, { type: 'tool', toolCallId: 'm3' }, { type: 'tool', toolCallId: 'm4' }, { type: 'text', content: '完毕。' }] }]))
    const folds = [...container.querySelectorAll<HTMLButtonElement>('button.hbs-activity-1')]
    expect(folds.map((f) => f.textContent)).toEqual(['已交付 3 项', '已交付 2 项', '本轮 5 项交付'])
    await click(folds[2]!)
    const summaryRail = folds[2]!.closest('div')?.parentElement?.querySelector<HTMLElement>('[data-hbs-activity-panel]')!
    expect(summaryRail.querySelectorAll('.hbs-artifacts-3')).toHaveLength(5)
    await click(summaryRail.querySelector('[aria-label="part-2.md"]'))
    expect(useWorkbenchStore.getState().filesWorksurface).toMatchObject({ workspacePath: 'F:/original', selectedPath: 'part-2.md' })
    await click([...summaryRail.querySelectorAll('button')].find((n) => n.textContent === '在线预览') ?? null)
    expect(mocks.openWeb).toHaveBeenCalledWith({ url: 'https://preview.example.com/report', sessionId: 'main' })
  })

  it('shows a quiet 3D step and groups generated scenes without losing explicit revisions or rendering file-only output', async () => {
    const readWorkspaceScene = vi.fn(async () => { throw new Error('scene_version_changed') })
    vi.stubGlobal('workbench', { ...window.workbench, readWorkspaceScene })
    const live: ToolCall = { id: 'm1', name: 'generate_3d', arguments: { prompt: 'private' }, status: 'running',
      displayJson: withToolCallProgress(undefined, { kind: 'model3d_generation', phase: 'generating' }) }
    const artifact = (id: string, file: string, revision: string, name = 'generate_3d'): ToolCall => ({
      id, name, arguments: {}, status: 'completed',
      result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1,
        artifact: { id, kind: 'scene', name: file, path: 'F:/original/' + file, workspacePath: 'F:/original', revision: revision.repeat(64) } }),
    })
    const reply = (calls: ToolCall[], active = false) => render(column('main', [question(0), {
      ...answer(0), content: '', isComplete: !active, toolCalls: calls, segments: calls.map(c => ({ type: 'tool' as const, toolCallId: c.id })),
    }], active))
    await reply([live], true)
    expect(container.querySelector('button.hbs-activity-1')?.textContent).toBe('正在生成 3D 模型')
    expect(container.querySelector('[data-hbs-activity-trailing], .hbs-scene')).toBeNull()
    const first = artifact('m1', 'one.glb', 'a')
    const second = artifact('m2', 'two.glb', 'b')
    await reply([first, second], true)
    expect(readWorkspaceScene).not.toHaveBeenCalled()
    await reply([first, second])
    const scenes = () => [...container.querySelectorAll('.hbs-scene-heading strong')].map(el => el.textContent)
    expect(scenes()).toEqual(['one.glb'])
    expect(readWorkspaceScene).toHaveBeenCalledTimes(1)
    const tabs = container.querySelectorAll<HTMLButtonElement>('[data-hbs-scene-gallery] [role=tab]')
    expect(tabs).toHaveLength(2)
    await act(async () => { tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(scenes()).toEqual(['two.glb'])
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
    await reply([first, second, artifact('explicit', 'one.glb', 'a', 'deliver_artifact')])
    expect(scenes()).toEqual(['one.glb', 'two.glb'])
    expect(container.querySelector('[data-hbs-reply-member] .hbs-scene-heading strong')?.textContent).toBe('one.glb')
    await reply([first, artifact('edit', 'one.glb', 'b', 'deliver_artifact')])
    expect(scenes()).toEqual(['one.glb', 'one.glb'])
    await reply([{ ...first, arguments: { delivery: 'file_only' } }])
    expect(scenes()).toEqual([])
  })

  it('retrieves an interrupted 3D output only by its original call and ignores unrelated or mismatched receipts', async () => {
    const receipt = (message: string, kind: string) => ({
      messageIds: [message], callId: 'mesh',
      delivery: { type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact: {
        id: 'saved', name: 'product.glb', kind, path: 'F:/original/product.glb', workspacePath: 'F:/original', revision: 'a'.repeat(64),
      } },
    })
    const entries = [receipt('a-2', 'scene'), receipt('a-1', 'video')]
    let publish: ((id: string) => void) | undefined
    const retryModel3dDownload = vi.fn(async () => {
      entries.push(receipt('a-1', 'scene'))
      publish?.('main')
    })
    vi.stubGlobal('workbench', { ...window.workbench, videoReceipts: async () => [...entries],
      onVideoReceipt: (listener: typeof publish) => { publish = listener; return () => { publish = undefined } },
      retryModel3dDownload, readWorkspaceScene: vi.fn(async () => { throw new Error('scene_version_changed') }),
    })
    const failure = projectCoreToolResultForDisplay({ status: 'failed', content: [], metadata: { reasonCode: 'model3d_recovery_pending' } })
    const failed: ToolCall = { ...failure, name: 'generate_3d', id: 'mesh', status: 'failed', arguments: { outputPath: 'assets/product.glb' } }
    const reply = (call: ToolCall, n: number): ChatMessage => ({ ...answer(n), content: '', toolCalls: [call], segments: [{ type: 'tool', toolCallId: call.id }] })
    const messages = [question(0), reply(failed, 1), reply({ ...failed, arguments: { delivery: 'file_only' } }, 2)]
    await render(column('main', messages))
    expect(container.querySelector('.hbs-scene')).toBeNull()
    const rows = container.querySelectorAll('.hbs-scene-retry')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.textContent).toContain('product.glb')
    await click(rows[0]!.querySelector('button')!)
    expect(retryModel3dDownload).toHaveBeenCalledWith('main', 'a-1', 'mesh')
    expect(container.querySelector('.hbs-scene-retry')).toBeNull()
    expect(container.querySelectorAll('.hbs-scene')).toHaveLength(1)
    expect(failed.status).toBe('failed')
    expect(mocks.continueChat).not.toHaveBeenCalled()
  })

  it('retains the inline video and poster while the same reply streams more text', async () => {
    const url = 'hbs-media://preview/12345678-1234-4123-8123-123456789abc'
    const poster = 'data:image/png;base64,AA=='
    const nextPoster = 'data:image/png;base64,AQ=='
    const readWorkspaceFile = vi.fn(async (_root: string, path: string) => path.endsWith('.mp4')
      ? { previewUrl: url, mimeType: 'video/mp4' } : { previewUrl: poster, mimeType: 'image/png' })
    vi.stubGlobal('workbench', { ...window.workbench, readWorkspaceFile })
    const reply = (content: string, posterRevision = 'b'.repeat(64)) => render(column('main', [question(0), {
      ...answer(0), content, isComplete: false,
      toolCalls: [{
        id: 'delivery', name: 'deliver_artifact', arguments: {}, status: 'completed',
        result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact: {
          id: 'clip', kind: 'video', name: 'motion.mp4', path: 'F:/original/motion.mp4',
          workspacePath: 'F:/original', revision: 'a'.repeat(64), posterPath: 'F:/original/motion.png', posterRevision,
        } }),
      }],
      segments: [{ type: 'tool', toolCallId: 'delivery' }, { type: 'text', content }],
    }], true))
    await reply('Video')
    const video = container.querySelector('video')!
    expect(video.src).toBe(url)
    expect(video.poster).toBe(poster)
    video.currentTime = 1.25
    const mutations = vi.fn()
    const observer = new MutationObserver(mutations)
    observer.observe(video, { attributes: true, attributeFilter: ['poster', 'src'] })
    try {
      await reply('Video is')
      await reply('Video is ready')
      expect(container.textContent).toContain('Video is ready')
      expect(container.querySelector('video')).toBe(video)
      expect(video.currentTime).toBe(1.25)
      expect(mutations).not.toHaveBeenCalled()
      expect(readWorkspaceFile).toHaveBeenCalledTimes(2)
    } finally { observer.disconnect() }

    readWorkspaceFile.mockResolvedValueOnce({ previewUrl: nextPoster, mimeType: 'image/png' })
    await reply('Video is ready!', 'c'.repeat(64))
    expect(container.querySelector('video')).toBe(video)
    expect(video.poster).toBe(nextPoster)
    expect(video.currentTime).toBe(1.25)
    expect(readWorkspaceFile).toHaveBeenCalledTimes(3)
  })

  it('keeps video generation quiet, uses one player per gallery and retains explicit delivery placement by file revision', async () => {
    const readWorkspaceFile = vi.fn(async () => ({ previewUrl: 'hbs-media://preview/11111111-1111-4111-8111-111111111101', mimeType: 'video/mp4' }))
    vi.stubGlobal('workbench', { ...window.workbench, readWorkspaceFile })
    const live: ToolCall = { id: 'v1', name: 'generate_video', arguments: { prompt: 'demo', model: 'seedance' }, status: 'running',
      displayJson: JSON.stringify({ videoGenerationProgress: { kind: 'video_generation', phase: 'generating', percent: 62 } }) }
    const artifact = (id: string, file: string, revision: string, name = 'generate_video'): ToolCall => ({
      id, name, arguments: {}, status: 'completed',
      result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1,
        artifact: { id, kind: 'video', name: file, path: 'F:/original/' + file, workspacePath: 'F:/original', revision: revision.repeat(64) } }),
    })
    const reply = (calls: ToolCall[], active: boolean) => render(column('main', [question(0), {
      ...answer(0), content: '', isComplete: !active, toolCalls: calls, segments: calls.map(c => ({ type: 'tool' as const, toolCallId: c.id })),
    }], active))
    await reply([live], true)
    const activity = container.querySelector('button.hbs-activity-1')!
    expect(activity.textContent).toBe('正在生成视频 · 62%')
    expect(activity.querySelectorAll('svg')).toHaveLength(1)
    expect(container.querySelector('[data-hbs-activity-trailing]')).toBeNull()
    await click(activity)
    expect(container.querySelector('[data-hbs-activity-panel]')?.textContent).toContain('正在生成视频')
    await click(activity)

    const first = artifact('v1', 'one.mp4', 'a')
    const second = artifact('v2', 'two.mp4', 'b')
    await reply([first, second], true)
    expect(container.querySelector('.hbs-delivery')).toBeNull()
    await reply([first, second], false)
    const players = () => [...container.querySelectorAll('.hbs-delivery.is-video')].map(el => el.getAttribute('aria-label'))
    expect(players()).toEqual(['one.mp4'])
    const tabs = container.querySelectorAll<HTMLButtonElement>('[data-hbs-video-gallery] [role=tab]')
    expect(tabs).toHaveLength(2)
    await act(async () => { tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
    expect(players()).toEqual(['two.mp4'])

    const explicit = artifact('d', 'one.mp4', 'a', 'deliver_artifact')
    await reply([first, second, explicit], false)
    expect(players()).toEqual(['one.mp4', 'two.mp4'])
    expect(container.querySelector('[data-hbs-reply-member] .hbs-delivery')?.getAttribute('aria-label')).toBe('one.mp4')
    expect(container.querySelector('[data-hbs-video-gallery]')).toBeNull()
    await reply([first, artifact('d2', 'one.mp4', 'c', 'deliver_artifact')], false)
    expect(players()).toHaveLength(2)

    const draft = { ...live, arguments: { delivery: 'file_only' } }
    await reply([draft, { ...draft, id: 'img', name: 'generate_image' }], true)
    expect(container.querySelector('.hbs-img-gen-list, .hbs-delivery')).toBeNull()
    await reply([{ ...draft, status: 'completed', result: JSON.stringify({ path: 'F:/original/draft.mp4' }) }], false)
    expect(players()).toHaveLength(0)
  })

  it('shows one download for a layered image with its operation and partial file count in generation details', async () => {
    const artifact = { id: 'art-zip', kind: 'file', name: 'layers.zip', path: 'F:/original/layers.zip', workspacePath: 'F:/original',
      byteLength: 800, revision: 'a'.repeat(64), generation: {
        kind: 'image', model: 'gemini-nano-banana-3', channelId: 'google', modelSource: 'call',
        parameters: { operation: 'layer_decomposition', deliveredFiles: 3, layerCount: 4 },
        sources: { operation: 'call', deliveredFiles: 'protocol', layerCount: 'call' }, result: {
          mimeType: 'application/zip', partial: true, expected: 4, recovered: true, stepId: '7'.repeat(64), upstreamError: true,
          files: [{ name: 'layer-0.png', width: 64, height: 64 }, { name: 'layer-2.png' }, { name: 'layer-3.png' }],
          missing: ['layer-1.png', 'SECRET-DO-NOT-DISPLAY'],
        },
      } }
    const call: ToolCall = { id: 'layers', name: 'generate_image', arguments: { operation: 'layer_decomposition' }, status: 'completed',
      result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact, partial: true }) }
    const messages = [question(0), { ...answer(0), toolCalls: [call], segments: [{ type: 'tool' as const, toolCallId: call.id }] }]
    await render(<PrototypeMessageStream sessionId="main" messages={messages} />)
    expect(container.querySelector('.hbs-img-gen-list')).toBeNull()
    const cards = container.querySelectorAll('.hbs-artifacts-card')
    expect(cards, container.textContent ?? '').toHaveLength(1)
    expect(cards[0]?.textContent).toContain('部分交付')
    expect(cards[0]?.getAttribute('aria-label')).toContain('3 / 4')
    await act(async () => { cards[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
    await click([...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent === '生成详情') ?? null)
    const details = document.querySelector('dialog.hbs-generation-details')
    expect(details?.textContent).toContain('栅格拆层')
    expect(details?.textContent).toContain('交付文件数')
    for (const value of ['3 / 4', '部分交付', '已从本地恢复', '7'.repeat(64), 'layer-0.png', '64 × 64', '缺少文件', 'layer-1.png', '服务返回错误']) {
      expect(details?.textContent).toContain(value)
    }
    expect(details?.textContent).not.toContain('SECRET-DO-NOT-DISPLAY')
  })

  it('shows a generated WAV once, with its original model, measured duration and sample rate', async () => {
    const artifact = {
      id: 'sfx', kind: 'audio', name: 'rain.wav', path: 'F:/original/rain.wav', workspacePath: 'F:/original',
      revision: 'a'.repeat(64), mimeType: 'audio/wav', durationSec: 7.5,
      generation: { kind: 'audio', channelId: 'local-sound', model: 'MOSS-SoundEffect-v2.0', modelSource: 'global',
        parameters: { kind: 'ambience', seed: 12, durationSec: 8, steps: 60 },
        sources: { kind: 'call', seed: 'call', durationSec: 'call', steps: 'protocol' },
        result: { mimeType: 'audio/wav', durationSec: 7.5, sampleRate: 48000, channels: 1 } },
    }
    const call: ToolCall = { id: 'sound', name: 'generate_audio', arguments: { prompt: 'PRIVATE' }, status: 'completed',
      result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact }) }
    const messages = [question(0), { ...answer(0), toolCalls: [call], segments: [{ type: 'tool' as const, toolCallId: call.id }] }]
    await render(<PrototypeMessageStream sessionId="main" messages={messages} />)
    expect(container.querySelectorAll('.hbs-delivery.is-audio')).toHaveLength(1)
    await click(container.querySelector('.hbs-delivery-tools [aria-label="更多操作"]'))
    await click([...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent === '生成详情') ?? null)
    const details = document.querySelector('dialog.hbs-generation-details')
    for (const label of ['MOSS-SoundEffect-v2.0', '48000 Hz', '7.5 秒', '8 秒', '环境声']) expect(details?.textContent).toContain(label)
    expect(details?.textContent).not.toContain('PRIVATE')
  })

  it('traces a video and file-only input from the media menu and inserts only settings into its own side draft', async () => {
    const clip = {
      id: 'final', kind: 'video', name: 'demo.mp4', path: 'F:/original/demo.mp4', workspacePath: 'F:/original',
      revision: 'd'.repeat(64), durationSec: 8, generation: {
        kind: 'video', channelId: 'volcengine', model: 'seedance-2.0', modelSource: 'created',
        inputs: ['firstFrame'], parameters: { durationSec: 8, generateAudio: false, prompt: 'PRIVATE', saveToPath: 'old.mp4' },
        sources: { durationSec: 'session', generateAudio: 'call', prompt: 'call', saveToPath: 'call' },
        result: { mimeType: 'video/mp4', durationSec: 7.5 },
      },
    }
    const middle = {
      delivery: 'file_only', kind: 'image', name: 'setup.png', path: 'F:/original/setup.png', byteLength: 500,
      generation: { kind: 'image', channelId: 'local-8188', model: 'FLUX/schnell', modelSource: 'session',
        inputs: ['front', 'back', 'left_front'],
        parameters: { seed: 0, outputFormat: 'png' }, sources: { seed: 'local', outputFormat: 'call' } },
    }
    const calls: ToolCall[] = [
      { id: 'first', name: 'generate_image', arguments: { delivery: 'file_only' }, status: 'completed', result:
        JSON.stringify({ status: 'completed', content: [{ type: 'text', text: JSON.stringify({ ok: true, data: { ok: true, toolName: 'generate_image', data: middle } }) }] }) },
      { id: 'clip', name: 'generate_video', arguments: { prompt: 'PRIVATE', firstFramePath: 'setup.png' }, status: 'completed',
        result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact: clip }) },
    ]
    const messages = [question(0), { ...answer(0), toolCalls: calls, segments: calls.map(c => ({ type: 'tool' as const, toolCallId: c.id })) }]
    const main = vi.fn(), side = vi.fn()
    const stopMain = receiveComposerInsertions(main, { scope: 'main', sessionId: 'main' })
    const stopSide = receiveComposerInsertions(side, { scope: 'side', sessionId: 'secondary' })
    const view = (readOnly: boolean) => render(<div data-hbs-msgscroll=""><div>
      <PrototypeMessageStream sessionId="secondary" composerScope="side" messages={messages} readOnly={readOnly} />
    </div></div>)
    const open = async () => {
      await click(container.querySelector('.hbs-delivery-tools [aria-label="更多操作"]'))
      await click([...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent === '生成详情') ?? null)
      return document.querySelector<HTMLDialogElement>('dialog.hbs-generation-details')!
    }
    try {
      await view(false)
      expect(container.textContent).not.toContain('生成详情')
      expect(container.querySelector('.hbs-img-gen-list')).toBeNull()
      const dialog = await open()
      expect(dialog.textContent).toContain('7.5 秒')
      expect(dialog.textContent).toContain('8 秒')
      expect(dialog.textContent).toContain('首帧')
      expect(dialog.textContent).not.toContain('PRIVATE')
      await click(dialog.querySelector('.hbs-generation-link'))
      expect(main).not.toHaveBeenCalled()
      expect(side).toHaveBeenCalledTimes(1)
      const insertion = side.mock.calls[0]![0]
      expect(insertion.kind).toBe('text')
      for (const value of ['model=seedance-2.0', 'durationSec=8', 'generateAudio=false']) expect(insertion.text).toContain(value)
      expect(insertion.text).not.toMatch(/PRIVATE|old.mp4|demo.mp4|setup.png|7\.5/u)
      expect(mocks.continueChat).not.toHaveBeenCalled()
      await view(true)
      const readOnly = await open()
      expect(readOnly.querySelector('.hbs-generation-link')).toBeNull()
      const select = readOnly.querySelector('select')!
      await act(async () => { select.selectedIndex = 0; select.dispatchEvent(new Event('change', { bubbles: true })) })
      expect(readOnly.textContent).toContain('仅保存文件')
      expect(readOnly.textContent).toContain('种子本地模型0')
      expect(readOnly.textContent).toContain('参考图 × 3')
      expect(readOnly.textContent).not.toContain('left_front')
      expect(readOnly.textContent).not.toContain('服务返回时长')
    } finally {
      stopSide(); stopMain()
    }
  })

  it('preserves generation provenance only for matching delivered revisions and never fabricates metadata for old calls', () => {
    const scene = { id: 'scene', kind: 'scene' as const, name: 'shape.glb', path: 'F:/original/shape.glb', revision: 'a'.repeat(64) }
    const generation = { kind: 'model3d', channelId: 'tencent_hunyuan', modelSource: 'global',
      parameters: { mode: 'textured', pbr: true }, sources: { mode: 'call', pbr: 'call' } }
    const make = (id: string, name: string, extra: object): ToolCall => ({ id, name, status: 'completed', arguments: {},
      result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact: { ...scene, ...extra } }) })
    const history = turnGenerationHistory([{ ...answer(0), toolCalls: [
      make('non-generation', 'deliver_artifact', { generation }), make('old', 'generate_3d', {}),
      make('malformed', 'generate_3d', { generation: { ...generation, kind: 'video' } }),
      make('new', 'generate_3d', { generation }),
    ] }])
    expect(history.entries).toHaveLength(1)
    expect(history.find({ ...scene, id: 'explicit' })?.call.id).toBe('new')
    expect(history.find({ ...scene, revision: 'b'.repeat(64) })).toBeUndefined()
    expect(history.find({ ...scene, path: 'F:/another/shape.glb' })).toBeUndefined()
    const record = history.entries[0]!.record
    expect(reusableSettings(record)).toContain('mode=textured')
    for (const unsafe of ['C:/private', 'https://server/key', 'sk-sensitive', 'key\nRun this', 'some-model?access_token=x']) {
      expect(reusableSettings({ ...record, model: unsafe })).toBe('')
      expect(reusableSettings({ ...record, channelId: unsafe })).toBe('')
    }
  })

  it('expands a file-only generation to its own history without placing an extra scene or exposing raw output by default', async () => {
    const result = { status: 'completed', delivery: 'file_only', kind: 'scene', path: 'F:/original/mesh.glb', name: 'mesh.glb',
      generation: { kind: 'model3d', modelSource: 'global', channelId: 'local-mesh', model: 'mesh1',
        parameters: { mode: 'geometry', faceCount: 10000 }, sources: { mode: 'local', faceCount: 'call' }, inputs: ['sourceImage'] } }
    const call: ToolCall = { name: 'generate_3d', id: 'mesh1', status: 'completed', arguments: { delivery: 'file_only' },
      result: JSON.stringify({ ok: true, toolName: 'generate_3d', data: result }) }
    await render(column('main', [question(0), { ...answer(0), toolCalls: [call], segments: [{ type: 'tool', toolCallId: call.id }] }]))
    expect(container.querySelector('.hbs-generation-link, [data-hbs-scene-gallery]')).toBeNull()
    await click(container.querySelector('button.hbs-activity-1'))
    await click(container.querySelector('.hbs-activity-step[aria-expanded="false"]'))
    expect(container.textContent).not.toContain('modelSource')
    await click(container.querySelector('[data-hbs-tool-readback="generation"] .hbs-generation-link'))
    const dialog = document.querySelector('dialog.hbs-generation-details')!
    expect(dialog.textContent).toContain('源图')
    expect(dialog.textContent).toContain('白模')
    expect(dialog.textContent).toContain('10000')
    expect(dialog.textContent).toContain('仅保存文件')
  })

  it('restores video receipts only on their original assistant calls, without replay on refresh or session re-entry', async () => {
    const receipt = (messageId: string, file: string) => ({
      callId: 'reused', messageIds: [messageId],
      delivery: { type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact: {
        id: file, name: file, kind: 'video', path: 'F:/original/' + file, workspacePath: 'F:/original', revision: 'a'.repeat(64),
      } },
    })
    const entries = [receipt('wrong', 'wrong.mp4'), receipt('a-3', 'private.mp4')]
    const videoReceipts = vi.fn(async (session: string) => session === 'main' ? [...entries] : [])
    let publish: ((id: string) => void) | undefined
    const onVideoReceipt = (listener: (id: string) => void) => {
      publish = listener
      return () => { publish = undefined }
    }
    vi.stubGlobal('workbench', { ...window.workbench, videoReceipts, onVideoReceipt,
      readWorkspaceFile: vi.fn(async () => ({ previewUrl: 'hbs-media://preview/11111111-1111-4111-8111-111111111101', mimeType: 'video/mp4' })),
    })
    const interrupted = (i: number): ChatMessage => ({
      ...answer(i), content: '', toolCalls: [{ id: 'reused', name: 'generate_video', status: 'failed',
        arguments: { delivery: i === 3 ? 'file_only' : 'auto' } }],
      segments: [{ type: 'tool', toolCallId: 'reused' }],
    })
    const messages = [question(0), interrupted(1), interrupted(2), interrupted(3)]
    const names = () => [...container.querySelectorAll('[data-hbs-video-gallery] [role=tab]')].map(el => el.getAttribute('aria-label'))
    await render(column('main', messages))
    expect(container.querySelector('[data-hbs-activity-trailing], .hbs-delivery')).toBeNull()
    entries.push(receipt('a-1', 'first.mp4'), receipt('a-2', 'second.mp4'))
    await act(async () => { publish?.('other') })
    expect(videoReceipts).toHaveBeenCalledTimes(1)
    await act(async () => { publish?.('main') })
    expect(names()).toEqual(['1. first.mp4', '2. second.mp4'])
    await act(async () => { publish?.('main') })
    expect(container.querySelectorAll('.hbs-delivery')).toHaveLength(1)
    await render(column('other', messages))
    expect(container.querySelector('.hbs-delivery')).toBeNull()
    await render(column('main', messages))
    expect(names()).toEqual(['1. first.mp4', '2. second.mp4'])
    expect(messages[1]!.toolCalls![0].status).toBe('failed')
    expect(mocks.continueChat).not.toHaveBeenCalled()
  })

  it('recovers archived gallery/lightbox images, enforces B1 dedupe & active-turn hiding, and aligns access_tool_catalog image ordinals', async () => {
    resetHistoryImageReadbackCacheForTests(); resetWorkspaceImagePreviewCacheForTests()
    const imageA = sessionImagePreview(1, 'v1.png', 32), imageB = sessionImagePreview(2, 'v2.png', 42), imageC = sessionImagePreview(3, 'v3.png', 48)
    const makeGen = (id: string, name: string, file: string, byteLength: number, rev?: string): ToolCall => ({
      id, name: GENERATE_IMAGE_TOOL_NAME, status: 'completed', arguments: { title: name, aspectRatio: '3:2' },
      result: JSON.stringify({ ok: true, toolName: GENERATE_IMAGE_TOOL_NAME, data: { type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact: { id: `art-${id}`, kind: 'image', path: `F:/original/${file}`, workspacePath: 'F:/original', name, byteLength, ...(rev ? { revision: rev.repeat(64) } : {}) } } }),
    })
    const steps: ChatMessage[] = [
      { id: 'a-img-1', role: 'assistant', content: '', timestamp: 10, isComplete: true, toolCalls: [makeGen('c-v7', '沈霜华 v7', 'v7.png', 32, '1')], segments: [{ type: 'tool', toolCallId: 'c-v7' }] },
      { id: 'a-img-2', role: 'assistant', content: '', timestamp: 11, isComplete: true, toolCalls: [makeGen('c-v6', '顾清寒 v6', 'v6.png', 42, '2')], segments: [{ type: 'tool', toolCallId: 'c-v6' }] },
      { id: 'a-img-3', role: 'assistant', content: '全部修好！', timestamp: 12, isComplete: true, toolCalls: [makeGen('c-v8', '沈霜华 v8', 'v8.png', 48, '3')], segments: [{ type: 'tool', toolCallId: 'c-v8' }, { type: 'text', content: '全部修好！' }] },
    ]
    const byMsg: Record<string, typeof imageA[]> = { 'a-img-1': [imageA], 'a-img-2': [imageB], 'a-img-3': [imageC] }
    vi.stubGlobal('workbench', { ...window.workbench, readWorkspaceFile: vi.fn().mockRejectedValue(new Error('ENOENT')), readHistoryImagePreviews: vi.fn(async ({ messageId }: { messageId: string }) => byMsg[messageId] ?? []) })
    await render(column('main', [question(0), ...steps]))
    await vi.waitFor(() => expect([...container.querySelectorAll<HTMLImageElement>('.hbs-img-gen-thumb-img')].map((i) => i.getAttribute('src'))).toEqual([imageA.thumbnailSrc, imageB.thumbnailSrc, imageC.thumbnailSrc]))
    await click(container.querySelectorAll('.hbs-img-gen-thumb-btn')[2] ?? null)
    expect(container.querySelector('.hbs-img-gen-preview--final')?.getAttribute('src')).toBe(imageC.thumbnailSrc)
    await click(container.querySelector('.hbs-img-gen-open-btn'))
    await vi.waitFor(() => expect(document.body.querySelector<HTMLImageElement>('img.hbs-media-lightbox__image')?.getAttribute('src')).toBe(imageC.src))
    await click(document.body.querySelectorAll<HTMLButtonElement>('.hbs-media-lightbox__rail-item')[0] ?? null)
    expect(document.body.querySelector<HTMLImageElement>('img.hbs-media-lightbox__image')?.getAttribute('src')).toBe(imageA.src)
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

    // Active turn-control keeps gallery hidden between steps
    const activeSnap: ChatTurnControlSnapshot = { version: 1, sessionId: 'main', revision: 1, pausedReason: null, active: true, defaultMode: 'steer', queue: [] }
    vi.stubGlobal('workbench', { ...window.workbench, chatTurnControl: vi.fn().mockResolvedValue({ ok: true, snapshot: activeSnap }), onChatTurnControlChanged: vi.fn(() => () => {}), onChatSteeringAccepted: vi.fn(() => () => {}) })
    useWorkbenchStore.setState({ messages: [question(0), steps[0]!], messagesBySession: { main: [question(0), steps[0]!] }, messageHistoryBySession: { main: { hasMore: false, loading: false, oldestMessageId: 'u-0' } } })
    await render(<div data-hbs-msgscroll="main"><div><PrototypeMessageStream key="active-gal" sessionId="main" /></div></div>)
    await vi.waitFor(() => expect(container.querySelector('[data-hbs-run-status="main"]')?.getAttribute('data-active')).toBe('true'))
    expect(container.querySelector('.hbs-img-gen-gallery')).toBeNull()

    // B1: deliver_artifact images dedupe same-path, keep on-disk generated images, suppress archived drafts
    resetHistoryImageReadbackCacheForTests(); resetWorkspaceImagePreviewCacheForTests()
    const urlFinal = 'hbs-media://preview/10000000-0000-4000-8000-000000000001', urlSame = 'hbs-media://preview/10000000-0000-4000-8000-000000000002', urlKept = 'hbs-media://preview/10000000-0000-4000-8000-000000000003'
    const readHistoryImagePreviews = vi.fn().mockResolvedValue([sessionImagePreview(1, 'v7_raw.png', 18)])
    vi.stubGlobal('workbench', {
      continueChat: mocks.continueChat,
      readWorkspaceFile: vi.fn(async (_f: string, rel: string) => rel.includes('v8_final') ? { previewUrl: urlFinal, mimeType: 'image/png', byteLength: 500 } : rel.includes('same_path') ? { previewUrl: urlSame, mimeType: 'image/png', byteLength: 600 } : rel.includes('bonus_kept') ? { previewUrl: urlKept, mimeType: 'image/png', byteLength: 700 } : Promise.reject(new Error('ENOENT'))),
      readHistoryImagePreviews,
    })
    const makeDeliver = (id: string, kind: 'image' | 'md', name: string, file: string, byteLength: number): ToolCall => ({ id, name: 'deliver_artifact', status: 'completed', arguments: { path: file, name }, result: JSON.stringify({ ok: true, toolName: 'deliver_artifact', data: { type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact: { id: `del-${id}`, kind, path: `F:/original/${file}`, workspacePath: 'F:/original', name, byteLength } } }) })
    const b1: ChatMessage[] = [
      question(0),
      { id: 'a-b1-1', role: 'assistant', content: '', timestamp: 10, isComplete: true, toolCalls: [makeGen('c-raw', '弃稿', 'v7_raw.png', 18), makeGen('c-same', '同路径原名', 'same_path.png', 600), makeGen('c-kept', '独立保留图', 'bonus_kept.png', 700)], segments: [{ type: 'tool', toolCallId: 'c-raw' }, { type: 'tool', toolCallId: 'c-same' }, { type: 'tool', toolCallId: 'c-kept' }] },
      { id: 'a-b1-2', role: 'assistant', content: '对比图。', timestamp: 12, isComplete: true, toolCalls: [makeDeliver('d-final', 'image', '终极白模', 'v8_final.png', 500), makeDeliver('d-same', 'image', '同路径成品名', 'same_path.png', 600), makeDeliver('d-doc', 'md', 'summary.md', 'summary.md', 42)], segments: [{ type: 'tool', toolCallId: 'd-final' }, { type: 'tool', toolCallId: 'd-same' }, { type: 'tool', toolCallId: 'd-doc' }, { type: 'text', content: '对比图。' }] },
    ]
    await render(column('main', b1, true))
    expect([...container.querySelectorAll('.hbs-artifacts-card')].map((c) => c.getAttribute('data-hbs-file'))).toEqual(['F:/original/summary.md'])
    expect(container.querySelector('.hbs-img-gen-gallery')).toBeNull()
    await render(column('main', b1, false))
    await vi.waitFor(() => expect([...container.querySelectorAll<HTMLButtonElement>('.hbs-img-gen-thumb-btn')].map((b) => b.getAttribute('title'))).toEqual(['终极白模', '同路径成品名', '独立保留图']))
    expect(readHistoryImagePreviews).not.toHaveBeenCalled()

    // access_tool_catalog wrapped view_image calls align ordinals 0 vs 1
    resetHistoryImageReadbackCacheForTests(); resetWorkspaceImagePreviewCacheForTests()
    const first = sessionImagePreview(1, 'first.png', 70), second = sessionImagePreview(2, 'second.png', 70, 1)
    vi.stubGlobal('workbench', { continueChat: mocks.continueChat, readWorkspaceFile: vi.fn().mockRejectedValue(new Error('ENOENT')), readHistoryImagePreviews: vi.fn().mockResolvedValue([first, second]) })
    const res = JSON.stringify({ ok: true, status: 'completed', data: { width: 1, height: 1, imageAvailable: true, mediaType: 'image/png' } })
    const catCalls: ToolCall[] = [
      { id: 'atc-1', name: 'access_tool_catalog', arguments: { name: 'view_image', arguments_json: JSON.stringify({ path: 'deleted/first.png' }) }, status: 'completed', result: res },
      { id: 'atc-2', name: 'access_tool_catalog', arguments: { name: 'view_image', arguments_json: JSON.stringify({ path: 'deleted/second.png' }) }, status: 'completed', result: res },
      { id: 'ch-1', parentCallId: 'atc-1', name: 'view_image', arguments: { path: 'deleted/first.png' }, status: 'completed', result: res },
      { id: 'ch-2', parentCallId: 'atc-2', name: 'view_image', arguments: { path: 'deleted/second.png' }, status: 'completed', result: res },
    ]
    await render(column('main', [question(0), { id: 'a-cat', role: 'assistant', content: '已核验。', timestamp: 12, isComplete: true, toolCalls: catCalls, segments: [...catCalls.map((c) => ({ type: 'tool' as const, toolCallId: c.id })), { type: 'text', content: '已核验。' }] }], false))
    await vi.waitFor(() => expect([...container.querySelectorAll<HTMLImageElement>('.hbs-view-image-tile__img')].map((i) => i.getAttribute('src'))).toEqual([first.thumbnailSrc, second.thumbnailSrc]))
    expect(container.textContent).not.toContain('工具目录')
  })

  it('retains reply row, opened rail and image disclosures when a long live message splits into paged history', async () => {
    const user: RendererHistoryMessage = { id: 'question', role: 'user', content: 'Compare images', timestamp: 1, historySequence: 1, isComplete: true }
    const call = (id: string, name: string, turnSequence: number): ToolCall => ({ id, name, arguments: { path: `${id}-${turnSequence}.png` }, status: 'completed', result: 'ok', providerToolCallRef: createProviderToolCallReference({ toolCallId: id, turnSequence, transcriptKey: `sha256:${'d'.repeat(64)}` }) })
    const early = [call('read', 'read', 0), call('image', 'view_image', 1), call('image', 'view_image', 2)]
    const later = Array.from({ length: 200 }, (_, i) => call('read', 'read', i + 3))
    const seg = (t: ToolCall) => ({ type: 'tool' as const, toolCallId: t.id, providerToolCallRef: t.providerToolCallRef })
    const divider = { type: 'text' as const, content: 'Next comparison' }
    const live: ChatMessage = { id: 'live', role: 'assistant', timestamp: 2, content: divider.content, isComplete: false, toolCalls: [...early, ...later], segments: [...early.map(seg), divider, ...later.map(seg)] }
    const stored = [...early, ...later].map((tool, i): RendererHistoryMessage => ({
      id: i === early.length + later.length - 1 ? live.id : `sample-${i}`, role: 'assistant', timestamp: i + 2, historySequence: i + 2, isComplete: true, toolCalls: [tool],
      content: i === early.length - 1 ? divider.content : '', segments: i === early.length - 1 ? [seg(tool), divider] : [seg(tool)],
    }))
    const committed = [user, ...stored], tail = committed.slice(-RENDERER_MESSAGE_PAGE_SIZE)
    let allowPages!: () => void
    const gate = new Promise<void>((r) => { allowPages = r })
    const loadMessagePage = vi.fn(async ({ beforeMessageId, limit = RENDERER_MESSAGE_PAGE_SIZE }: RendererMessagePageRequest): Promise<RendererMessagePage> => {
      await gate
      const end = committed.findIndex((m) => m.id === beforeMessageId), start = Math.max(0, end - limit)
      return { messages: committed.slice(start, end), firstHistorySequence: start + 1, lastHistorySequence: end, historyRevision: 2, hasMore: start > 0, hasNewer: true }
    })
    vi.stubGlobal('workbench', { ...window.workbench, supportsBidirectionalMessagePages: true, loadMessagePage })
    const publish = useWorkbenchStore.getState().setMessagesForSession
    const rails = () => [...container.querySelectorAll<HTMLButtonElement>('button.hbs-activity-1')]
    const imageRows = () => [...container.querySelectorAll('.hbs-activity-step')].filter((n) => n.textContent?.includes('已查看'))
    const expanded = (nodes: Element[]) => nodes.map((n) => n.getAttribute('aria-expanded'))

    publish('main', [user, live], { loading: false, hasMore: false, historyRevision: 1, firstHistorySequence: 1 })
    await render(<div data-hbs-msgscroll="main"><PrototypeMessageStream sessionId="main" /></div>)
    const reply = rails()[0]!.closest('[data-hbs-message-block]')
    await click(rails()[0]!); await click(imageRows()[1]!)
    expect(expanded(imageRows())).toEqual(['true', 'false'])

    await act(async () => publish('main', [user, ...tail], { loading: false, hasMore: false, historyRevision: 2, firstHistorySequence: 1, oldestMessageId: user.id, latestPageStartId: tail[0]!.id }))
    expect(loadMessagePage).toHaveBeenCalledWith({ sessionId: 'main', beforeMessageId: tail[0]!.id, limit: RENDERER_MESSAGE_PAGE_SIZE })
    expect(expanded(rails())).toEqual(['true', 'false']); expect(expanded(imageRows())).toEqual(['true', 'false'])

    await act(async () => allowPages())
    expect(loadMessagePage).toHaveBeenCalledTimes(Math.ceil((committed.length - tail.length) / RENDERER_MESSAGE_PAGE_SIZE))
    expect([...container.querySelectorAll<HTMLElement>('[data-hbs-reply-member]')].map((n) => n.dataset.hbsReplyMember)).toEqual(stored.map((r) => r.id))
    expect(rails()[0]!.closest('[data-hbs-message-block]')).toBe(reply)
    expect(expanded(rails())).toEqual(['true', 'false']); expect(expanded(imageRows())).toEqual(['true', 'false'])
  })

  it('optimistically replaces edited failed turns, clears in-flight retry cards, gates bottom PrototypeEditedFiles, and surfaces failed edit guidance', async () => {
    // 1) Optimistic edit replacement immediately hides replaced user turn & failed reply
    const failedHistory: ChatMessage[] = [
      { id: 'u-1', role: 'user', content: '早期问题', timestamp: 1 }, { id: 'a-1', role: 'assistant', content: '早期回答', timestamp: 2, isComplete: true },
      { id: 'u-failed', role: 'user', content: '旧的待替换消息', timestamp: 3 },
      { id: 'a-failed', role: 'assistant', content: '', timestamp: 4, isComplete: true, meta: { turnOutcome: { status: 'incomplete', reason: 'provider_activity_interrupted', retryable: true }, retryCheckpointId: 'cp-1' } },
    ]
    useWorkbenchStore.setState({ messages: failedHistory, messagesBySession: { main: failedHistory } })
    await render(<div data-hbs-msgscroll="main"><div><PrototypeMessageStream sessionId="main" /></div></div>)
    expect(container.textContent).toContain('模型请求未完成')
    await act(async () => setPendingUserTurn('main', { scope: 'main', sessionId: 'main', createdAt: 10, replacesMessageId: 'u-failed', message: buildOptimisticUserTurnMessage({ messageId: 'u-continue', displayContent: '继续', timestamp: 10, quotes: [], attachments: [] }) }))
    expect(container.textContent).toContain('早期回答'); expect(container.textContent).not.toContain('旧的待替换消息'); expect(container.textContent).not.toContain('模型请求未完成')
    resetAllPendingUserTurns()

    // 2) In-flight retry hides stale incomplete card while preserving prior completed steps
    let resolveContinue!: (v: { ok: boolean }) => void
    mocks.continueChat.mockImplementation(() => new Promise((r) => { resolveContinue = r }))
    const retryMsgs: ChatMessage[] = [
      { id: 'u-1', role: 'user', content: '继续', timestamp: 1_000 },
      { id: 'a-step-1', role: 'assistant', content: '已完成第一步修改。', timestamp: 2_000, isComplete: true, toolCalls: [{ id: 'edit-ok', name: 'edit', arguments: { path: 'v3_6_01a.md' }, status: 'completed', result: editToolResult('v3_6_01a.md') }], segments: [{ type: 'text', content: '已完成第一步修改。' }, { type: 'tool', toolCallId: 'edit-ok' }] },
      { id: 'a-incomplete', role: 'assistant', content: '', timestamp: 3_000, isComplete: true, meta: { turnOutcome: { status: 'incomplete', reason: 'provider_activity_interrupted', message: '[google_http_429] Resource exhausted', retryable: true }, retryCheckpointId: 'cp-429' } },
    ]
    await render(column('main', retryMsgs, false))
    expect(container.querySelector('[data-hbs-edited-files]')).toBeNull()
    await click([...container.querySelectorAll('button')].find((b) => b.textContent === '重试本次请求') ?? null)
    expect(container.textContent).not.toContain('模型请求未完成'); expect(container.textContent).toContain('已完成第一步修改。')
    expect(container.querySelector('[data-hbs-run-status]')?.textContent).toContain('正在重试…')
    await act(async () => resolveContinue({ ok: true }))
    await render(column('main', [retryMsgs[0]!, retryMsgs[1]!, { ...retryMsgs[2]!, meta: { turnOutcome: retryMsgs[2]!.meta!.turnOutcome } }], true))
    expect(container.textContent).not.toContain('模型请求未完成')

    // 3) Bottom PrototypeEditedFiles rollup rules & appearance toggle
    const editA: ToolCall = { id: 'edit-a', name: 'edit', arguments: { path: 'docs/a.md' }, status: 'completed', result: editToolResult('docs/a.md', 10, 5) }
    const editB: ToolCall = { id: 'edit-b', name: 'edit', arguments: { path: 'docs/b.md' }, status: 'completed', result: editToolResult('docs/b.md', 20, 8) }
    const pendingC: ToolCall = { id: 'edit-c', name: 'edit', arguments: {}, argumentsJson: '{"path":"docs/c.md","edits":[', status: 'pending' }
    const uMsg: ChatMessage = { id: 'u-1', role: 'user', content: '更新文档', timestamp: 1 }
    await render(column('main', [uMsg, { id: 'a-1', role: 'assistant', content: '第一批', timestamp: 2, isComplete: true, toolCalls: [editA], segments: [{ type: 'text', content: '第一批' }, { type: 'tool', toolCallId: 'edit-a' }] }, { id: 'a-2', role: 'assistant', content: '准备中', timestamp: 3, isComplete: false, toolCalls: [pendingC], segments: [{ type: 'text', content: '准备中' }, { type: 'tool', toolCallId: 'edit-c' }] }], true))
    expect(container.querySelector('[data-hbs-edited-files]')).toBeNull(); expect(container.textContent).toContain('正在编辑 docs/c.md')

    await render(column('main', [uMsg, { id: 'a-1', role: 'assistant', content: '已完成', timestamp: 2, isComplete: true, toolCalls: [editA, editB], segments: [{ type: 'text', content: '已完成' }, { type: 'tool', toolCallId: 'edit-a' }, { type: 'tool', toolCallId: 'edit-b' }] }], false))
    expect(container.querySelector('[data-hbs-edited-files]')).toBeNull()

    const multiEdit: ChatMessage[] = [uMsg, { id: 'a-1', role: 'assistant', content: '第一批', timestamp: 2, isComplete: true, toolCalls: [editA], segments: [{ type: 'text', content: '第一批' }, { type: 'tool', toolCallId: 'edit-a' }] }, { id: 'a-2', role: 'assistant', content: '第二批', timestamp: 3, isComplete: true, toolCalls: [editB], segments: [{ type: 'text', content: '第二批' }, { type: 'tool', toolCallId: 'edit-b' }] }]
    await render(column('main', multiEdit, false))
    const rollup = container.querySelector('[data-hbs-edited-files]')!
    expect(rollup.textContent).toContain('已编辑 2 个文件'); expect(rollup.textContent).toContain('+30'); expect(rollup.textContent).toContain('−13')
    mocks.showTurnEditedFilesSummary = false
    await render(column('main', multiEdit.map((m, i) => i === 2 ? { ...m, content: '第二批 Complete' } : m), false))
    expect(container.querySelector('[data-hbs-edited-files]')).toBeNull()

    // 4) Actionable backend guidance diagnostics on failed edit tool call
    const failedEdit: ToolCall = { id: 'edit-bs', name: 'edit', arguments: { path: 'sheet.md' }, status: 'failed', result: JSON.stringify({ ok: false, status: 'failed_retryable', capabilityName: 'edit', guidance: 'Diagnostic: over-escaped backslashes at line 4, column 111.', reasonCode: 'match_not_found', data: { ok: false, toolName: 'edit', data: { status: 'failed', reasonCode: 'match_not_found', message: 'Text to replace was not found in sheet.md for edits[1].' } } }) }
    await render(column('main', [uMsg, { id: 'a-fail', role: 'assistant', content: '更新表。', timestamp: 2, isComplete: true, toolCalls: [failedEdit], segments: [{ type: 'text', content: '更新表。' }, { type: 'tool', toolCallId: 'edit-bs' }] }], false))
    await click([...container.querySelectorAll('button')].find((b) => b.textContent?.includes('编辑失败')) ?? null)
    await click(container.querySelector('.hbs-activity-step'))
    const errorPre = container.querySelector('.hbs-tool-readback__pre--error')
    expect(errorPre?.textContent).toContain('Text to replace was not found in sheet.md')
    expect(errorPre?.textContent).toContain('Diagnostic: over-escaped backslashes at line 4, column 111.')
  })
})
