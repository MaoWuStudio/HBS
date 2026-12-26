// SPDX-License-Identifier: MPL-2.0
import {
  call,
  fixture,
  installAgentTaskDispatchHarnessLifecycle,
  providerProjections,
  results,
  send,
  text,
} from './test-support/agent-task-dispatch-harness'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { AGENT_TASK_TOOL_NAMES } from '@shared/agents/agentTaskTools'
import { defaultAgentProfiles } from '@shared/agents/agentProfiles'
import { readSubagentProfiles } from '@shared/agents/subagentProfiles'
import { resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { STAGE_WORKFLOW_TOOL_NAMES, type StageWorkflow } from '@shared/workflows/stageWorkflows'
import { getExtensionManager } from '../../extensions/extension-manager-instance'
import { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import { assertAgentTaskAuthorization } from '../../harness/agents/agent-task-session'
import { currentStageWorkflowService } from '../../harness/agents/stage-workflow-service'
import { conversationContextPolicy } from '../../harness/context/conversation-context-policy'
import { getDb, getMessages, getSessionById } from '../../persistence/database/app-database'
import { readHbsHarnessCoreSessionHistory } from '../../persistence/database/hbs-harness-core-session-history-read'
import { loadHbsHarnessCoreSnapshotInDatabase } from '../../persistence/database/hbs-harness-storage'
import { replaceLatestSessionUserTurn } from '../../persistence/database/session-history-rewind'
import { createMainOwnedSession } from '../../persistence/main-owned-session-service'
import { projectRendererSessionHistoryCommit } from '../../persistence/session-history-commit-read-model'

describe('native task execution, profiles, budgets, workflows, and usage', () => {
  installAgentTaskDispatchHarnessLifecycle('dispatch-execution-')

  it('lets Live review the latest direct child result without consuming it, and withdraws it on rewind', async () => {
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { createHostLiveVoiceSessionAgentBridge } = await import('../../voice/live-session-context-bridge')
    const { LiveTaskHandoff } = await import('../../voice/live-task-updates')
    const { id: sessionId } = createMainOwnedSession({ title: 'Check background handoff', provisional: false })
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const handoff = new LiveTaskHandoff(callId!)
    const bridge = createHostLiveVoiceSessionAgentBridge()
    const received: string[] = []
    const detach = bridge.subscribeSessionUpdates!(sessionId, update => {
      if (update.background && handoff.observe(update)) received.push(update.background.taskId)
    }, callId)
    const result = 'Both checks passed.\n\n' + 'Supporting data. '.repeat(25)
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        if (request.sessionId !== sessionId) yield { type: 'text_delta', delta: result }
        else if (!request.messages.some(message => message.toolResult?.callId === 'delegate')) {
          yield call(request, 'delegate', 'dispatch_agent_task', { title: 'Review', prompt: 'Private child prompt' })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        } else yield { type: 'text_delta', delta: 'Delegated.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    try {
      expect(await send(sessionId, 'Delegate the checks.')).toMatchObject({ ok: true })
      const service = currentAgentTaskService()!
      const task = service.list(sessionId)[0]!
      await vi.waitFor(() => expect(service.get(sessionId, task.id).executions[0]?.status).toBe('completed'))
      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 4500 })
      const inbox = service.pendingResults(sessionId)
      const brief = handoff.backgroundBrief()
      expect(brief).toMatchObject({ source: 'agent_task', status: 'completed', summary: expect.stringContaining('Both checks passed') })
      expect(JSON.stringify(brief)).not.toMatch(/Private child prompt|Supporting data/u)
      expect(handoff.recall({ taskId: received[0] })).toMatchObject({ excerpts: [{ text: expect.stringContaining('Supporting data') }] })
      expect(service.pendingResults(sessionId)).toEqual(inbox)
      const { authorization } = service.documentForChild(task.childSessionId)!
      replaceLatestSessionUserTurn({ sessionId, userMessageId: authorization.messageId })
      expect(handoff.backgroundBrief()).toBeUndefined()
      expect(handoff.recall({ taskId: received[0] }).ok).toBe(false)
    } finally {
      detach()
      livePerception.end(callId!)
    }
  }, 15000)

  it('keeps reporting the running execution when a follow-up is queued behind it', async () => {
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { createHostLiveVoiceSessionAgentBridge } = await import('../../voice/live-session-context-bridge')
    const { LiveTaskHandoff } = await import('../../voice/live-task-updates')
    const { id: sessionId } = createMainOwnedSession({ title: 'Queue handoff', provisional: false })
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const handoff = new LiveTaskHandoff(callId!)
    const detach = createHostLiveVoiceSessionAgentBridge().subscribeSessionUpdates!(sessionId, update => handoff.observe(update), callId)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        if (request.sessionId !== sessionId) {
          await gate
          yield { type: 'text_delta', delta: 'Review complete.' }
        } else if (!request.messages.some(message => message.toolResult?.callId === 'delegate')) {
          yield call(request, 'delegate', 'dispatch_agent_task', { title: 'Review', prompt: 'Check the document.' })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        } else yield { type: 'text_delta', delta: 'Started.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    try {
      expect(await send(sessionId, 'Check the document.')).toMatchObject({ ok: true })
      const service = currentAgentTaskService()!
      const task = service.list(sessionId)[0]!
      await vi.waitFor(() => expect(service.get(sessionId, task.id).executions[0]?.status).toBe('running'))
      const queued = service.followup(sessionId, task.id, 'revision', 'Follow-up content')
      expect(queued.executions.map(item => item.status)).toEqual(['running', 'queued'])
      await vi.waitFor(() => expect(handoff.backgroundBrief()).toMatchObject({ source: 'agent_task', status: 'running' }), { timeout: 4500 })
      expect(JSON.stringify(handoff.backgroundBrief())).not.toContain('Follow-up content')
      release()
      await vi.waitFor(() => expect(service.get(sessionId, task.id).executions[1]?.status).toBe('completed'))
      expect(handoff.backgroundBrief()?.status).not.toBe('running')
    } finally {
      release()
      detach()
      livePerception.end(callId!)
    }
  }, 12000)

  it('dispatches and inspects a subtask authorized by a packed user message until that message is rewound', async () => {
    const session = createMainOwnedSession({ title: 'Packed subtask authorization', provisional: false })
    const content = 'Delegate the review and inspect the result. '.repeat(20).trimEnd()
    let inspected: Record<string, unknown> | undefined
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        if (request.sessionId !== session.id) {
          yield { type: 'text_delta', delta: 'Review complete.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        if (!request.messages.some(message => message.toolResult?.callId === 'packed-source-dispatch')) {
          yield call(request, 'packed-source-dispatch', 'dispatch_agent_task', { title: 'Review', prompt: 'Review the task.' })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (!request.messages.some(message => message.toolResult?.callId === 'packed-source-inspect')) {
          const task = currentAgentTaskService()!.list(session.id)[0]
          yield call(request, 'packed-source-inspect', 'inspect_agent_tasks', task ? { task_id: task.id, timeout_ms: 5000 } : {})
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        inspected = results(request).at(-1)
        yield { type: 'text_delta', delta: 'Done.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    expect(await send(session.id, content)).toMatchObject({ ok: true, completed: true })
    expect(getDb().prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user'").pluck().get(session.id)).toBe('')
    expect(inspected).toMatchObject({
      timedOut: false,
      task: { executions: [{ status: 'completed', result: 'Review complete.' }] },
    })

    const service = currentAgentTaskService()!
    const task = service.list(session.id)[0]!
    const { authorization } = service.documentForChild(task.childSessionId)!
    expect(authorization.content).toBe(content)
    expect(() => assertAgentTaskAuthorization({ ...authorization, content: '' })).toThrow('agent_task_user_source_changed')
    replaceLatestSessionUserTurn({ sessionId: session.id, userMessageId: authorization.messageId })
    expect(() => assertAgentTaskAuthorization(authorization)).toThrow('agent_task_user_source_changed')
  })

  it('advertises an installed package role and injects its interpolated instructions only into the delegated child', async () => {
    const source = path.join(fixture.root, 'plugin-role-fixture')
    fs.mkdirSync(path.join(source, 'agents'), { recursive: true })
    fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({ name: 'sample.roles', version: '1.0.0' }))
    fs.writeFileSync(path.join(source, 'agents/editor.md'), '---\ndescription: Edit drafts\npermissionMode: approve_for_me\ntools: [todo_write]\n---\nPLUGIN_ROLE_BODY ${PLUGIN_ROOT}')
    const manager = getExtensionManager(), installed = await manager.installDirectory(source)
    const id = `plugin:${installed.packageId}:editor`
    const session = createMainOwnedSession({ title: 'Package role', provisional: false })
    let advertised = '', child: HarnessModelRequest | undefined
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (request.sessionId !== session.id) {
          child = request
          yield { type: 'text_delta', delta: 'Child edited the draft.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        expect(JSON.stringify(request.context)).not.toContain('PLUGIN_ROLE_BODY')
        const data = results(request)
        if (!data.length) {
          advertised = request.tools.find(tool => tool.name === 'dispatch_agent_task')?.description ?? ''
          yield call(request, 'plugin-role-spawn', 'dispatch_agent_task', { title: 'Edit draft', prompt: 'Edit the draft', profile_id: id })
        } else if (data.length === 1) yield call(request, 'plugin-role-wait', 'inspect_agent_tasks', { task_id: (data[0].task as { id: string }).id, timeout_ms: 5000 })
        else { yield { type: 'text_delta', delta: 'Parent finished.' }; yield { type: 'done', finishReason: 'stop' }; return }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    }
    try {
      expect(await send(session.id, 'Delegate editing.')).toMatchObject({ ok: true, assistantResponseText: 'Parent finished.' })
      expect(advertised).toContain(id)
      expect(advertised).not.toContain('PLUGIN_ROLE_BODY')
      const body = child?.context.find(item => item.id === `plugin-role:${installed.packageId}:editor`)?.content[0]
      expect(body).toMatchObject({ type: 'text', text: expect.stringContaining('PLUGIN_ROLE_BODY ') })
      expect(JSON.stringify(body)).not.toMatch(/permissionMode|\$\{PLUGIN_ROOT\}/)
      expect(child?.tools.map(tool => tool.name)).not.toContain('todo_write')
      const task = currentAgentTaskService()!.documentForChild(child!.sessionId)!
      expect(task.settings.subagent).toMatchObject({ id, personaId: 'master' })
      expect(task.settings.subagent).not.toHaveProperty('permissionMode')
      expect(task.settings.allowedTools).not.toContain('todo_write')
    } finally { await manager.setEnabled(installed.id, false) }
  })

  it('applies persona creation and program choices on the next turn while retaining existing task controls', async () => {
    fixture.personas = defaultAgentProfiles.map(profile => ({ ...profile, tools: { ...profile.tools, run_code: false, start_workflow: false, todo_write: false } }))
    fixture.agentDefaultsVersion = 1
    let resumed = 0
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const names = request.tools.map(tool => tool.name)
        if (text(request).includes('CHOICES_CHILD')) { yield { type: 'text_delta', delta: 'Retained child result.' }; yield { type: 'done', finishReason: 'stop' }; return }
        if (text(request).includes('CHECK_NEXT_CHOICES')) {
          expect(names).not.toContain('dispatch_agent_task'); expect(names).not.toContain('start_workflow')
          expect(names).not.toContain('skills_read'); expect(names).toContain('run_tool_script')
          expect(names).toContain('inspect_agent_tasks')
          expect(names).not.toContain('interrupt_agent')
          expect(request.tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain('interrupt_agent')
          if (!resumed++) {
            yield call(request, 'read-existing-child', 'inspect_agent_tasks', { task_id: currentAgentTaskService()!.list(request.sessionId)[0].id, timeout_ms: 0 })
            yield { type: 'done', finishReason: 'tool_calls' }; return
          }
          yield { type: 'text_delta', delta: 'Existing result remains readable.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        expect(names).toContain('dispatch_agent_task'); expect(names).not.toContain('run_tool_script'); expect(names).not.toContain('todo_write')
        const data = results(request)
        if (!data.length) yield call(request, 'choices-spawn', 'dispatch_agent_task', { title: 'Choices child', prompt: 'CHOICES_CHILD' })
        else if (data.length === 1) yield call(request, 'choices-wait', 'inspect_agent_tasks', { task_id: (data[0].task as { id: string }).id, timeout_ms: 5000 })
        else { yield { type: 'text_delta', delta: 'First turn complete.' }; yield { type: 'done', finishReason: 'stop' }; return }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    }
    const session = createMainOwnedSession({ title: 'Tool choices', provisional: false })
    expect(await send(session.id, 'Create a child task.')).toMatchObject({ ok: true })
    fixture.personas = fixture.personas.map(profile => ({ ...profile, tools: { ...profile.tools, spawn_agent: false, run_code: true, skills_read: false } }))
    expect(await send(session.id, 'CHECK_NEXT_CHOICES', 'deepseek', 'deepseek-v4-flash', {
      requestId: 'choices-next',
      messageId: 'choices-next-user',
      omitThinkingTier: true,
    })).toMatchObject({ ok: true, assistantResponseText: 'Existing result remains readable.' })
    expect(resumed).toBe(2)
  })

  it.each([false, true])('uses the shared general persona and returns child evidence to the parent (upgrade after acceptance: %s)', async upgradeAfterAcceptance => {
    const applyDefaults = () => {
      fixture.personas = defaultAgentProfiles
      fixture.agentDefaultsVersion = 1
      fixture.subagents = readSubagentProfiles(undefined, defaultAgentProfiles)
    }
    const service = currentAgentTaskService()!, originalSpawn = service.spawn.bind(service)
    const spawn = vi.spyOn(service, 'spawn').mockImplementation((...args) => {
      const task = originalSpawn(...args)
      if (upgradeAfterAcceptance) applyDefaults()
      return task
    })
    if (!upgradeAfterAcceptance) applyDefaults()
    let childRequest: HarnessModelRequest | undefined
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (text(request).includes('GENERAL_PERSONA_CHILD')) {
          childRequest = request
          yield { type: 'text_delta', delta: 'Child evidence returned.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        const data = results(request)
        if (!data.length) yield call(request, 'default-worker', 'dispatch_agent_task', { title: 'Implementation task', prompt: 'GENERAL_PERSONA_CHILD', profile_id: 'coder' })
        else if (data.length === 1) yield call(request, 'default-wait', 'inspect_agent_tasks', { task_id: (data[0].task as { id: string }).id, timeout_ms: 5000 })
        else {
          expect(JSON.stringify(data)).toContain('Child evidence returned.')
          yield { type: 'text_delta', delta: 'Parent integrated the child result.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    }
    try {
      const session = createMainOwnedSession({ title: 'Shared default persona', provisional: false })
      expect(await send(session.id, 'Delegate an implementation task.', 'deepseek', 'deepseek-v4-flash', { omitThinkingTier: true }))
        .toMatchObject({ ok: true, assistantResponseText: 'Parent integrated the child result.' })
      const task = service.list(session.id)[0]
      expect(task).toMatchObject({ profileId: upgradeAfterAcceptance ? 'coder' : 'master', provider: 'deepseek', model: 'deepseek-v4-flash', executions: [{ status: 'completed' }] })
      expect(childRequest?.systemPrompt).toContain('讨论、判断还是实际行动')
      expect(childRequest?.systemPrompt).not.toContain('你是当前 Chat 会话的主协作智能体')
      expect(childRequest?.systemPrompt).not.toContain('Claude Worker')
      expect(childRequest?.reasoning).toBeUndefined()
      expect(getSessionById(task.childSessionId)?.metadata).not.toHaveProperty('preferredThinkingTier')
      expect(JSON.stringify(childRequest?.context)).toContain('Your final response is returned to the parent')
      expect(JSON.stringify(childRequest?.context)).toContain(session.id)
      expect(getSessionById(task.childSessionId)?.metadata?.agentConfig).toMatchObject({ id: 'master' })
    } finally { spawn.mockRestore() }
  })

  it('reports unreadable subagent configuration as a tool failure while allowing the model to continue', async () => {
    fixture.subagents = { version: 9, future: 'retained' }
    let description = '', failure = ''
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const output = request.messages.find(message => message.role === 'tool')
        if (!output) {
          description = request.tools.find(tool => tool.name === 'dispatch_agent_task')?.description ?? ''
          yield call(request, 'unsupported-config', 'dispatch_agent_task', { title: 'Configured task', prompt: 'Do work', profile_id: 'reviewer' })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        failure = JSON.stringify(output)
        yield { type: 'text_delta', delta: 'The configuration could not be read; I can continue here.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const session = createMainOwnedSession({ title: 'Unknown subagent settings', provisional: false })
    expect(await send(session.id, 'Try the configured reviewer.')).toMatchObject({ ok: true, assistantResponseText: 'The configuration could not be read; I can continue here.' })
    expect(description).toContain('subagent_profiles_storage_unsupported')
    expect(failure).toContain('subagent_profiles_storage_unsupported')
    expect(failure).toContain('"status":"failed"')
    expect(currentAgentTaskService()!.list(session.id)).toEqual([])
    expect(fixture.subagents).toEqual({ version: 9, future: 'retained' })
  })

  it('applies the configured model, persona, reasoning and input budget and passes only completed parent turns', async () => {
    fixture.subagents = {
      version: 1,
      revision: 1,
      profiles: [{
        id: 'independent-review',
        name: '独立审查',
        description: 'Review independently with the configured model.',
        enabled: true,
        personaId: 'reviewer',
        model: { provider: 'xai', model: 'grok-4.6' },
        thinkingTier: 'high',
        inputBudgetTokens: 64000,
        contextTurns: 1,
        permissionMode: 'request',
      }],
    }
    const session = createMainOwnedSession({ title: 'Configured subagent', provisional: false })
    let observedChild: HarnessModelRequest | undefined
    let advertisedProfiles = ''
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: true },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const prompt = text(request), data = results(request)
        if (prompt.includes('HISTORY_BASE') && !prompt.includes('CONFIGURED_CHILD')) {
          yield { type: 'reasoning_delta', delta: 'PRIVATE_PARENT_REASONING' }
          yield { type: 'text_delta', delta: 'COMPLETE_PARENT_ANSWER' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        if (prompt.includes('CONFIGURED_CHILD')) {
          observedChild = request
          yield { type: 'text_delta', delta: 'Configured child completed.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        if (!data.length) {
          advertisedProfiles = JSON.stringify(request.tools.find(tool => tool.name === 'dispatch_agent_task'))
          if (!request.tools.some(tool => tool.name === 'dispatch_agent_task')) { yield { type: 'text_delta', delta: JSON.stringify(request.tools.map(tool => tool.name)) }; yield { type: 'done', finishReason: 'stop' }; return }
          if (request.messages.some(message => message.role === 'tool')) { yield { type: 'text_delta', delta: JSON.stringify(request.messages.filter(message => message.role === 'tool')) }; yield { type: 'done', finishReason: 'stop' }; return }
          yield call(request, 'configured-spawn', 'dispatch_agent_task', { title: 'Configured review', prompt: 'CONFIGURED_CHILD', profile_id: 'independent-review' })
        } else if (data.length === 1) yield call(request, 'configured-wait', 'inspect_agent_tasks', { task_id: (data[0].task as { id: string }).id, timeout_ms: 5000 })
        else {
          yield { type: 'text_delta', delta: 'Configured dispatch completed.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    }
    expect(await send(session.id, 'HISTORY_BASE', 'deepseek', 'deepseek-v4-flash', {
      requestId: 'history-configured',
      messageId: 'history-configured-user',
      omitThinkingTier: true,
    })).toMatchObject({ ok: true })
    expect(await send(session.id, 'MAIN_IN_PROGRESS')).toMatchObject({ ok: true, assistantResponseText: 'Configured dispatch completed.' })
    const task = currentAgentTaskService()!.list(session.id)[0]
    expect(task).toMatchObject({ profileId: 'reviewer', provider: 'xai', model: 'grok-4.6', executions: [{ status: 'completed' }] })
    expect(advertisedProfiles).toContain('Review independently with the configured model.')
    expect(advertisedProfiles).toContain('xai/grok-4.6')
    expect(observedChild?.modelId).toBe('grok-4.6')
    expect(observedChild?.reasoning).toMatchObject({ effort: 'high' })
    expect(observedChild?.systemPrompt).toContain('PROFILE_INSTRUCTIONS_reviewer')
    expect(text(observedChild!)).toContain('HISTORY_BASE')
    expect(text(observedChild!)).toContain('COMPLETE_PARENT_ANSWER')
    expect(text(observedChild!)).not.toContain('PRIVATE_PARENT_REASONING')
    expect(text(observedChild!)).not.toContain('MAIN_IN_PROGRESS')
    expect(getSessionById(task.childSessionId)?.metadata).toMatchObject({ preferredThinkingTier: 'high', conversationInputBudgetV1: { inputBudgetTokens: 64000 } })
    expect(getSessionById(session.id)?.metadata?.preferredApiProvider).not.toBe('xai')
  })

  it.each([
    { budget: 20_000, disabled: false, compacted: true },
    { budget: undefined, disabled: false, compacted: false },
    { budget: 1_000_000, disabled: false, compacted: false },
    { budget: 20_000, disabled: true, compacted: false },
  ])('reuses normal child compaction and effective input limits (budget: $budget, disabled: $disabled)', async ({ budget, disabled, compacted }) => {
    // Keep the parent's large task receipts verbatim so this fixture exercises
    // only the child's normal profile-policy resolution and compactor.
    fixture.compaction = { enabled: false, summaryPrompt: 'KEEP_CHILD_DECISIONS_AND_REFERENCES' }
    fixture.childCompaction = { ...fixture.compaction, enabled: !disabled }
    fixture.subagents = {
      version: 1,
      revision: 0,
      profiles: [{
        id: 'context-worker',
        name: 'Context worker',
        description: '',
        enabled: true,
        personaId: 'reviewer',
        ...(budget === undefined ? {} : { inputBudgetTokens: budget }),
      }],
    }
    const original = 'Original child decision and exact reference. '.repeat(2_500)
    const summaries: HarnessModelRequest[] = [], childAnswers: HarnessModelRequest[] = []
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (request.trailingUserInstruction) {
          summaries.push(request)
          yield { type: 'text_delta', delta: 'Retained child decisions and exact references.' }
          yield { type: 'done', finishReason: 'stop' }; return
        }
        const prompt = text(request), data = results(request)
        if (prompt.includes('CONTEXT_CHILD_')) {
          childAnswers.push(request)
          yield { type: 'text_delta', delta: prompt.includes('CONTEXT_CHILD_FOLLOWUP') ? 'Child continued after applying its context policy.' : original }
          yield { type: 'done', finishReason: 'stop' }; return
        }
        const task = data[0]?.task as { id: string } | undefined
        if (!data.length) yield call(request, 'context-spawn', 'dispatch_agent_task', { title: 'Context worker', prompt: 'CONTEXT_CHILD_FIRST', profile_id: 'context-worker' })
        else if (data.length === 1) yield call(request, 'context-wait-first', 'inspect_agent_tasks', { task_id: task!.id, timeout_ms: 5000 })
        else if (data.length === 2) {
          expect(data[1], JSON.stringify((data[1]?.task as { executions?: Array<{ status: string; error?: string }> })?.executions?.map(({ status, error }) => ({ status, error })))).toMatchObject({ timedOut: false, task: { executions: [{ status: 'completed' }] } })
          yield call(request, 'context-followup', 'dispatch_agent_task', { task_id: task!.id, prompt: 'CONTEXT_CHILD_FOLLOWUP' })
        } else if (data.length === 3) yield call(request, 'context-wait-followup', 'inspect_agent_tasks', { task_id: task!.id, timeout_ms: 5000 })
        else {
          expect(data[3]).toMatchObject({ timedOut: false, task: { executions: [{ status: 'completed' }, { status: 'completed' }] } })
          yield { type: 'text_delta', delta: 'Child context checked.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    }
    const session = createMainOwnedSession({ title: 'Child context policy', provisional: false })
    const result = await send(session.id, 'Run the context worker, then continue in the same child.')
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, assistantResponseText: 'Child context checked.' })
    const task = currentAgentTaskService()!.list(session.id)[0]
    const database = getDb()
    const snapshot = database.transaction(() => loadHbsHarnessCoreSnapshotInDatabase(database, task.childSessionId))()!
    expect(snapshot.contextCheckpoints.length > 0).toBe(compacted)
    expect(summaries.length > 0).toBe(compacted)
    expect(snapshot.messages.some(message => message.content.some(part => part.type === 'text' && part.text === original))).toBe(true)
    const history = readHbsHarnessCoreSessionHistory({ sessionId: task.childSessionId })
    const metadata = [...history.messages].reverse().find(message => message.role === 'assistant')?.metadata
    const budgetMetadata = (JSON.parse(metadata ?? '{}') as { runtimeContextBudget?: unknown }).runtimeContextBudget
    const expectedTriggerTokens = budget === 20_000 ? 18_947 : 121_263
    expect(budgetMetadata).toMatchObject({
      contextWindowTokens: 128_000,
      autoCompactTriggerTokens: expectedTriggerTokens,
      ...(budget === undefined ? {} : { inputBudgetTokens: budget, effectiveInputBudgetTokens: Math.min(budget, 128_000) }),
    })
    expect(conversationContextPolicy.read({ sessionId: task.childSessionId, selection: { backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash' } }))
      .toMatchObject({
        effectiveInputBudgetTokens: budget === 20_000 ? 20_000 : 128_000,
        automaticCompaction: !disabled,
        autoCompactTriggerTokens: expectedTriggerTokens,
      })
    if (budget === undefined) expect(getSessionById(task.childSessionId)?.metadata?.conversationInputBudgetV1).toBeUndefined()
    if (compacted) {
      const summary = summaries[0], answer = childAnswers.at(-1)!
      expect(summary.sessionId).toBe(task.childSessionId)
      expect(summary.trailingUserInstruction).toContain('KEEP_CHILD_DECISIONS_AND_REFERENCES')
      expect(summary.trailingUserInstruction).toContain('摘要长度建议：')
      expect(summary.systemPrompt).toBe(answer.systemPrompt)
      expect(summary.systemPromptCachePrefixLength).toBe(answer.systemPromptCachePrefixLength)
      expect(summary.context).toEqual(answer.context)
      expect(summary.tools).toEqual(answer.tools)
    }
  }, 20000)

  it.each([
    { profileId: 'coder', provider: 'deepseek', model: 'deepseek-v4-flash' },
    { profileId: 'reviewer', provider: 'deepseek', model: 'deepseek-v4-flash' },
    { profileId: 'coder', provider: 'xai', model: 'grok-4.6' },
    { profileId: 'reviewer', provider: 'xai', model: 'grok-4.6' },
  ])('runs $profileId with the parent $provider model and follows up in the same child', async ({ profileId, provider, model }) => {
    const session = createMainOwnedSession({ title: 'Explicit native profile', provisional: false })
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const prompt = text(request), data = results(request)
        if (prompt.includes('PROFILE_CHILD_')) {
          expect(request.modelId).toBe(model)
          expect(JSON.stringify(request)).toContain(`PROFILE_INSTRUCTIONS_${profileId}`)
          yield { type: 'text_delta', delta: prompt.includes('PROFILE_CHILD_FOLLOWUP') ? 'PROFILE_CHILD_FOLLOWUP' : 'PROFILE_CHILD_FIRST' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }
          yield { type: 'done', finishReason: 'stop' }; return
        }
        const task = data.find(entry => entry.task)?.task as { id: string; executions: Array<{ id: string; status: string }> } | undefined
        if (!data.length) {
          expect(request.systemPrompt).toContain('「关于你」只在用户明确要求时修改')
          expect(request.systemPrompt).toContain('任何操作模式下，修改用户资料都必须通过本次人工确认')
          const profiles = JSON.stringify(request.tools.find(tool => tool.name === 'dispatch_agent_task'))
          expect(profiles).toContain('inherit parent model')
          expect(profiles).not.toContain('sonnet')
          const directory = request.tools.find(tool => tool.name === 'access_tool_catalog')?.description
          expect(request.tools.some(tool => tool.name === 'inspect_agent_tasks')).toBe(true)
          for (const name of ['interrupt_agent', 'inspect_workflows']) expect(directory).toContain(name)
          yield call(request, 'profile-spawn', 'dispatch_agent_task', { title: 'Profile child', prompt: 'PROFILE_CHILD_FIRST', profile_id: profileId })
        } else if (data.length === 1) {
          const directory = request.tools.find(tool => tool.name === 'access_tool_catalog')?.description
          expect(request.tools.some(tool => tool.name === 'inspect_agent_tasks')).toBe(true)
          expect(directory).toContain('interrupt_agent')
          yield call(request, 'profile-list-after', 'inspect_agent_tasks', {})
        } else if (data.length === 2) {
          expect(data[1].tasks).toEqual([expect.objectContaining({ id: task!.id })])
          yield call(request, 'profile-wait-first', 'inspect_agent_tasks', { task_id: task!.id, timeout_ms: 5000 })
        } else if (data.length === 3) {
          expect(data[2], JSON.stringify(data[2])).toMatchObject({ timedOut: false, task: { executions: [{ status: 'completed', result: 'PROFILE_CHILD_FIRST' }] } })
          yield call(request, 'profile-followup', 'dispatch_agent_task', { task_id: task!.id, prompt: 'PROFILE_CHILD_FOLLOWUP' })
        } else if (data.length === 4) {
          const followed = data[3].task as typeof task
          expect(data[3]).toMatchObject({ receipt: 'accepted', execution_id: followed!.executions[1].id })
          expect(followed!.executions[1].status).toBe('starting')
          yield call(request, 'profile-wait-followup', 'inspect_agent_tasks', { task_id: task!.id, execution_id: followed!.executions[1].id, timeout_ms: 5000 })
        } else {
          expect(data[4]).toMatchObject({
            timedOut: false,
            task: {
              executions: [
                { status: 'completed', result: 'PROFILE_CHILD_FIRST' },
                { status: 'completed', result: 'PROFILE_CHILD_FOLLOWUP' },
              ],
            },
          })
          yield { type: 'text_delta', delta: 'Profile and followup completed.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    }
    const outcome = await send(session.id, 'MAIN_PROFILE', provider, model)
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, assistantResponseText: 'Profile and followup completed.' })
    const task = currentAgentTaskService()!.list(session.id)[0]
    expect(task).toMatchObject({ profileId, provider, model, queuePaused: false })
    expect(task.executions.every(execution => execution.usageIncomplete === false)).toBe(true)
    const child = getSessionById(task.childSessionId)!
    expect(child.metadata?.agentConfig).toMatchObject({ id: profileId, futureProfileField: { retained: true } })
    expect(child.metadata?.agentConfig).not.toHaveProperty('summary')
    expect(child.metadata?.agentConfig).not.toHaveProperty('scenario')
    expect(child.metadata).toMatchObject({ preferredApiProvider: provider, preferredThinkingTier: 'off' })
    const history = readHbsHarnessCoreSessionHistory({ sessionId: child.id })
    expect(projectRendererSessionHistoryCommit('chat_assistant_terminal', { ...history, sessionId: child.id }).session)
      .toMatchObject({ sessionKind: 'agent_task', parentSessionId: session.id })
  }, 20000)

  it('rejects a CLI profile at the native tool boundary without creating a child', async () => {
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (!request.messages.some(message => message.role === 'tool')) {
          yield call(request, 'cli-spawn', 'dispatch_agent_task', { title: 'Unsupported CLI', prompt: 'Do not execute.', profile_id: 'external-cli' })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        expect(JSON.stringify(request.messages)).toContain('agent_task_native_profile_unavailable')
        yield { type: 'text_delta', delta: 'Only native profiles can be delegated.' }; yield { type: 'done', finishReason: 'stop' }
      },
    }
    const session = createMainOwnedSession({ title: 'CLI rejection', provisional: false })
    expect(await send(session.id, 'Check the unavailable profile.')).toMatchObject({ ok: true })
    expect(currentAgentTaskService()!.list(session.id)).toHaveLength(0)
  })

  it.each(providerProjections)('projects normal chat and delegated turns through $name', async ({ project }) => {
    fixture.workflowEnabled = true
    let projectedSamples = 0
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const taskNames = AGENT_TASK_TOOL_NAMES.map(resolveBuiltinToolWireAlias)
        const workflowNames = STAGE_WORKFLOW_TOOL_NAMES.map(resolveBuiltinToolWireAlias)
        const projected = project(request)
        const directory = request.tools.find(tool => tool.name === 'access_tool_catalog')?.description
        expect(projected).toContain('access_tool_catalog')
        for (const name of [...taskNames, ...workflowNames]) {
          if (name === 'dispatch_agent_task') {
            expect(projected).toContain(name)
            const profiles = request.tools.find(tool => tool.name === name)?.description
            expect(profiles).toContain('Test coordinator')
            expect(profiles).not.toContain('Existing CLI profile')
          } else if (name === 'inspect_agent_tasks') {
            expect(projected).toContain(name)
            expect(directory).not.toContain(name)
          } else {
            expect(projected).not.toContain(name)
            expect(directory).toContain(name)
          }
        }
        projectedSamples++
        if (text(request).includes('ORDINARY_CHAT')) {
          yield { type: 'text_delta', delta: 'Normal reply.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        if (text(request).includes('PROVIDER_CHILD')) {
          yield { type: 'text_delta', delta: 'Projected child result.' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, cachedInputTokens: 0, inputTokensScope: 'billing' } }
          yield { type: 'done', finishReason: 'stop' }; return
        }
        const data = results(request)
        if (!data.length) {
          yield call(request, 'provider-spawn', 'dispatch_agent_task', { title: 'Provider child', prompt: 'PROVIDER_CHILD' })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        if (!data.some(entry => entry.timedOut === false)) {
          const task = data[0].task as { id: string }
          yield call(request, 'provider-wait', 'inspect_agent_tasks', { task_id: task.id, timeout_ms: 5000 })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        yield { type: 'text_delta', delta: 'Provider projection completed.' }; yield { type: 'done', finishReason: 'stop' }
      },
    }
    const ordinary = createMainOwnedSession({ title: 'Ordinary provider chat', provisional: false })
    const reply = await send(ordinary.id, 'ORDINARY_CHAT')
    expect(reply, JSON.stringify(reply)).toMatchObject({ ok: true, completed: true, assistantResponseText: 'Normal reply.' })
    expect(currentAgentTaskService()!.list(ordinary.id)).toHaveLength(0)
    const session = createMainOwnedSession({ title: 'Provider tool projection', provisional: false })
    const outcome = await send(session.id, 'Check native task tools.')
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true, assistantResponseText: 'Provider projection completed.' })
    expect(projectedSamples).toBeGreaterThanOrEqual(5)
    expect(currentAgentTaskService()!.list(session.id)[0].executions[0]).toMatchObject({
      status: 'completed',
      result: 'Projected child result.',
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, cachedInputTokens: 0 },
      usageIncomplete: false,
    })
  }, 20000)

  it('executes a declarative dependency graph through real Core tools and reads exact predecessor outputs', async () => {
    fixture.workflowEnabled = true
    let entered = 0, release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const prompt = text(request), data = results(request)
        if (prompt.includes('WORKFLOW_ALPHA') || prompt.includes('WORKFLOW_BETA')) {
          entered++; if (entered === 2) release(); await barrier
          yield { type: 'text_delta', delta: prompt.includes('WORKFLOW_ALPHA') ? 'alpha evidence' : 'beta evidence' }
          yield { type: 'done', finishReason: 'stop' }; return
        }
        if (prompt.includes('WORKFLOW_REPORT')) {
          const workflowId = prompt.match(/workflow ([0-9a-f-]+)/)?.[1]
          expect(workflowId).toBeTruthy()
          if (!data.length) {
            yield call(request, 'read-graph', 'inspect_workflows', { workflow_id: workflowId!, timeout_ms: 0 })
            yield call(request, 'self-wait', 'inspect_workflows', { workflow_id: workflowId!, timeout_ms: 1000 })
            yield { type: 'done', finishReason: 'tool_calls' }; return
          }
          if (!data.some(entry => entry.task)) {
            expect(JSON.stringify(request.messages)).toContain('stage_workflow_wait_cycle')
            const graph = data.find(entry => entry.workflow)!.workflow as StageWorkflow
            for (const node of graph.nodes.filter(node => node.id !== 'report')) yield call(request, `read-${node.id}`, 'inspect_agent_tasks', { task_id: node.attempts.at(-1)!.taskId, timeout_ms: 0 })
            yield { type: 'done', finishReason: 'tool_calls' }; return
          }
          expect(JSON.stringify(data)).toContain('alpha evidence'); expect(JSON.stringify(data)).toContain('beta evidence')
          yield { type: 'text_delta', delta: 'Both dependency results were read and summarized.' }; yield { type: 'done', finishReason: 'stop' }; return
        }
        if (!data.length) {
          yield call(request, 'start-graph', 'start_workflow', {
            title: 'Parallel review',
            nodes: [
              { id: 'alpha', title: 'Alpha', prompt: 'WORKFLOW_ALPHA', depends_on: [], stage: 'Review' },
              { id: 'beta', title: 'Beta', prompt: 'WORKFLOW_BETA', depends_on: [], stage: 'Review' },
              { id: 'report', title: 'Report', prompt: 'WORKFLOW_REPORT', depends_on: ['alpha', 'beta'], stage: 'Report' },
            ],
          })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        expect(data[0]).toMatchObject({ receipt: 'accepted' })
        yield { type: 'text_delta', delta: 'Workflow scheduled; progress is in the task panel.' }; yield { type: 'done', finishReason: 'stop' }
      },
    }
    const session = createMainOwnedSession({ title: 'Stage workflow parent', provisional: false })
    expect(await send(session.id, 'RUN_DECLARATIVE_GRAPH')).toMatchObject({ ok: true })
    const workflows = currentStageWorkflowService()!, initial = workflows.list(session.id)[0]!
    await vi.waitFor(() => expect(workflows.get(session.id, initial.id).status).toBe('completed'), { timeout: 10000 })
    const graph = workflows.get(session.id, initial.id)
    expect(graph.nodes.map(node => node.status)).toEqual(['completed', 'completed', 'completed'])
    const report = currentAgentTaskService()!.get(session.id, graph.nodes[2].attempts[0].taskId)
    expect(report.executions[0]?.result).toContain('Both dependency results were read')
    expect(JSON.stringify(getMessages(session.id))).not.toContain('alpha evidence')
  }, 20000)

  it('runs two independently owned children concurrently, joins results, and continues a retained child', async () => {
    let entered = 0, active = 0, peak = 0
    let releaseBarrier!: () => void
    const barrier = { promise: new Promise<void>(resolve => { releaseBarrier = resolve }), resolve: () => releaseBarrier() }
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: true },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        fixture.samples.push(request)
        const prompt = text(request)
        if (prompt.includes('CHILD_ALPHA') || prompt.includes('CHILD_BETA')) {
          const continued = prompt.startsWith('Continue the existing')
          if (!continued) {
            entered++; active++; peak = Math.max(peak, active)
            if (entered === 2) barrier.resolve()
            await barrier.promise
          }
          yield { type: 'reasoning_delta', delta: 'PRIVATE_CHILD_REASONING' }
          yield { type: 'text_delta', delta: continued ? 'Continued from retained work.' : prompt.includes('CHILD_ALPHA') ? 'Alpha result.' : 'Beta result.' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }
          yield { type: 'done', finishReason: 'stop' }
          if (!continued) active--
          return
        }
        const data = results(request)
        if (!data.length) {
          yield call(request, 'spawn-alpha', 'dispatch_agent_task', { title: 'Alpha', prompt: 'CHILD_ALPHA' })
          yield call(request, 'spawn-beta', 'dispatch_agent_task', { title: 'Beta', prompt: 'CHILD_BETA' })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        const started = data.filter(entry => entry.task && typeof entry.task === 'object') as Array<{ task: { id: string } }>
        if (!data.some(entry => typeof entry.timedOut === 'boolean')) {
          expect(started).toHaveLength(2)
          for (const [index, entry] of started.entries()) yield call(request, 'wait-' + index, 'inspect_agent_tasks', { task_id: entry.task.id, timeout_ms: 5000 })
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        expect(data.filter(entry => entry.timedOut === false)).toHaveLength(2)
        yield { type: 'text_delta', delta: 'Both subtasks returned.' }; yield { type: 'done', finishReason: 'stop' }
      },
    }
    const session = createMainOwnedSession({ title: 'Parent', provisional: false })
    const result = await send(session.id, 'MAIN_PARALLEL')
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
    expect(peak).toBe(2)
    const service = currentAgentTaskService()!
    const tasks = service.list(session.id)
    expect(tasks).toHaveLength(2)
    expect(new Set(tasks.map(task => task.childSessionId)).size).toBe(2)
    expect(tasks.every(task => task.executions[0]?.status === 'completed')).toBe(true)
    expect(JSON.stringify(getMessages(session.id))).not.toContain('PRIVATE_CHILD_REASONING')
    expect(readHbsHarnessCoreSessionHistory({ sessionId: tasks[0].childSessionId }).messages.length).toBeGreaterThan(0)
    const resumed = service.continue(session.id, tasks[0].id, 'user-resume-alpha')
    await vi.waitFor(() => expect(service.get(session.id, tasks[0].id).executions.at(-1)?.status).toBe('completed'), { timeout: 10000 })
    expect(service.get(session.id, tasks[0].id).childSessionId).toBe(resumed.childSessionId)
    expect(service.get(session.id, tasks[0].id).executions).toHaveLength(2)
    expect(service.get(session.id, tasks[0].id).executions[0]?.result).toBe('Alpha result.')
  }, 20000)

  it('persists child-session reasoningOutputTokens and cacheWriteInputTokens without storage rejection', async () => {
    const parentSession = createMainOwnedSession({ title: 'Reasoning usage parent', provisional: false })
    let childSamples = 0
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: true },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (text(request).includes('REASONING_USAGE_CHILD')) {
          childSamples++
          if (childSamples === 1) {
            yield { type: 'reasoning_delta', delta: 'Inspecting projection layers.' }
            yield {
              type: 'usage',
              usage: {
                inputTokens: 1200,
                outputTokens: 300,
                totalTokens: 1500,
                cachedInputTokens: 400,
                cacheWriteInputTokens: 250,
                reasoningOutputTokens: 180,
                inputTokensScope: 'request_input',
              },
            }
            yield call(request, 'child-noop-check', 'inspect_agent_tasks', { timeout_ms: 0 })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: 'Decoded text: FLAG_OK' }
          yield {
            type: 'usage',
            usage: {
              inputTokens: 1500,
              outputTokens: 90,
              totalTokens: 1590,
              cachedInputTokens: 1100,
              reasoningOutputTokens: 45,
              inputTokensScope: 'billing',
            },
          }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        const data = results(request)
        if (!data.length) {
          yield call(request, 'spawn-reasoning-child', 'dispatch_agent_task', {
            title: 'Reasoning child',
            prompt: 'REASONING_USAGE_CHILD',
          })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (data.length === 1) {
          const taskId = (data[0]!.task as { id: string }).id
          yield call(request, 'wait-reasoning-child', 'inspect_agent_tasks', { task_id: taskId, timeout_ms: 5000 })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        expect(data[1]).toMatchObject({
          timedOut: false,
          task: {
            executions: [{
              status: 'completed',
              result: 'Decoded text: FLAG_OK',
              usageIncomplete: false,
              usage: {
                inputTokens: 2700,
                outputTokens: 390,
                totalTokens: 3090,
                cachedInputTokens: 1500,
                cacheWriteInputTokens: 250,
                reasoningOutputTokens: 225,
              },
            }],
          },
        })
        yield { type: 'text_delta', delta: 'Parent received child reasoning usage intact.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const outcome = await send(parentSession.id, 'Run child with reasoning and cache write usage.')
    expect(outcome).toMatchObject({ ok: true, assistantResponseText: 'Parent received child reasoning usage intact.' })
    const persisted = currentAgentTaskService()!.list(parentSession.id)[0]!
    expect(persisted.executions[0]).toMatchObject({
      status: 'completed',
      result: 'Decoded text: FLAG_OK',
      usageIncomplete: false,
      usage: {
        inputTokens: 2700,
        outputTokens: 390,
        totalTokens: 3090,
        cachedInputTokens: 1500,
        cacheWriteInputTokens: 250,
        reasoningOutputTokens: 225,
      },
    })
  }, 20000)
})
