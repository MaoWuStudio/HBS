// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import type { AgentExecutionStatus, AgentTask } from '@shared/agents/agentTasks'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { createTranslator } from '@shared/i18n/core'
import type { ProviderUsageMetadata } from '@shared/providers/messageMetadata'
import { normalizeProviderActivity } from '@shared/providers/providerActivity'
import { buildToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import { TODO_WRITE_TOOL_NAME } from '@shared/runtime/runtimeTodoContracts'
import type { RuntimeTodoProgressRow, RuntimeTodoStatus } from '@shared/runtime/runtimeTodos'
import type { StageWorkflow } from '@shared/workflows/stageWorkflows'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import { groupActivityRenderSteps } from './activityDisplayGrouping'
import { describeActivityRun, describeActivityStep, extractThinkingSummaryHeadline } from './activityRunSummary'
import type { ActivityTimelineItem } from './chatRenderParts'
import {
  DIFF_BLOCK_INLINE_PREVIEW_MAX_LINES,
  parseDiffBlock,
  parseDiffBlockPreview,
} from './chatRichContent'
import { hasInFlightAssistantActivity } from './chatSessionActivity'
import { pickRuntimeTodoCurrentRow } from './runtimeTodoActivityPreview'
import { parseToolResultRecord, readCompletedToolData } from './toolResultReadback'
import { countTurnOutputTokens } from './turnOutputTokens'

describe('describeActivityRun', () => {
  const t = createTranslator('zh-CN')
  const call = (id: string, name: string, args: Record<string, unknown>, status: ToolCall['status'] = 'completed'): ToolCall => ({
    id, name, arguments: args, status, ...(status === 'completed' || status === 'failed' ? { result: 'ok' } : {}),
  })
  const thinking = (key: string, content = 'thinking'): ActivityTimelineItem => ({ type: 'thinking', key, content, inline: true })
  const tool = (toolCall: ToolCall): ActivityTimelineItem => ({ type: 'tool-call', key: `tool-${toolCall.id}`, toolCall })
  const group = (toolCalls: ToolCall[]): ActivityTimelineItem => ({ type: 'tool-group', key: `group-${toolCalls[0].id}`, toolCalls })
  const agent = (id: string, status: AgentExecutionStatus, waitReason?: 'approval' | 'question'): AgentTask => ({
    id, rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: `spawn-${id}`, childSessionId: `child-${id}`,
    title: `Inspect ${id}`, prompt: `Inspect ${id}`, provider: 'xai', model: 'grok-4.7', createdAt: 1, updatedAt: 2, revision: 1,
    executions: [{ id: `execution-${id}`, requestId: `request-${id}`, prompt: `Inspect ${id}`, status, createdAt: 1, ...(waitReason ? { waitReason } : {}) }],
  })
  const delegated = (task: AgentTask, id = task.spawnCallId, continuing = false): ToolCall => ({
    ...call(id, 'dispatch_agent_task', continuing ? { task_id: task.id, prompt: 'Continue' } : { title: task.title, prompt: task.prompt }),
    result: JSON.stringify({ ok: true, data: { task, receipt: 'accepted' } }),
  })

  it('names direct and wrapped MCP calls in each phase, with diagnostic and server-aware aggregation', () => {
    const mcp = { serverId: 'index', serverName: 'Codegraph', toolName: 'codegraph_explore' }
    const direct = { ...call('a', 'mcp_' + 'a'.repeat(32), {}), displayJson: JSON.stringify({ mcp }) }
    expect(describeActivityStep(direct, t).completed).toBe('Codegraph · codegraph_explore')
    expect(describeActivityRun([tool(direct)], t).title).toBe('已使用 Codegraph · codegraph_explore')
    expect(describeActivityRun([tool({ ...direct, status: 'pending' })], t).title).toBe('正在调用 Codegraph · codegraph_explore')
    expect(describeActivityRun([group([direct, { ...direct, id: 'b' }])], t).title).toBe('已使用 Codegraph')
    const wrapped = call('c', 'access_mcp_service', { action: 'call', server_id: 'notes-app', tool_name: 'find' })
    expect(describeActivityStep(wrapped, t).completed).toBe('Notes App · find')
    expect(describeActivityRun([group([direct, wrapped])], t).title).toBe('已使用 2 项外部工具')
    expect(describeActivityRun([tool({ ...wrapped, status: 'failed' })], t).title).toBe('调用失败：Notes App · find')
    expect(describeActivityRun([tool({ ...direct, status: 'failed', result: '{"diagnostic":{"kind":"needs-auth","completion":"rejected"}}' })], t).title).toBe('MCP 需要认证')
    expect(describeActivityStep(call('l', 'access_mcp_service', { action: 'list', server_id: 'notes-app' }), t).completed).toContain('查看服务工具列表 Notes App')
  })

  it('keeps MCP groups inside the same server, tool and parent, across no approval or unfinished calls', () => {
    const entry = (id: string, serverId: string, toolName: string, parentCallId?: string): ToolCall => ({
      ...call(id, 'mcp_' + 'b'.repeat(32), {}), parentCallId,
      displayJson: JSON.stringify({ mcp: { serverId, serverName: 'Same visible name', toolName } }),
    })
    const calls = [entry('1', 'a', 'lookup'), entry('2', 'b', 'lookup'), entry('3', 'b', 'other'),
      entry('4', 'b', 'other', 'child'), entry('5', 'b', 'other', 'child'), entry('6', 'b', 'other', 'child'),
      { ...entry('7', 'b', 'other', 'child'), status: 'running' as const }]
    expect(groupActivityRenderSteps(calls, item => item.id === '6').map(grouped =>
      grouped.kind === 'single' ? grouped.call.id : grouped.calls.map(item => item.id))).toEqual(['1', '2', '3', ['4', '5'], '6', '7'])
  })

  it('counts skill IDs across resources and follows the live step until completion', () => {
    const first = call('a', 'skills_read', { id: 'writer', resource: 'refs/outline.md' })
    const second = call('b', 'skills_read', { id: 'writer', resource: 'other.md' })
    expect(describeActivityStep(first, t).completed).toBe('已读取技能 writer · outline.md')
    expect(describeActivityStep({ ...first, status: 'failed' }, t).failed).toBe('读取技能失败：writer · outline.md')
    expect(describeActivityRun([group([first, second])], t).title).toBe('已读取 1 项技能')
    const pending = call('b', 'skills_read', {}, 'pending')
    expect(describeActivityRun([tool(pending)], t).title).toBe('正在准备读取技能')
    expect(describeActivityRun([tool({ ...pending, argumentsJson: '{"id":"books","resource":"ref/chapter.md",' })], t).title).toBe('正在读取技能 books · chapter.md')
    const tail = thinking('think')
    const editing = call('e', 'apply_patch', {}, 'running')
    expect(describeActivityRun([tail, tool(editing)], t, { streaming: true }).kind).toBe('edit')
    expect(describeActivityRun([tool(editing), tail], t, { streaming: true }).kind).toBe('thinking')
    expect(describeActivityRun([tool(first), tool({ ...editing, status: 'failed' }), tail], t).kind).toBe('edit')
  })

  it.each([
    ['skills_list', { query: 'docs' }, 'skill', '正在查找技能 docs'],
    ['skills_list', {}, 'skill', '正在查看可用技能'],
    ['manage_skills', { action: 'set_enabled', enabled: false, installationId: 'books' }, 'skill', '正在停用技能 books'],
    ['manage_schedule', { action: 'resume', title: '日报' }, 'schedule', '正在恢复定时任务 日报'],
    ['create_goal', { objective: '审校' }, 'goal', '正在创建目标 审校'],
    ['manage_ollama', {}, 'settings', '正在管理 Ollama'],
    ['manage_plugins', {}, 'settings', '正在管理插件'],
    ['list_task_activity', { kind: 'worktrees' }, 'agent', '正在查看任务工作树'],
    ['followup_agent_task', { target: './writer' }, 'agent', '正在继续子任务 ./writer'],
    ['read_tool_result', {}, 'read', '正在读取执行结果'],
    ['edit_notebook', { notebook_path: 'dir/demo.ipynb' }, 'edit', '正在编辑 Notebook demo.ipynb'],
    ['probe_media', { path: 'dir/a.wav' }, 'runtime', '正在检查媒体信息 · a.wav'],
    ['apply_patch', {}, 'edit', '正在应用补丁'],
    ['compact_context', {}, 'compaction', '正在压缩上下文'],
    ['get_context_usage', {}, 'runtime', '正在查看上下文用量'],
  ] as const)('describes %s in its own category', (name, args, kind, title) => {
    expect(describeActivityRun([tool(call('a', name, args, 'running'))], t)).toMatchObject({ kind, title })
  })

  it('uses real memory actions in both single and mixed aggregates without inventing entry counts', () => {
    const memoryCall = (id: string, operation: 'read' | 'update', status: ToolCall['status'] = 'completed') => ({
      ...call(id, operation === 'read' ? 'read' : 'edit', { path: PROJECT_MEMORY_RELATIVE_PATH }, status),
      displayJson: JSON.stringify({ projectMemory: { workspacePath: 'D:\\project', relativePath: PROJECT_MEMORY_RELATIVE_PATH, operation } }),
    })
    expect(describeActivityRun([tool(memoryCall('read', 'read'))], t)).toMatchObject({ title: '已读取记忆', kind: 'project-memory' })
    expect(describeActivityRun([group([memoryCall('read-1', 'read'), memoryCall('read-2', 'read'), memoryCall('edit', 'update')])], t).title)
      .toBe('已读取记忆 · 已更新记忆')
    expect(describeActivityRun([tool(memoryCall('failure', 'update', 'failed'))], t)).toMatchObject({ title: '记忆更新失败', state: 'error' })
    expect(describeActivityRun([tool(call('ordinary', 'read', { path: PROJECT_MEMORY_RELATIVE_PATH }))], t).kind).toBe('read')
  })

  it('keeps workflow graph receipts and failures accurately linked and counted once', () => {
    const graph = (id: string, failed: boolean): StageWorkflow => ({
      id, rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: id,
      definition: { title: id, nodes: [{ id: 'node', title: 'Inspect', prompt: 'Inspect', dependsOn: [] }] },
      nodes: [{ id: 'node', status: failed ? 'failed' : 'completed', attempts: [{ taskId: `task-${id}`, executionId: `run-${id}` }] }],
      status: failed ? 'failed' : 'completed', createdAt: 1, updatedAt: 2, revision: 1,
    })
    const workflows = [graph('a', true), graph('b', false)]
    const calls = workflows.map(workflow => ({ ...call(workflow.id, 'start_workflow', { title: workflow.definition.title }), result: JSON.stringify({ ok: true, data: { workflow } }) }))
    const queried = call('query-a', 'inspect_workflows', { workflow_id: 'a', timeout_ms: 0 })
    const summary = describeActivityRun([group([...calls, queried])], t, { workflows })
    expect(summary.state).toBe('error')
    expect(summary.title).toContain('1 个节点失败')
    expect(summary.title).toContain('1 项工作流未完成')
    expect(summary.title).not.toContain('2 个节点失败')

    const live: StageWorkflow = {
      id: 'workflow', rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: 'call',
      definition: { title: 'Parallel review', nodes: [{ id: 'a', title: 'A', prompt: 'Inspect', dependsOn: [] }] },
      nodes: [{ id: 'a', status: 'pending', attempts: [] }], status: 'running', createdAt: 1, updatedAt: 1, revision: 0,
    }
    const started = { ...call('call', 'start_workflow', { title: 'Parallel review' }), result: JSON.stringify({ ok: true, data: { workflow: live, receipt: 'accepted' } }) }
    expect(describeActivityRun([tool(started)], t, { workflows: [live] })).toMatchObject({ title: 'Parallel review · 进行中', kind: 'workflow', state: 'running' })
    expect(describeActivityRun([tool(started)], t, { workflows: [{ ...live, status: 'paused' }] })).toMatchObject({ title: 'Parallel review · 调度已暂停', state: 'done' })
  })

  it('tracks delegated subtask identities, continuations, waiting states, and isolated failures', () => {
    const tasks = [agent('a', 'completed'), agent('b', 'failed')]
    const calls = tasks.map(task => delegated(task))
    expect(describeActivityRun([group(calls)], t, { agentTasks: tasks })).toMatchObject({ title: '已派出 2 项子任务 · 1 项失败', state: 'error' })
    expect(describeActivityRun([group(calls)], createTranslator('en-US'), { agentTasks: tasks }).title).toBe('Delegated 2 subtasks · Failed: 1')
    expect(calls.every(item => item.status === 'completed')).toBe(true)

    const task = agent('a', 'completed')
    const continuations = [delegated(task), delegated(task, 'followup-1', true), delegated(task, 'followup-2', true)]
    expect(describeActivityRun([group(continuations)], t, { agentTasks: [task] }).title).toBe('已派出 1 项子任务 · 已继续 1 项子任务')
    const observed = [call('read-1', 'inspect_agent_tasks', { task_id: task.id }), call('read-2', 'inspect_agent_tasks', { task_id: task.id }), call('stop', 'interrupt_agent', { task_id: task.id, execution_id: task.executions[0].id })]
    expect(describeActivityRun([group(observed)], t, { agentTasks: [task] }).title).toBe('已查询子任务 2 次 · 已处理 1 次子任务中断请求')

    const mixedWaiting = [agent('a', 'waiting', 'approval'), agent('b', 'running')]
    for (const order of [mixedWaiting, [...mixedWaiting].reverse()]) {
      const summary = describeActivityRun([group(order.map(item => delegated(item)))], t, { agentTasks: mixedWaiting })
      expect(summary.state).toBe('running')
      expect(summary.title).toContain('1 项等待审批')
    }
    const queued = mixedWaiting.map(item => ({ ...item, executions: item.executions.map(execution => ({ ...execution, status: 'queued' as const, waitReason: undefined })) }))
    expect(describeActivityRun([group(queued.map(item => delegated(item)))], t, { agentTasks: queued })).toMatchObject({ title: '已派出 2 项子任务 · 2 项已排队', state: 'done' })
    expect(describeActivityRun([tool(delegated(mixedWaiting[0]))], t, { agentTasks: mixedWaiting })).toMatchObject({ title: 'Inspect a · 等待审批', state: 'done' })

    const failed = agent('a', 'failed')
    const reading = call('read', 'file_read', { path: 'src/file.ts' }, 'running')
    const runningWithFailed = describeActivityRun([tool(delegated(failed)), tool(reading)], t, { agentTasks: [failed, agent('unrelated', 'failed')] })
    expect(runningWithFailed.state).toBe('running')
    expect(runningWithFailed.title).toContain('1 项失败')
    expect(runningWithFailed.title).not.toContain('2 项失败')
    const overflow = [call('r', 'file_read', { path: 'src/a.ts' }), call('e', 'file_edit', { path: 'src/b.ts' }), call('c', 'run_command', { command: 'npm test' }), delegated(failed)]
    const compacted = describeActivityRun([group(overflow)], t, { agentTasks: [failed] })
    expect(compacted.title).not.toContain(failed.title)
    expect(compacted.title).toContain('1 项失败')
    const stopped = agent('a', 'cancelled')
    expect(describeActivityRun([group([delegated(stopped), delegated(agent('b', 'completed'))])], t, { agentTasks: [stopped, agent('b', 'completed')] })).toMatchObject({ title: '已派出 2 项子任务 · 1 项已停止', state: 'done' })
  })

  it('labels Host search providers, provider web actions, compatibility states, and remote search outcomes', () => {
    const searched = { ...call('host-search', 'web_search', { query: 'official docs' }), result: JSON.stringify({ ok: true, data: { provider: { providerId: 'brave' }, results: [] } }) }
    expect(describeActivityRun([tool(searched)], t).title).toBe('已搜索网页 official docs · Brave')

    const actionEntry = (action: string): ActivityTimelineItem => ({ type: 'provider_activity', key: action, activity: normalizeProviderActivity({ id: action, tool: 'web_search', provider: 'openai', protocol: 'openai-responses', status: 'completed', declared: true, action })! })
    expect(describeActivityRun([actionEntry('open_page')], t)).toMatchObject({ title: '已读取网页 · OpenAI', kind: 'web' })
    expect(describeActivityRun([actionEntry('find_in_page')], t)).toMatchObject({ title: '已查找页面内容 · OpenAI', kind: 'web' })
    expect(describeActivityRun([actionEntry('future_action')], t).title).toBe('供应商活动 · OpenAI · future_action')

    const unknownCompat = normalizeProviderActivity({ id: 'unknown-model', tool: 'web_search', provider: 'openai', protocol: 'openai-responses', status: 'running', declared: true, details: { compatibility: 'unknown' } })!
    expect(describeActivityRun([{ type: 'provider_activity', key: unknownCompat.id, activity: unknownCompat }], t)).toMatchObject({ state: 'running', title: '正在搜索 · OpenAI · 兼容性未验证' })

    const statusEntry = (status: string, declared = true): ActivityTimelineItem => ({ type: 'provider_activity', key: 'search', activity: normalizeProviderActivity({ id: 'search', tool: 'web_search', provider: 'xai', protocol: 'openai-responses', status, declared })! })
    expect(describeActivityRun([statusEntry('waiting_for_continuation')], t)).toMatchObject({ title: '搜索仍在继续 · xAI', state: 'running', kind: 'search' })
    expect(describeActivityRun([thinking('thought'), statusEntry('incomplete')], t)).toMatchObject({ title: '搜索未完成 · xAI', state: 'error' })
    expect(describeActivityRun([statusEntry('completed', false)], t)).toMatchObject({ title: '收到未声明的供应商活动 · xAI', state: 'error' })
    expect(describeActivityRun([statusEntry('completed')], t)).toMatchObject({ title: '已搜索 · xAI', state: 'done' })
  })

  it('aggregates search/web reads, caps summaries and commands, and surfaces failures', () => {
    const summary = describeActivityRun([
      thinking('t1'),
      tool(call('s1', 'web_search', { query: 'GPT-6 Astra release announcement' })),
      thinking('t2'),
      group([call('f1', 'web_fetch', { url: 'https://openai.com/index/gpt-6' }), call('f2', 'web_fetch', { url: 'https://example.com/report' })]),
    ], t)
    expect(summary).toEqual({ title: '已搜索网页 GPT-6 Astra release announcement · 已读取 2 个网页', state: 'done', hasThinking: true, kind: 'web' })

    const many = describeActivityRun([
      tool(call('r1', 'read_file', { path: 'src/a.ts' })),
      tool(call('e1', 'file_edit', { path: 'src/b.ts' })),
      tool(call('c1', 'run_command', { command: 'npm test' })),
      tool(call('s1', 'web_search', { query: 'x' })),
    ], t)
    expect(many.title).toBe('已读取 a.ts · 已编辑 src/b.ts · 另 2 项活动')
    expect(describeActivityRun([group([call('r1', 'read_file', { path: 'src/a.ts' }), call('r2', 'read_file', { path: 'src/b.ts' })])], t).title).toBe('已读取 2 个文件')

    const long = describeActivityRun([tool(call('c1', 'run_command', { command: `echo ${'x'.repeat(200)}` }))], t)
    expect(long.title.endsWith('…')).toBe(true)
    expect([...long.title].length).toBeLessThan(90)
    expect(describeActivityRun([tool(call('p1', TODO_WRITE_TOOL_NAME, { todos: [] }))], t)).toMatchObject({ title: '已更新待办', kind: 'todo' })
    expect(describeActivityRun([group([call('p1', TODO_WRITE_TOOL_NAME, {}), call('p2', TODO_WRITE_TOOL_NAME, {})])], t).title).toBe('已更新待办 2 次')

    expect(describeActivityRun([tool(call('f1', 'web_fetch', { url: 'https://example.com/b' }, 'failed'))], t)).toEqual({ title: '网页读取失败：example.com', state: 'error', hasThinking: false, kind: 'web' })
    expect(describeActivityRun([tool(call('r1', 'read_file', { path: 'src/file.ts' })), tool(call('f1', 'web_fetch', { url: 'https://example.com/b' }, 'failed'))], t)).toEqual({ title: '已读取 file.ts · 网页读取失败：example.com · 1 失败', state: 'error', hasThinking: false, kind: 'web' })
    expect(describeActivityRun([group([call('e1', 'file_edit', { path: 'src/a.ts' }), call('e2', 'file_edit', { path: 'src/a.ts' }), call('e3', 'file_edit', { path: 'src/b.ts' })])], t).title).toBe('已编辑 2 个文件')
  })

  it('shows the step in progress while a tool runs, arguments stream, search scans, or thinking continues', () => {
    expect(describeActivityRun([thinking('t1'), tool(call('f1', 'web_fetch', { url: 'https://openai.com/a' }, 'running'))], t)).toMatchObject({ title: '正在读取网页 openai.com', state: 'running' })
    expect(describeActivityRun([tool(call('r1', 'read_file', {}, 'pending'))], t)).toMatchObject({ title: '正在生成工具参数', state: 'running', kind: 'read' })

    const streamingEditTarget: ToolCall = {
      ...call('e-stream', 'edit', {}, 'pending'),
      argumentsJson: '{"path":"ntr-harem-codex/v3_6_02a_su_wanning_math_sheet.md","edits":[{"old_string":"unfinished',
    }
    expect(describeActivityRun([tool(streamingEditTarget)], t)).toMatchObject({
      title: '正在编辑 ntr-harem-codex/v3_6_02a_su_wanning_math_sheet.md', state: 'running', kind: 'edit',
    })
    expect(describeActivityRun([tool({ ...call('e-early', 'edit', {}, 'pending'), argumentsJson: '{"edits":[{"old_string":"still streaming' })], t)).toMatchObject({
      title: '正在生成编辑内容', state: 'running', kind: 'edit',
    })
    expect(describeActivityRun([tool({ ...call('c-stream', 'run_command', {}, 'pending'), argumentsJson: '{"command":"npm run test:app","timeout":5000' })], t)).toMatchObject({
      title: '正在运行', mono: 'npm run test:app', state: 'running', kind: 'command',
    })
    expect(describeActivityRun([thinking('t1')], t, { streaming: true })).toMatchObject({ title: '正在思考…', state: 'running' })
    expect(describeActivityRun([thinking('t1')], t)).toMatchObject({ title: '已思考', state: 'done' })
    expect(describeActivityRun([tool(call('s1', 'web_search', { query: 'x' })), thinking('t2')], t, { streaming: false })).toMatchObject({ title: '已搜索网页 x', state: 'done' })

    const summaryStep1 = '**核对 `reasoning.summary` 参数**\n\n先检查订阅与官方 API 路由。'
    const summaryStep2 = `${summaryStep1}\n\n**排查折叠短行渲染**\n\n检查 activityRunSummary 的收起态标题。`
    expect(extractThinkingSummaryHeadline('Hmm, let me check **mid-sentence** emphasis.')).toBeUndefined()
    expect(extractThinkingSummaryHeadline('**未闭合的流式标题')).toBeUndefined()
    expect(extractThinkingSummaryHeadline('```md\n### 代码块内标题\n```')).toBeUndefined()
    expect(extractThinkingSummaryHeadline(summaryStep1)).toBe('核对 reasoning.summary 参数')
    expect(extractThinkingSummaryHeadline(summaryStep2)).toBe('排查折叠短行渲染')
    expect(describeActivityRun([thinking('t-live', summaryStep2)], t, { streaming: true })).toMatchObject({
      title: '正在思考 · 排查折叠短行渲染', state: 'running', kind: 'thinking',
    })
    expect(describeActivityRun([thinking('t-en', '**Inspecting reasoning flow**\n\nChecking request projection.')], createTranslator('en-US'), { streaming: true })).toMatchObject({
      title: 'Thinking · Inspecting reasoning flow', state: 'running', kind: 'thinking',
    })
    expect(describeActivityRun([thinking('t-done', summaryStep1)], t)).toMatchObject({
      title: '已思考 · 核对 reasoning.summary 参数', state: 'done', kind: 'thinking',
    })
    expect(describeActivityRun([thinking('t-open', summaryStep1)], t, { expanded: true })).toMatchObject({
      title: '已思考', state: 'done', kind: 'thinking',
    })
    expect(describeActivityRun([thinking('t-mix', summaryStep1), tool(call('s1', 'web_search', { query: 'x' }))], t)).toMatchObject({
      title: '已思考 · 核对 reasoning.summary 参数 · 已搜索网页 x', state: 'done',
    })
    expect(describeActivityRun([thinking('t-mix-open', summaryStep1), tool(call('s1', 'web_search', { query: 'x' }))], t, { expanded: true })).toMatchObject({
      title: '已搜索网页 x', state: 'done',
    })
    expect(describeActivityRun([tool(call('c1', 'run_command', { command: 'pnpm run verify_typecheck' }, 'running'))], t)).toMatchObject({
      title: '正在运行', mono: 'pnpm run verify_typecheck', state: 'running', kind: 'command',
    })

    const fastSearch: ToolCall = {
      ...call('g1', 'grep', { pattern: 'needle' }, 'running'),
      displayJson: JSON.stringify({ searchProgress: { kind: 'file_search', phase: 'scanning', visitedEntries: 100, scannedFiles: 82, readBytes: 838_860, matchCount: 0, elapsedMs: 900 } }),
    }
    expect(describeActivityRun([tool(fastSearch)], t).progress).toBeUndefined()
    const slowScan: ToolCall = {
      ...fastSearch,
      displayJson: JSON.stringify({ searchProgress: { kind: 'file_search', phase: 'scanning', visitedEntries: 600, scannedFiles: 474, readBytes: 4_928_307, matchCount: 0, elapsedMs: 1_500 } }),
    }
    expect(describeActivityRun([tool(slowScan)], t)).toMatchObject({ title: '正在搜索 needle', progress: '已扫 474 个文件', state: 'running', kind: 'search' })
    const slowMatched: ToolCall = {
      ...fastSearch,
      displayJson: JSON.stringify({ searchProgress: { kind: 'file_search', phase: 'searching', visitedEntries: 600, scannedFiles: 474, readBytes: 4_928_307, matchCount: 21, elapsedMs: 2_400 } }),
    }
    expect(describeActivityRun([tool(slowMatched)], t)).toMatchObject({ title: '正在搜索 needle', progress: '已扫 474 个文件 · 21 处匹配', state: 'running', kind: 'search' })
    expect(describeActivityRun([tool(slowMatched)], createTranslator('en-US')).progress).toBe('474 files scanned · 21 matches')
  })

  it('describes computer-use, coalesced control_command polls, and expanded mixed rails cleanly', () => {
    expect(describeActivityRun([tool(call('cu-1', 'window_manage', { op: 'list' }, 'running'))], t)).toMatchObject({ title: '正在操控桌面 · list', state: 'running', kind: 'computer-use' })
    expect(describeActivityRun([tool(call('cu-2', 'observe', { title: '记事本' }, 'completed'))], t)).toMatchObject({ title: '已操控桌面 · 记事本', state: 'done', kind: 'computer-use' })
    expect(describeActivityRun([group([call('cu-3', 'observe', { window_id: 'hwnd:0x10' }), call('cu-4', 'act', { window_id: 'hwnd:0x10', action: 'click' })])], t)).toMatchObject({ title: '已操控桌面 · 2 步', state: 'done', kind: 'computer-use' })
    expect(describeActivityRun([tool(call('cu-5', 'act', { action: 'click' }, 'failed'))], t)).toMatchObject({ title: '桌面操作未完成 · click', state: 'error', kind: 'computer-use' })

    const tEn = createTranslator('en-US')
    const starter: ToolCall = {
      id: 'exec-1', name: 'exec_command', arguments: { cmd: 'npm run typecheck' }, status: 'completed',
      result: JSON.stringify({ ok: true, data: { session_id: 7, output: 'checking...\n', process_complete: false } }),
    }
    const poll1: ToolCall = {
      id: 'poll-1', name: 'control_command', arguments: { session_id: 7 }, status: 'completed',
      result: JSON.stringify({ ok: true, data: { session_id: 7, output: '', start_offset: 12, next_offset: 12, process_complete: false } }),
    }
    const pollRunning: ToolCall = { id: 'poll-2', name: 'control_command', arguments: { session_id: 7 }, status: 'running' }
    expect(describeActivityRun([group([starter, poll1, pollRunning])], t)).toMatchObject({ title: '正在运行', mono: 'npm run typecheck', state: 'running', kind: 'command' })

    const pollDone: ToolCall = {
      id: 'poll-2', name: 'control_command', arguments: { session_id: 7 }, status: 'completed',
      result: JSON.stringify({ ok: true, data: { session_id: 7, output: 'ok\n', start_offset: 12, next_offset: 15, exit_code: 0, process_complete: true } }),
    }
    expect(describeActivityRun([group([starter, poll1, pollDone])], t)).toMatchObject({ title: '已运行 npm run typecheck', state: 'done', kind: 'command' })
    expect(describeActivityRun([group([starter, poll1, pollDone])], tEn).title).toBe('Ran npm run typecheck')
    expect(describeActivityRun([tool(call('stdin-1', 'control_command', { session_id: 7, chars: 'y\n' }))], t).title).toBe('已向终端会话 #7 发送输入')
    expect(describeActivityRun([tool(call('stdin-1', 'control_command', { session_id: 7, chars: 'y\n' }))], tEn).title).toBe('Sent input to session #7')
    expect(describeActivityRun([tool(call('stop-1', 'control_command', { session_id: 7, terminate: true }))], t).title).toBe('已终止终端会话 #7')

    const search = tool(call('search', 'web_search', { query: 'test' }))
    const image = tool(call('image', 'view_image', { path: 'live.png' }, 'running'))
    const edit = tool(call('edit', 'apply_patch', {}, 'running'))
    expect(describeActivityRun([search, image], t, { expanded: true })).toMatchObject({ title: '已搜索网页 test', state: 'running' })
    expect(describeActivityRun([image, edit], t, { expanded: true })).toMatchObject({ title: t('prototype.chat.activityTools'), state: 'running' })
    expect(describeActivityRun([thinking('thought'), image], t, { expanded: true })).toMatchObject({ title: t('prototype.chat.thought'), state: 'running' })
    expect(describeActivityRun([image], t, { expanded: true }).title).toBe('正在查看图像 · live.png')
  })

  it('keeps 3D generation phases and validated progress independent from video', () => {
    const item = call('3d', 'generate_3d', { model: 'private', prompt: 'internal', outputPath: 'test.glb' }, 'running')
    const live = (phase: string, percent?: number) => describeActivityRun([tool({
      ...item, displayJson: JSON.stringify({ videoGenerationProgress: { kind: 'model3d_generation', phase, percent } }),
    })], t)
    expect(live('queued').title).toBe('3D 模型排队中')
    expect(live('generating')).toMatchObject({ kind: 'model3d', title: '正在生成 3D 模型' })
    expect(live('generating').progress).toBeUndefined()
    expect(live('receiving', 28)).toMatchObject({ title: '正在取回 3D 模型', progress: '28%' })
    expect(live('saving', 105).progress).toBeUndefined()
    expect(describeActivityRun([tool({ ...item, displayJson: JSON.stringify({
      videoGenerationProgress: { kind: 'video_generation', phase: 'saving', percent: 62 },
    }) })], t).progress).toBeUndefined()
    expect(live('saving').title).toBe('正在保存 3D 模型')
    const pair = [item, { ...item, id: 'again' }]
    expect(describeActivityRun([group(pair)], t).title).toBe('正在生成 2 个 3D 模型')
    expect(describeActivityRun([group(pair.map(entry => ({ ...entry, status: 'completed' })))], t).title).toBe('已生成 2 个 3D 模型')
    expect(describeActivityRun([tool({ ...item, status: 'completed' })], t).title).toBe('已生成 3D 模型')
    expect(describeActivityRun([tool({ ...item, status: 'failed' })], t).title).toBe('生成 3D 模型失败')
    const stopped = (settlement: string) => describeActivityRun([tool({
      ...item, status: 'failed', displayJson: JSON.stringify({ settlement }),
    })], t)
    expect(stopped('cancelled').title).toBe(t('messageList.toolActivity.model3dStopped'))
    expect(stopped('cancelled_before_execution').title).toContain(t('messageList.toolActivity.cancelledBeforeExecution'))
    expect(stopped('cancelled_before_execution').title).not.toContain(t('messageList.toolActivity.model3dStopped'))
  })

  it('shows the current video phase and only reports measured progress for a single live request', () => {
    const video = call('v', 'generate_video', { model: 'private-model', prompt: 'hidden', saveToPath: 'movie.mp4' }, 'running')
    const live = (phase: string, percent?: number) => describeActivityRun([tool({
      ...video, displayJson: JSON.stringify({ videoGenerationProgress: { kind: 'video_generation', phase, percent } }),
    })], t)
    expect(describeActivityRun([tool({ ...video, status: 'pending' })], t).title).toBe('正在准备视频素材')
    expect(live('preparing').title).toBe('正在准备视频素材')
    expect(live('queued').title).toBe('视频排队中')
    expect(live('queued').progress).toBeUndefined()
    expect(live('generating', 0)).toMatchObject({ kind: 'video', title: '正在生成视频', progress: '0%' })
    expect(live('receiving', 68)).toMatchObject({ title: '正在接收视频', progress: '68%' })
    expect(live('saving', 101).progress).toBeUndefined()
    expect(live('saving').title).toBe('正在保存视频')
    const pair = [video, { ...video, id: 'v2' }]
    expect(describeActivityRun([group(pair)], t).title).toBe('正在生成 2 个视频')
    expect(describeActivityRun([group(pair.map(item => ({ ...item, status: 'completed' })))], t).title).toBe('已生成 2 个视频')
    expect(describeActivityRun([tool({ ...video, status: 'completed' })], t).title).toBe('已生成视频')
    expect(describeActivityRun([tool({ ...video, status: 'failed' })], t).title).toBe('生成视频失败')
  })

  it('presents view_image, generate_image, nested MCP browser targets, and unwrapped tool catalog wrappers accurately', () => {
    const tEn = createTranslator('en-US')
    expect(describeActivityRun([tool(call('vi-1', 'view_image', { path: 'portraits/gu_qinghan.png' }, 'running'))], t)).toMatchObject({ title: '正在查看图像 · gu_qinghan.png', state: 'running', kind: 'image' })
    expect(describeActivityRun([group([call('vi-1', 'view_image', { path: 'portraits/a.png' }, 'running'), call('vi-2', 'view_image', { path: 'portraits/b.png' }, 'running')])], t)).toMatchObject({ title: '正在查看 2 张图像', state: 'running', kind: 'image' })
    expect(describeActivityRun([tool(call('vi-1', 'view_image', { path: 'portraits/gu_qinghan.png' }))], t)).toMatchObject({ title: '已查看 1 张图像', state: 'done', kind: 'image' })
    expect(describeActivityRun([tool(call('vi-1', 'view_image', { path: 'portraits/gu_qinghan.png' }))], tEn)).toMatchObject({ title: 'Viewed 1 image', state: 'done', kind: 'image' })
    expect(describeActivityRun([tool(call('vi-err', 'view_image', { path: 'portraits/missing.png' }, 'failed'))], t)).toMatchObject({ title: '查看图像失败：missing.png', state: 'error', kind: 'image' })

    const paths = [...Array.from({ length: 96 }, (_, i) => `dir_a/${i}.png`), ...Array.from({ length: 10 }, (_, i) => `dir_b/${i}.png`), 'dir_a\\0.png']
    const images = paths.map((path, i) => call(`image-${i}`, 'view_image', { path }))
    expect(describeActivityRun([group(images)], t).title).toBe('已查看 106 张图像')
    const crop = { unit: 'px', x: 3, y: 6, width: 20, height: 15 }
    const crops = [crop, { height: 15, width: 20, y: 6, x: 3, unit: 'px' }, { ...crop, unit: 'normalized' }].map((region, i) =>
      call(`crop-${i}`, 'view_image', { path: 'dir_a/0.png', crop: region }))
    expect(describeActivityRun([group([...images, ...crops])], t).title).toBe('已查看 108 张图像')

    const mcpBrowserNavigateFailed: ToolCall = {
      ...call('mcp-b1', 'access_mcp_service', {
        action: 'call', server_id: 'headless-browser', tool_name: 'mcp__headless_browser__browser_navigate',
        arguments: { url: 'file:///C:/Users/example/AppData/Roaming/hongbaoshu-workbench/ui-bundles/index.html' },
      }, 'failed'),
      displayJson: JSON.stringify({ browser: { action: 'mcp__headless_browser__browser_navigate', pages: [{ engine: 'headless', sessionId: 's1', connectionId: 'c1', tabId: 't1' }] } }),
    }
    const mcpBrowserSnapshotFailed: ToolCall = {
      ...call('mcp-b2', 'access_mcp_service', { action: 'call', server_id: 'headless-browser', tool_name: 'mcp__headless_browser__browser_snapshot', arguments: {} }, 'failed'),
      displayJson: JSON.stringify({ browser: { action: 'mcp__headless_browser__browser_snapshot', pages: [{ engine: 'headless', sessionId: 's1', connectionId: 'c1', tabId: 't1' }] } }),
    }
    expect(describeActivityRun([tool(mcpBrowserNavigateFailed)], t)).toMatchObject({ title: '浏览器操作未完成 · index.html', state: 'error', kind: 'browser' })
    expect(describeActivityRun([tool(mcpBrowserSnapshotFailed)], t)).toMatchObject({ title: '浏览器操作未完成 · snapshot', state: 'error', kind: 'browser' })

    const todo = call('todo-1', 'todo_write', { todos: [{ id: '1', content: '检查立绘', status: 'completed' }] })
    const cmd = call('cmd-1', 'exec_command', { command: 'ls portraits' })
    const viewPaths = ['portraits/a.png', 'portraits/b.png', 'portraits/c.png']
    const parents = viewPaths.map((path, index) => call(`atc-${index}`, 'access_tool_catalog', { name: 'view_image', arguments_json: JSON.stringify({ path }) }))
    const children: ToolCall[] = viewPaths.map((path, index) => ({ ...call(`catalog_${index}`, 'view_image', { path }), parentCallId: `atc-${index}` }))
    const catalogSummary = describeActivityRun([group([todo, cmd, ...parents, ...children])], t)
    expect(catalogSummary.title).toBe('已更新待办 1/1 项 · 已列出 portraits · 已查看 3 张图像')
    expect(catalogSummary.title).not.toContain('工具目录')
    const overflowSummary = describeActivityRun([group([todo, cmd, call('search-1', 'web_search', { query: 'portraits' }), ...parents, ...children])], t)
    expect(overflowSummary.title).toContain('另 4 项活动')
    expect(overflowSummary.title).not.toContain('工具目录')
    expect(describeActivityRun([group([...parents, ...children])], t)).toMatchObject({ title: '已查看 3 张图像', state: 'done', kind: 'image' })

    expect(describeActivityRun([tool({ ...call('gen-pending', 'generate_image', {}, 'pending'), argumentsJson: '{"title":"苏婉清 · 180°背视图","prompt":"streaming...' })], t)).toMatchObject({ title: '正在构思画面描述', state: 'running', kind: 'image' })
    const runningBatch = [call('gen-r1', 'generate_image', { title: '方案 A' }, 'running'), call('gen-r2', 'generate_image', { title: '方案 B' }, 'running')]
    expect(describeActivityRun([group(runningBatch)], t)).toMatchObject({ title: '正在生成 2 张图片', state: 'running', kind: 'image' })
    expect(describeActivityRun([group(runningBatch)], tEn)).toMatchObject({ title: 'Generating 2 images', state: 'running', kind: 'image' })
    const completedBatch = [call('gen-c1', 'generate_image', { title: '方案 A' }), call('gen-c2', 'generate_image', { title: '方案 B' }), call('gen-c3', 'generate_image', { title: '方案 M' })]
    expect(describeActivityRun([group(completedBatch)], t)).toMatchObject({ title: '已生成 3 张图片', state: 'done', kind: 'image' })
    expect(describeActivityRun([group(completedBatch)], tEn)).toMatchObject({ title: 'Generated 3 images', state: 'done', kind: 'image' })
  })
})

describe('session in-flight activity scanning', () => {
  const completedMessage = (index: number): ChatMessage => ({
    id: `message-${index}`, role: index % 2 === 0 ? 'user' : 'assistant', content: 'completed', timestamp: index, isComplete: true,
  })

  function observeIndexedReads(messages: ChatMessage[]) {
    let reads = 0
    const observed = new Proxy(messages, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1
        return Reflect.get(target, property, receiver)
      },
    })
    return { messages: observed, reads: () => reads }
  }

  it.each([741, 1_482])('shares one %i-message scan across consumers and reads only the tail for an active stream', (messageCount) => {
    const observed = observeIndexedReads(Array.from({ length: messageCount }, (_, index) => completedMessage(index)))
    expect(hasInFlightAssistantActivity(observed.messages)).toBe(false)
    expect(observed.reads()).toBe(messageCount)
    for (let consumer = 0; consumer < 64; consumer += 1) expect(hasInFlightAssistantActivity(observed.messages)).toBe(false)
    expect(observed.reads()).toBe(messageCount)

    const streaming = Array.from({ length: messageCount }, (_, index) => completedMessage(index))
    streaming[messageCount - 1] = { ...streaming[messageCount - 1]!, role: 'assistant', isComplete: false }
    const observedStreaming = observeIndexedReads(streaming)
    expect(hasInFlightAssistantActivity(observedStreaming.messages)).toBe(true)
    expect(observedStreaming.reads()).toBe(1)
    expect(hasInFlightAssistantActivity(observedStreaming.messages)).toBe(true)
    expect(observedStreaming.reads()).toBe(1)
  })

  it('recomputes for immutable updates and separates running tools from stale pending drafts', () => {
    const completed = Array.from({ length: 1_482 }, (_, index) => completedMessage(index))
    expect(hasInFlightAssistantActivity(completed)).toBe(false)
    const streaming = [...completed.slice(0, -1), { ...completed.at(-1)!, role: 'assistant' as const, isComplete: false }]
    expect(hasInFlightAssistantActivity(streaming)).toBe(true)
    expect(hasInFlightAssistantActivity(completed)).toBe(false)

    expect(hasInFlightAssistantActivity([
      completedMessage(0),
      { ...completedMessage(1), role: 'assistant', isComplete: true, toolCalls: [{ id: 'bg-1', name: 'exec_command', arguments: {}, status: 'running' }] },
    ])).toBe(true)
    expect(hasInFlightAssistantActivity([
      completedMessage(0),
      { ...completedMessage(1), role: 'assistant', isComplete: true, toolCalls: [{ id: 'draft-1', name: 'edit', arguments: {}, status: 'pending' }] },
    ])).toBe(false)
  })
})

describe('diff preview bounds, todo current row, tool result readback, and turn output tokens', () => {
  it('bounds large diff previews while counting exact +/- totals and preserving multibyte lines', () => {
    const small = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ a/a.ts', '@@ -1 +1 @@', '-old', '+new'].join('\n')
    expect(parseDiffBlockPreview(small)).toEqual({ ...parseDiffBlock(small), totalLines: 6, truncated: false })

    const huge = [
      'diff --git a/first.ts b/first.ts', '--- a/first.ts', '+++ a/first.ts',
      ...Array.from({ length: 300 }, (_, index) => `+added-${index}`),
      'diff --git a/second.ts b/second.ts', '--- a/second.ts', '+++ b/second.ts',
      ...Array.from({ length: 150 }, (_, index) => `-removed-${index}`),
    ].join('\n')
    const preview = parseDiffBlockPreview(huge)
    expect(preview.truncated).toBe(true)
    expect(preview.lines).toHaveLength(DIFF_BLOCK_INLINE_PREVIEW_MAX_LINES)
    expect(preview.totalLines).toBe(456)
    expect(preview.additions).toBe(300)
    expect(preview.deletions).toBe(150)
    expect(preview.filePaths).toEqual(['first.ts', 'second.ts'])

    const wide = parseDiffBlockPreview(`+${'界'.repeat(30_000)}\n-${'文'.repeat(30_000)}`, { maxLines: 1 })
    expect(wide).toMatchObject({ truncated: true, totalLines: 2, additions: 1, deletions: 1 })
    expect(wide.lines[0]?.content).toHaveLength(30_000)
    expect(wide.lines[0]?.content.endsWith('\uFFFD')).toBe(false)
  })

  it('picks the active runtime todo row in priority and list order', () => {
    const row = (index: number, status: RuntimeTodoStatus): RuntimeTodoProgressRow => ({ id: `t${index}`, title: `第 ${index} 步`, status, role: 'next', label: '' })
    const listAt = (index: number) => Array.from({ length: 8 }, (_, position) => row(position, position < index ? 'completed' : position === index ? 'in_progress' : 'pending'))
    expect(pickRuntimeTodoCurrentRow(listAt(3))?.title).toBe('第 3 步')
    expect(pickRuntimeTodoCurrentRow(listAt(0))?.title).toBe('第 0 步')
    const owed = listAt(8)
    owed[5] = row(5, 'pending')
    expect(pickRuntimeTodoCurrentRow(owed)?.title).toBe('第 5 步')
    const mixed = listAt(8)
    mixed[2] = row(2, 'pending')
    mixed[6] = row(6, 'failed')
    expect(pickRuntimeTodoCurrentRow(mixed)?.title).toBe('第 2 步')
    mixed[7] = row(7, 'in_progress')
    expect(pickRuntimeTodoCurrentRow(mixed)?.title).toBe('第 7 步')
    expect(pickRuntimeTodoCurrentRow(listAt(8))).toBeNull()
    expect(pickRuntimeTodoCurrentRow([row(0, 'completed'), row(1, 'skipped')])).toBeNull()
    expect(pickRuntimeTodoCurrentRow([])).toBeNull()
  })

  it('caches tool result JSON parsing per payload and overlays UI-only frozen diff metadata', () => {
    const call: ToolCall = { id: 'c', name: 'exec_command', arguments: {}, status: 'completed', result: '{"ok":true,"data":{"exit_code":0}}' }
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const first = parseToolResultRecord(call)
      expect(readCompletedToolData(call)?.data.exit_code).toBe(0)
      expect(parseToolResultRecord(call)).toBe(first)
      expect(parse.mock.calls.filter(([raw]) => raw === call.result)).toHaveLength(1)
      call.result = '{"ok":true,"data":{"exit_code":1}}'
      expect(readCompletedToolData(call)?.data.exit_code).toBe(1)
      expect(parseToolResultRecord(call)).not.toBe(first)
      expect(parse.mock.calls.filter(([raw]) => raw === call.result)).toHaveLength(1)
    } finally { parse.mockRestore() }

    const frozenDiff = { lines: [{ id: '1', type: 'add', content: 'final text', newLineNumber: 1 }], additions: 1, deletions: 0, truncated: false }
    const editCall: ToolCall = {
      id: 'edit', name: 'edit', arguments: {}, status: 'completed',
      result: JSON.stringify({ ok: true, data: { ok: true, toolName: 'edit', data: { path: 'file.txt', verified: true } } }),
    }
    expect(readCompletedToolData(editCall)?.data).not.toHaveProperty('frozenDiff')
    editCall.displayJson = buildToolCallDisplayJson({ toolName: 'file_edit', data: { path: 'file.txt', frozenDiff } })
    expect(readCompletedToolData(editCall)).toMatchObject({ toolName: 'file_edit', data: { path: 'file.txt', verified: true, frozenDiff } })
    expect(editCall.result).not.toContain('final text')
  })

  it('counts turn output tokens from provider snapshots or bounded live estimates without double-counting', () => {
    const assistant = (value: Partial<ChatMessage>): ChatMessage => ({ id: 'a', role: 'assistant', content: '', timestamp: 1, isComplete: true, ...value })
    const usage = (value: Partial<ProviderUsageMetadata>): ProviderUsageMetadata => ({
      source: 'api', scope: 'request', rawInputTokenSemantics: 'includes_cache_read_and_creation',
      rawOutputTokenSemantics: 'includes_reasoning', totalTokenSemantics: 'input_plus_output', ...value,
    })

    const messages: ChatMessage[] = [
      assistant({ content: 'old'.repeat(1000) }),
      { id: 'u', role: 'user', content: 'input'.repeat(1000), timestamp: 2 },
      assistant({ content: '理论实践', thinking: '思考', segments: [{ type: 'text', content: '理论实践' }, { type: 'thinking', content: '思考' }], isComplete: false }),
    ]
    expect(countTurnOutputTokens(messages)).toEqual({ tokens: 6, estimated: true })
    messages.push(assistant({ toolCalls: [{ id: 'call', name: 'read', arguments: {}, argumentsJson: '{"path":"a"}', status: 'completed', result: 'output'.repeat(10000) }] }))
    expect(countTurnOutputTokens(messages)).toEqual({ tokens: 10, estimated: true })

    const done = assistant({ meta: { providerUsage: usage({ inputTokens: 9000, outputTokens: 100, reasoningTokens: 70, totalTokens: 9100 }) } })
    const live = assistant({ id: 'b', content: '知识实践', isComplete: false })
    expect(countTurnOutputTokens([done, live])).toEqual({ tokens: 104, estimated: true })
    expect(countTurnOutputTokens([done, { ...live, isComplete: true, meta: { providerUsage: usage({ outputTokens: 8 }) } }])).toEqual({ tokens: 108, estimated: false })
    expect(countTurnOutputTokens([assistant({ meta: { providerUsage: usage({ scope: 'turn', outputTokens: 150, last: { outputTokens: 50 }, cumulative: { outputTokens: 150 } }) } })])).toEqual({ tokens: 150, estimated: false })

    const reportedLive = assistant({ content: '理论实践', isComplete: false, meta: { providerUsage: usage({ outputTokens: 0 }) } })
    expect(countTurnOutputTokens([reportedLive])).toEqual({ tokens: 0, estimated: false })
    expect(countTurnOutputTokens([{ ...reportedLive, isComplete: true }])).toEqual({ tokens: 0, estimated: false })
    expect(countTurnOutputTokens([{ ...reportedLive, meta: { providerUsage: usage({ outputTokens: 2 }) } }])).toEqual({ tokens: 2, estimated: false })
    expect(countTurnOutputTokens([{ ...reportedLive, meta: { providerStats: { outputTokens: 3 } } }])).toEqual({ tokens: 3, estimated: false })

    const sessionLedger = assistant({ content: '理论实践', meta: { providerUsage: usage({ scope: 'session', outputTokens: 5000 }), providerStats: { outputTokens: 5000 } } })
    expect(countTurnOutputTokens([sessionLedger])).toEqual({ tokens: 4, estimated: true })
    expect(countTurnOutputTokens([assistant({ meta: { providerUsage: usage({ inputTokens: 5000 }) } })])).toEqual({ tokens: 0, estimated: false })
    expect(countTurnOutputTokens([assistant({ meta: { providerStats: { outputTokens: 15, totalTokens: 5015 } } })])).toEqual({ tokens: 15, estimated: false })
  })

  it('formats readable extension skill names, aggregates media inspection, and deduplicates completed run_code wrappers', () => {
    const t = createTranslator('zh-CN')
    const skillCall: ToolCall = {
      id: 'sk-1', name: 'skills_read', status: 'completed',
      arguments: { id: 'extension:hbs.computer-use:computer-use' },
    }
    expect(describeActivityStep(skillCall, t).completed).toBe('已读取技能 桌面控制')
    expect(describeActivityStep({
      id: 'sk-2', name: 'skills_read', status: 'completed',
      arguments: { id: 'extension:hbs.browser-control:browser-control' },
    }, t).completed).toBe('已读取技能 浏览器控制')

    const recordingId1 = 'recording-' + 'a'.repeat(32)
    const recordingId2 = 'recording-' + 'b'.repeat(32)
    const mediaRun = describeActivityRun([{
      type: 'tool-group',
      key: 'media',
      toolCalls: [
        { id: 'm1', name: 'media_read', status: 'completed', arguments: { path: `hongbaoshu://attachment/${recordingId1}` } },
        { id: 'm2', name: 'file_read', status: 'completed', arguments: { path: `hongbaoshu://attachment/${recordingId2}` } },
      ],
    }], t)
    expect(mediaRun.title).toBe('已阅览 2 段视频')
    expect(mediaRun.kind).toBe('media')

    const keyframeRun = describeActivityRun([{
      type: 'tool-group',
      key: 'kf',
      toolCalls: [
        { id: 'k1', name: 'extract_keyframes', status: 'completed', arguments: { path: `hongbaoshu://attachment/${recordingId1}` } },
        { id: 'k2', name: 'extract_keyframes', status: 'completed', arguments: { path: `hongbaoshu://attachment/${recordingId2}` } },
      ],
    }], t)
    expect(keyframeRun.title).toBe('已查看 2 段画面')

    const streamingScript = describeActivityRun([{
      type: 'tool-call',
      key: 'sc-live',
      toolCall: { id: 'sc-live', name: 'run_tool_script', status: 'pending', arguments: {}, argumentsJson: '{"title":"切换第二个视频","code":"await ' },
    }], t)
    expect(streamingScript.title).toBe('正在执行 · 切换第二个视频')

    const completedScript = describeActivityRun([{
      type: 'tool-group',
      key: 'sc-done',
      toolCalls: [
        { id: 'sc-1', name: 'run_tool_script', status: 'completed', arguments: { title: '切换第二个视频', code: 'return 1' } },
        { id: 'b-1', parentCallId: 'sc-1', name: 'browser', status: 'completed', arguments: { action: 'snapshot' } },
        { id: 'b-2', parentCallId: 'sc-1', name: 'browser', status: 'completed', arguments: { action: 'click' } },
        { id: 'b-3', parentCallId: 'sc-1', name: 'browser', status: 'completed', arguments: { action: 'snapshot' } },
      ],
    }], t)
    expect(completedScript.title).toBe('已完成 3 项浏览器操作')
  })
})
