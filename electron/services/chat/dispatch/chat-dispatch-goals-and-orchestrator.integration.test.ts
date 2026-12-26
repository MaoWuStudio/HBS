// SPDX-License-Identifier: MPL-2.0
import {
  admittedUserTurn,
  catalogCall,
  createCoreProfileSession,
  harness,
  installChatDispatchHarnessLifecycle,
  registerCoreToolWorkspace,
  selectWorkspacePermissionProfile,
} from './test-support/chat-dispatch-harness'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter, once } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessModelEvent, HarnessModelRequest, JsonObject } from '@hongbaoshu/harness-core'
import { UPDATE_CHAT_GOAL_TOOL_NAME } from '@shared/chat/chatGoalTools'
import { currentChatTurnControlService } from '../../harness/sessions/chat-turn-control-service'
import { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { createSession, getDb, getMessages } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { readAgentUsageInDatabase } from '../../persistence/agent-usage-read-model'
import { projectRendererChatSendParams } from './chat-user-turn-admission'
import { dispatchChatToSession, handleChatStop, initializeChatRuntime } from './chat-runtime'

describe('chat dispatch Goals and two-model Orchestrator handoff', () => {
  installChatDispatchHarnessLifecycle('chat-dispatch-goals-')

  it.each(['empty', 'repeat', 'reasoning'])('bounds idle automatic Goal continuations (%s) and resumes without another user', async mode => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'goal-empty-continuations-' + mode
    createCoreProfileSession(sessionId, 'Empty Goal continuations')
    let samples = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      if (++samples > 8) throw new Error('empty continuation did not stop')
      if (mode === 'repeat') yield { type: 'text_delta', delta: 'The same result.' }
      if (mode === 'reasoning') yield { type: 'reasoning_delta', delta: 'Processing' }
      yield { type: 'usage', usage: { totalTokens: 1 } }; yield { type: 'done' }
    } }
    const goals = currentChatGoalController()!
    goals.create({ type: 'goal_create', sessionId, goalId: 'empty-goal', send: {
      sessionId, requestId: 'empty-goal-send-' + mode, content: 'Finish the requested checks.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'empty-goal-user-' + mode, displayContent: 'Finish the requested checks.' },
    } })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'waiting', waitReason: 'empty_response', workCount: 4, activeWorkCount: 0 }), { timeout: 5000 })
    expect(samples).toBe(4)
    goals.act({ type: 'goal_action', sessionId, goalId: 'empty-goal', action: 'resume' })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'waiting', waitReason: 'empty_response', workCount: 8, activeWorkCount: 0 }), { timeout: 5000 })
    expect(samples).toBe(8)
    expect(getMessages(sessionId).filter(message => message.role === 'user').map(message => message.id)).toEqual(['empty-goal-user-' + mode])
    expect(currentChatTurnControlService()!.read(sessionId).goalHistory).toEqual([])
  })

  it('retains a goal with its model tools disabled without scheduling unfinishable continuations', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { create_goal: false } }]
    const sessionId = 'goal-group-disabled'
    createCoreProfileSession(sessionId, 'Disabled goal tools')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length > 1) throw new Error('disabled_goal_repeated')
      yield { type: 'text_delta', delta: 'Ordinary reply.' }
      yield { type: 'done' }
    } }
    const goals = currentChatGoalController()!
    goals.create({ type: 'goal_create', sessionId, goalId: 'retained', send: {
      sessionId, requestId: 'disabled-goal', content: 'Continue verifying the objective.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'disabled-goal-user', displayContent: 'Continue verifying the objective.' },
    } })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ id: 'retained', status: 'waiting', workCount: 1, activeWorkCount: 0 }))
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0]!.tools)).not.toMatch(/(?:create|get|update)_goal/u)
  })

  it('advances a user-created goal through real Core turns and commits achievement with one user message', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'goal-real-core-progress'
    createCoreProfileSession(sessionId, 'Goal lifecycle')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      const index = requests.length
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } }
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } }
      if (index === 1 || index === 3) {
        const args = { status: index === 1 ? 'progress' : 'achieved', summary: index === 1 ? 'First step completed.' : 'All requested checks passed.' }
        yield catalogCall(`goal-update-${index}`, UPDATE_CHAT_GOAL_TOOL_NAME, args)
      } else yield { type: 'text_delta', delta: index === 2 ? 'First response finished; more work remains.' : 'Goal achieved.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const goals = currentChatGoalController()!
    goals.create({ type: 'goal_create', sessionId, goalId: 'goal-real', send: {
      sessionId, requestId: 'goal-initial-request', content: 'Complete both steps.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'goal-user', displayContent: 'Complete both steps.' },
    } })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'achieved', knownTokens: 80, workCount: 2 }), { timeout: 3000 })
    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.turns).toHaveLength(2)
    expect(snapshot.turns[1]?.continuationOf).toBe(snapshot.turns[0]?.id)
    expect(snapshot.messages.filter(message => message.role === 'user')).toHaveLength(1)
    expect(requests).toHaveLength(4)
    const receipts = requests.map(request => request.context.filter(item => item.metadata?.source === 'hbs-goal-continuation'))
    expect(receipts.map(items => items.length)).toEqual([0, 0, 1, 1])
    expect(receipts[2]).toEqual(receipts[3])
    for (const request of requests) {
      expect(request.context.find(item => item.id === 'goal-policy')?.metadata).toMatchObject({
        placement: 'model_step', sourceMessageCount: 1, projectedMessageIndex: 1,
      })
      expect(request.tools.map(tool => tool.name)).toEqual(requests[0]!.tools.map(tool => tool.name))
    }
    const policies = requests.map(request => request.context.find(item => item.id === 'goal-policy')?.content)
    expect(policies.every(policy => JSON.stringify(policy) === JSON.stringify(policies[0]))).toBe(true)
    const policy = policies[0]?.[0]
    if (policy?.type !== 'text') throw new Error('missing goal policy')
    expect(policy.text).toContain('Host commits achievement after this turn settles successfully')
    expect(policy.text).toContain('"name":"update_goal","arguments":')
    expect(policy.text).toContain('next tool call in the same response')
    expect(policy.text).not.toContain('First step completed.')
    expect(goals.readCurrent(sessionId)).toMatchObject({ result: 'All requested checks passed.', usageIncomplete: false })
  })

  it('keeps an ordinary xAI turn free of goal policy and duplicate availability projections', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'ordinary-xai-turn-without-goal'
    createCoreProfileSession(sessionId, 'Ordinary xAI conversation')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: 'An ordinary answer.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const admission = admittedUserTurn({ messageId: 'ordinary-xai-user', displayContent: 'Explain the internship rules.' })
    await expect(dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'xai', model: 'grok-4.6', thinkingTier: 'off', emitResponses: false,
    })).resolves.toMatchObject({ ok: true, assistantResponseText: 'An ordinary answer.' })
    expect(requests).toHaveLength(1)
    expect(requests[0].context.some(entry => entry.id === 'goal-policy')).toBe(false)
    expect(JSON.stringify(requests[0].messages)).not.toMatch(/compiledToolSurfaceScope=|capabilityDeltaScope=/)
    expect(requests[0].tools.map(tool => tool.name)).not.toContain('create_goal')
    expect(requests[0].tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain('create_goal (创建目标)')
    expect(currentChatTurnControlService()!.read(sessionId).goal).toBeNull()
  })

  it('creates and adopts a catalog Goal by default and keeps the tool prefix identical through achievement', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'goal-model-created-current-turn'
    createCoreProfileSession(sessionId, 'Model-created goal')
    const goals = currentChatGoalController()!
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      const sample = requests.length
      if (sample > 5) throw new Error('model_goal_did_not_settle')
      if (sample === 2) {
        expect(goals.readCurrent(sessionId)).toMatchObject({ text: 'Complete both phases and verify the result.', status: 'running', workCount: 1, activeWorkCount: 1 })
      }
      const operation: { name: string; id: string; args: JsonObject } | undefined = sample === 1
        ? { name: 'create_goal', id: 'create-during-human-turn', args: { objective: 'Complete both phases and verify the result.' } }
        : sample === 2 || sample === 4 ? { name: UPDATE_CHAT_GOAL_TOOL_NAME, id: `model-goal-${sample}`, args: {
          status: sample === 2 ? 'progress' : 'achieved', summary: sample === 2 ? 'First phase verified.' : 'Both phases verified.',
        } } : undefined
      if (operation) yield catalogCall(operation.id, operation.name, operation.args)
      else yield { type: 'text_delta', delta: sample === 3 ? 'First phase is complete; the second remains.' : 'Both phases are complete.' }
      yield { type: 'done', finishReason: operation ? 'tool_calls' : 'stop' }
    } }
    const admission = admittedUserTurn({ messageId: 'model-goal-source', displayContent: '请建立持续目标，完成两个阶段的工作，并验证结果。' })
    const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      requestId: 'model-goal-create-request', emitResponses: false })
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'achieved', workCount: 2, activeWorkCount: 0 }), { timeout: 3000 })
    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.turns).toHaveLength(2)
    expect(snapshot.turns[1]?.continuationOf).toBe(snapshot.turns[0]?.id)
    expect(new Set(requests.slice(0, 3).map(request => request.turnId)).size).toBe(1)
    expect(snapshot.messages.filter(message => message.role === 'user').map(message => message.id)).toEqual(['model-goal-source'])
    expect(currentChatTurnControlService()!.read(sessionId)).toMatchObject({ goal: null, goalHistory: [{ status: 'achieved', result: 'Both phases verified.' }] })
    expect(requests).toHaveLength(5)
    for (const request of requests) expect(request.tools).toEqual(requests[0]!.tools)
  })

  it('resumes a paused Goal from fresh human language in that same turn and retains its original objective', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'goal-natural-language-resume'
    createCoreProfileSession(sessionId, 'Natural goal resume')
    const goals = currentChatGoalController()!
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      const sample = requests.length
      if (sample > 4) throw new Error('resumed_goal_did_not_settle')
      if (sample === 1) {
        await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      } else if (sample === 2 || sample === 3) {
        const goal = goals.readCurrent(sessionId)!
        const args: JsonObject = sample === 2
          ? { status: 'resume', goalId: goal.id, intentRevision: goal.intentRevision }
          : { status: 'achieved', summary: 'Verified after the user requested continuation.' }
        yield catalogCall(`natural-resume-${sample}`, UPDATE_CHAT_GOAL_TOOL_NAME, args)
      } else yield { type: 'text_delta', delta: 'The original objective is complete.' }
      yield { type: 'done', finishReason: sample === 2 || sample === 3 ? 'tool_calls' : 'stop' }
    } }
    goals.create({ type: 'goal_create', sessionId, goalId: 'natural-goal', send: {
      sessionId, requestId: 'natural-goal-initial', content: 'Complete the original objective.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'natural-goal-source', displayContent: 'Complete the original objective.' },
    } })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    await goals.actAndInterrupt({ type: 'goal_action', sessionId, goalId: 'natural-goal', action: 'pause' })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'paused', activeWorkCount: 0 }))
    const admission = admittedUserTurn({ messageId: 'natural-goal-resume-user', displayContent: '请继续刚才的目标。' })
    await expect(dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      requestId: 'natural-goal-resume-request', emitResponses: false })).resolves.toMatchObject({ ok: true, completed: true })
    expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'achieved', text: 'Complete the original objective.', sourceMessageId: 'natural-goal-source', activeWorkCount: 0, workCount: 2 })
    expect(new Set(requests.slice(1).map(request => request.turnId)).size).toBe(1)
    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.turns.map(turn => turn.status)).toEqual(['cancelled', 'completed'])
    expect(snapshot.messages.filter(message => message.role === 'user').map(message => message.id)).toEqual(['natural-goal-source', 'natural-goal-resume-user'])
    expect(requests).toHaveLength(4)
  })

  it.each(['pause', 'end'] as const)('interrupts the current Goal on %s while preserving queued human work', async action => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = `goal-targeted-${action}`
    createCoreProfileSession(sessionId, 'Targeted goal control')
    const goals = currentChatGoalController()!, control = currentChatTurnControlService()!
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length > 2) throw new Error('stopped_goal_continued')
      if (requests.length === 1) await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      else yield { type: 'text_delta', delta: 'The queued human request was handled.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const send = (id: string, text: string) => ({ sessionId, requestId: `${id}-request`, content: text, backendType: 'native_agent' as const,
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off' as const,
      userTurn: { version: 1 as const, messageId: id, displayContent: text } })
    goals.create({ type: 'goal_create', sessionId, goalId: 'targeted-goal', send: send(`${action}-source`, 'Keep working toward this objective.') })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    control.enqueue({ type: 'enqueue', sessionId, mode: 'queue', send: send(`${action}-queued`, 'Please handle this urgent input.') })
    await goals.actAndInterrupt({ type: 'goal_action', sessionId, goalId: 'targeted-goal', action })
    await vi.waitFor(() => {
      expect(goals.readCurrent(sessionId)).toMatchObject({ status: action === 'pause' ? 'paused' : 'ended', activeWorkCount: 0 })
      expect(getMessages(sessionId).filter(message => message.role === 'user').map(message => message.id)).toEqual([`${action}-source`, `${action}-queued`])
      expect(control.read(sessionId)).toMatchObject({ active: false, queue: [], pausedReason: null })
    }, { timeout: 3000 })
    expect(requests[0]!.signal.aborted).toBe(true)
    expect(requests).toHaveLength(2)
    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.turns.map(turn => turn.status)).toEqual(['cancelled', 'completed'])
    if (action === 'end') expect(control.read(sessionId)).toMatchObject({ goal: null, goalHistory: [{ status: 'ended' }] })
  })

  it('retains full session stop authority when a general stop races a targeted Goal pause', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'goal-pause-then-session-stop'
    createCoreProfileSession(sessionId, 'General stop after goal pause')
    const goals = currentChatGoalController()!, control = currentChatTurnControlService()!
    let entered = false
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      entered = true
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      yield { type: 'done', finishReason: 'stop' }
    } }
    goals.create({ type: 'goal_create', sessionId, goalId: 'racing-stop-goal', send: {
      sessionId, requestId: 'racing-stop-source-request', content: 'Complete the original work.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'racing-stop-source', displayContent: 'Complete the original work.' },
    } })
    await vi.waitFor(() => expect(entered).toBe(true))
    control.enqueue({ type: 'enqueue', sessionId, mode: 'queue', send: {
      sessionId, requestId: 'racing-stop-queued-request', content: 'Keep this queued input.', backendType: 'native_agent',
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'racing-stop-queued', displayContent: 'Keep this queued input.' },
    } })
    const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
    const pause = goals.actAndInterrupt({ type: 'goal_action', sessionId, goalId: 'racing-stop-goal', action: 'pause' })
    await handleChatStop(sessionId)
    await pause
    expect(getMainSessionRuntimeAuthorityGeneration(sessionId)).toBeGreaterThan(generation)
    expect(control.read(sessionId)).toMatchObject({ active: false, pausedReason: 'user_stopped',
      queue: [{ send: { userTurn: { messageId: 'racing-stop-queued' } } }] })
  })

  it.each(['pause', 'end'] as const)('acknowledges a fresh human Goal %s without waiting on its own model turn', async status => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { create_goal: true } }]
    const sessionId = `goal-model-control-${status}`
    createCoreProfileSession(sessionId, 'Model goal control')
    const goals = currentChatGoalController()!
    let samples = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      samples += 1
      if (samples > 3) throw new Error('goal_control_continued_after_acknowledgment')
      if (samples === 1 || samples === 2) {
        const goal = goals.readCurrent(sessionId)
        const args: JsonObject = samples === 1
          ? { objective: 'Complete both phases after the user resumes.' }
          : { status, goalId: goal!.id, intentRevision: goal!.intentRevision }
        yield catalogCall(`fresh-control-${samples}`, samples === 1 ? 'create_goal' : UPDATE_CHAT_GOAL_TOOL_NAME, args)
      } else yield { type: 'text_delta', delta: status === 'pause' ? '目标已暂停。' : '目标已取消。' }
      yield { type: 'done', finishReason: samples <= 2 ? 'tool_calls' : 'stop' }
    } }
    const admission = admittedUserTurn({ messageId: `${status}-control-source`, displayContent: `设置这个长期任务，然后先${status === 'pause' ? '暂停' : '取消'}，等待我下一步安排。` })
    const outcome = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      requestId: `${status}-control-request`, emitResponses: false })
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true })
    expect(goals.readCurrent(sessionId)).toMatchObject({ status: status === 'pause' ? 'paused' : 'ended', activeWorkCount: 0 })
    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.turns.map(turn => turn.status)).toEqual(['completed'])
    expect(snapshot.messages.filter(message => message.role === 'user').map(message => message.id)).toEqual([`${status}-control-source`])
    expect(samples).toBe(3)
  })

  it('continues a Goal through its reported usage until achieved despite retired budget metadata', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'goal-real-budget'
    createCoreProfileSession(sessionId, 'Goal budget')
    let requests = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      requests += 1
      yield { type: 'usage', usage: { totalTokens: 10 } }
      if (requests <= 2) {
        const args = { status: requests === 1 ? 'progress' : 'achieved', summary: requests === 1 ? 'More work remains.' : 'Result verified.' }
        yield catalogCall(`budget-update-${requests}`, UPDATE_CHAT_GOAL_TOOL_NAME, args)
      } else yield { type: 'text_delta', delta: 'Verified result.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const goals = currentChatGoalController()!
    goals.create({ type: 'goal_create', sessionId, goalId: 'budget-goal', send: {
      sessionId, requestId: 'budget-send', content: 'Complete the work.', backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'budget-user', displayContent: 'Complete the work.' },
    } })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'achieved', activeWorkCount: 0, knownTokens: 30 }))
    expect(requests).toBe(3)
    expect(getMessages(sessionId).filter(message => message.role === 'user')).toHaveLength(1)
  })

  it('runs pending user messages before a new Goal while preserving the Goal initial input and attachment', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'goal-real-user-priority'
    createCoreProfileSession(sessionId, 'Queue before goal')
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1) await held
      if (requests.length === 3) {
        const args = { status: 'achieved', summary: 'Goal source and file are retained.' }
        yield catalogCall('priority-goal-update', UPDATE_CHAT_GOAL_TOOL_NAME, args)
      } else yield { type: 'text_delta', delta: 'Done.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const control = currentChatTurnControlService()!, goals = currentChatGoalController()!
    const send = (id: string, text: string) => ({ sessionId, requestId: `${id}-request`, content: text, backendType: 'native_agent' as const,
      apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off' as const, userTurn: { version: 1 as const, messageId: id, displayContent: text } })
    control.enqueue({ type: 'enqueue', sessionId, mode: 'queue', send: send('priority-first', 'First request') })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    const initial = send('priority-goal-user', 'Goal request')
    goals.create({ type: 'goal_create', sessionId, goalId: 'priority-goal', send: { ...initial,
      userTurn: { ...initial.userTurn, attachments: [{ type: 'file', name: 'goal.txt', content: 'YWJj' }] } } })
    control.enqueue({ type: 'enqueue', sessionId, mode: 'queue', send: send('priority-next', 'Urgent user request') })
    release()
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'achieved', activeWorkCount: 0, workCount: 1 }), { timeout: 3000 })
    expect(getMessages(sessionId).filter(message => message.role === 'user').map(message => message.id)).toEqual(['priority-first', 'priority-next', 'priority-goal-user'])
    expect(JSON.stringify(requests[1]?.tools)).toContain(UPDATE_CHAT_GOAL_TOOL_NAME)
    expect(JSON.stringify(requests[2]?.messages)).toContain('goal.txt')
    expect(requests).toHaveLength(4)
  })

  it('compacts the complete continued Goal history and counts summary usage without inventing missing answer usage', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.contextWindowTokens = 64_000
    harness.autoCompactTriggerTokens = 10_000
    const sessionId = 'goal-real-long-context'
    createCoreProfileSession(sessionId, 'Long Goal')
    let goalPhase = false, goalAnswers = 0, summaries = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      if (request.turnId.startsWith('compaction:')) {
        summaries += 1
        yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 10, totalTokens: 510 } }
        yield { type: 'text_delta', delta: 'Earlier steps are complete. Continue the remaining checks.' }
      } else if (!goalPhase) {
        yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 10, totalTokens: 1010 } }
        yield { type: 'text_delta', delta: 'Ready.' }
      } else {
        goalAnswers += 1
        if (goalAnswers <= 8) yield { type: 'text_delta', delta: `Goal step ${goalAnswers}. ${'context '.repeat(1500)}` }
        else if (goalAnswers === 9) {
          const args = { status: 'achieved', summary: 'All steps checked across compacted history.' }
          yield catalogCall('long-goal-complete', UPDATE_CHAT_GOAL_TOOL_NAME, args)
        } else yield { type: 'text_delta', delta: 'Completed.' }
      }
      yield { type: 'done', finishReason: 'stop' }
    } }
    for (const id of ['calibration-user', 'long-goal-source']) {
      const content = id === 'long-goal-source' ? 'Complete all eight checks.' : 'Prepare the context.'
      expect(await dispatchChatToSession({ sessionId, content, rawUserContent: content, userMessageId: id, rendererUserTurnClaim: 'new',
        userTurnAdmission: admittedUserTurn({ messageId: id, displayContent: content }), backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash',
        allowedTools: [], requestId: `${id}-request`, emitResponses: false })).toMatchObject({ ok: true })
    }
    goalPhase = true
    const goals = currentChatGoalController()!
    goals.create({ type: 'goal_create', sessionId, goalId: 'long-goal', sourceMessageId: 'long-goal-source' })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'achieved', activeWorkCount: 0 }), { timeout: 5000 })
    expect(summaries).toBeGreaterThan(0)
    expect(goals.readCurrent(sessionId)).toMatchObject({ knownTokens: summaries * 510, usageIncomplete: true })
    expect(readAgentUsageInDatabase(getDb(), { kind: 'summary' })).toMatchObject({
      inputTokens: summaries * 500, unmeasuredRequests: summaries, totalTokens: null,
    })
    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.messages.filter(message => message.role === 'user')).toHaveLength(2)
    expect(snapshot.contextCheckpoints.length).toBeGreaterThan(0)
  })

  it('keeps a stopped Goal waiting and resumes its cancelled Core input without resuming a paused queue', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'goal-real-stop'
    createCoreProfileSession(sessionId, 'Goal stop')
    let requests = 0
    let stopReason: unknown
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests += 1
      if (requests === 1) {
        await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
        stopReason = request.signal.reason
        yield { type: 'text_delta', delta: 'interrupted' }
      } else if (requests === 2) {
        const args = { status: 'achieved', summary: 'Completed after explicit resume.' }
        yield catalogCall('resumed-goal-update', UPDATE_CHAT_GOAL_TOOL_NAME, args)
      } else yield { type: 'text_delta', delta: 'Done.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const goals = currentChatGoalController()!
    goals.create({ type: 'goal_create', sessionId, goalId: 'stopped-goal', send: {
      sessionId, requestId: 'stop-send', content: 'Finish this.', backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'stop-user', displayContent: 'Finish this.' },
    } })
    await vi.waitFor(() => expect(requests).toBe(1))
    await handleChatStop(sessionId)
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'waiting', waitReason: 'user_stopped', activeWorkCount: 0 }))
    expect(stopReason).toMatchObject({ message: 'Chat generation was stopped by the user.' })
    const control = currentChatTurnControlService()!
    const before = control.read(sessionId)
    control.act({ type: 'pause', sessionId, expectedRevision: before.revision })
    goals.act({ type: 'goal_action', sessionId, goalId: 'stopped-goal', action: 'resume' })
    await vi.waitFor(() => expect(goals.readCurrent(sessionId)).toMatchObject({ status: 'achieved', activeWorkCount: 0 }))
    expect(control.read(sessionId).pausedReason).toBe('user_paused')
    expect(requests).toBe(3)
    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.turns.map(turn => turn.status)).toEqual(['cancelled', 'completed'])
    expect(snapshot.messages.filter(message => message.role === 'user')).toHaveLength(1)
  })

  it.each([
    { emitResponses: false, sameModel: false }, { emitResponses: true, sameModel: false }, { emitResponses: false, sameModel: true },
  ])('hands off orchestrator planning -> executing -> review -> executing (sameModel=$sameModel, emitResponses=$emitResponses)', async ({ emitResponses, sameModel }) => {
    const executorModel = sameModel ? 'gpt-6.2-sol' : 'gpt-6-luna'
    const { SESSION_ORCHESTRATOR_METADATA_KEY } = await import('@shared/agents/orchestratorSettings')
    const { EXIT_PLAN_MODE_TOOL_NAME, REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME } = await import('@shared/chat/chatOrchestratorTools')
    const { readTurnOrchestratorPhaseFromDatabase } = await import('../../harness/tool-bindings/orchestrator-tools')
    const { createResponsesHarnessModelRequest } = await import('../../providers/openai-responses/harness-model')
    const sessionId = `orchestrator-handoff-${sameModel}-${emitResponses}`
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'orchestrator-handoff')
    harness.providerName = 'openai-codex-oauth'
    harness.orchestratorSettings = {
      version: 1,
      orchestratorModel: { provider: 'openai-codex', model: 'gpt-6.2-sol', thinkingTier: 'high' },
      executorModel: { provider: 'openai-codex', model: executorModel, thinkingTier: 'mid' },
    }
    createSession({
      id: sessionId,
      title: 'Two-model orchestrator handoff',
      createdAt: 1,
      updatedAt: 1,
      metadata: {
        preferredWorkspaceId: `workspace-${sessionId}`,
        preferredWorkspacePath: workspaceRoot,
        preferredProjectPath: workspaceRoot,
        preferredBackendType: 'native_agent',
        preferredApiProvider: 'openai-codex',
        preferredModel: executorModel,
        [SESSION_ORCHESTRATOR_METADATA_KEY]: {
          version: 1,
          enabled: true,
          orchestratorModel: { provider: 'openai-codex', model: 'gpt-6.2-sol', thinkingTier: 'high' },
        },
      },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    selectWorkspacePermissionProfile(sessionId, 'user', ':danger-full-access')
    const sentEvents: unknown[] = []
    const origin = 'http://127.0.0.1:5173'
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: `${origin}/#/chat` },
      getURL: () => `${origin}/#/chat`,
      isDestroyed: () => false,
      send: (...args: unknown[]) => { sentEvents.push(args) },
    })
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    if (emitResponses) initializeChatRuntime(() => win, { kind: 'development-origin', origin })

    const observed: Array<{
      turnId: string
      modelId?: string
      wireModel: string
      wireInput: readonly unknown[]
      toolNames: string[]
      contextIds: string[]
      contextText: string
    }> = []
    let step = 0
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: true },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        step += 1
        const wireRequest = createResponsesHarnessModelRequest({
          provider: 'openai-codex',
          baseUrl: 'https://chatgpt.com/backend-api/codex',
          model: request.modelId ?? executorModel,
        }, request)
        observed.push({
          turnId: request.turnId,
          modelId: request.modelId,
          wireModel: wireRequest.model,
          wireInput: wireRequest.input,
          toolNames: request.tools.map(tool => tool.name),
          contextIds: request.context.map(entry => entry.id ?? ''),
          contextText: request.context.flatMap(entry => entry.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n'),
        })
        if (step === 1) {
          // Sol planning step 1: submit initial plan via exit_plan_mode.
          yield {
            type: 'tool_call',
            call: {
              id: 'call-exit-plan-1',
              name: EXIT_PLAN_MODE_TOOL_NAME,
              arguments: { plan: 'Step 1: Create orchestrator-smoke.txt with initial marker.' },
              argumentsJson: JSON.stringify({ plan: 'Step 1: Create orchestrator-smoke.txt with initial marker.' }),
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 2) {
          yield { type: 'text_delta', delta: 'Plan submitted to executor.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        if (step === 3) {
          // Luna executing turn 1: request orchestrator review before writing.
          yield {
            type: 'tool_call',
            call: {
              id: 'call-review-1',
              name: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
              arguments: { report: 'Confirm marker text before writing orchestrator-smoke.txt.' },
              argumentsJson: JSON.stringify({ report: 'Confirm marker text before writing orchestrator-smoke.txt.' }),
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 4) {
          yield { type: 'text_delta', delta: 'Handing back for orchestrator review.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        if (step === 5) {
          // Sol review turn: submit revised plan via exit_plan_mode.
          yield {
            type: 'tool_call',
            call: {
              id: 'call-exit-plan-2',
              name: EXIT_PLAN_MODE_TOOL_NAME,
              arguments: { plan: 'Step 1: Write marker ORCHESTRATOR_OK to orchestrator-smoke.txt.' },
              argumentsJson: JSON.stringify({ plan: 'Step 1: Write marker ORCHESTRATOR_OK to orchestrator-smoke.txt.' }),
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 6) {
          yield { type: 'text_delta', delta: 'Revised plan sent to executor.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        if (step === 7) {
          // Luna executing turn 2: write the target file in the workspace.
          const args = { path: 'orchestrator-smoke.txt', content: 'ORCHESTRATOR_OK\n' }
          yield {
            type: 'tool_call',
            call: {
              id: 'call-write-1',
              name: 'write',
              arguments: args,
              argumentsJson: JSON.stringify(args),
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'Created orchestrator-smoke.txt successfully.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const projected = projectRendererChatSendParams({
      sessionId,
      requestId: `request-${sessionId}`,
      content: 'Create orchestrator-smoke.txt with marker ORCHESTRATOR_OK.',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: executorModel,
      thinkingTier: 'mid',
      emitResponses,
      userTurn: {
        version: 1,
        messageId: `user-${sessionId}`,
        displayContent: 'Create orchestrator-smoke.txt with marker ORCHESTRATOR_OK.',
        attachments: [],
        quotes: [],
      },
    })
    if (!projected.ok) throw new Error(projected.reasonCode ?? 'projection_failed')

    const result = await dispatchChatToSession(projected.params)
    expect(result).toMatchObject({ ok: true, completed: true })
    expect(fs.readFileSync(path.join(workspaceRoot, 'orchestrator-smoke.txt'), 'utf8')).toBe('ORCHESTRATOR_OK\n')

    expect(observed).toHaveLength(8)
    // Switching back to a role must keep the exact wire history it previously sampled.
    for (const [previous, next] of [[1, 4], [3, 6]] as const) {
      const prefix = observed[previous]!.wireInput
      expect(observed[next]!.wireInput.slice(0, prefix.length)).toEqual(prefix)
    }
    if (sameModel) {
      // The stable developer block and all past conversation items survive every handoff.
      // The second developer item describes the current Host authority and direct tool surface.
      for (let i = 1; i < observed.length; i++) {
        const previous = observed[i - 1]!.wireInput
        const next = observed[i]!.wireInput
        expect(next[0]).toEqual(previous[0])
        expect(next[0]).toMatchObject({ role: 'developer' })
        expect(next[1]).toMatchObject({ role: 'developer' })
        expect(JSON.stringify(next[1])).toContain(i === 2 || i === 3 || i >= 6 ? 'Sandbox mode: danger-full-access' : 'Sandbox mode: read-only')
        expect(next.slice(2, previous.length)).toEqual(previous.slice(2))
      }
    }
    // Turn 1: Sol planning (read-only: write blocked, exit_plan_mode exposed).
    expect(observed[0]!.modelId).toBe('gpt-6.2-sol')
    expect(observed[0]!.wireModel).toBe('gpt-6.2-sol')
    expect(observed[0]!.toolNames).toContain(EXIT_PLAN_MODE_TOOL_NAME)
    expect(observed[0]!.toolNames).not.toContain('write')
    expect(observed[0]!.contextIds).toContain('orchestrator-stage')
    // Turn 2: Luna executing (write enabled, request_orchestrator_review exposed, plan injected).
    expect(observed[2]!.modelId).toBe(executorModel)
    expect(observed[2]!.wireModel).toBe(executorModel)
    expect(observed[2]!.toolNames).toContain('write')
    expect(observed[2]!.toolNames).toContain(REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME)
    expect(observed[2]!.contextIds).toContain('orchestrator-stage')
    expect(observed[2]!.contextText).toContain('call-exit-plan-1')
    expect(observed[2]!.contextText).not.toContain('Step 1: Create orchestrator-smoke.txt with initial marker.')
    expect(JSON.stringify(observed[2]!.wireInput)).toContain('Step 1: Create orchestrator-smoke.txt with initial marker.')
    // Turn 3: Sol review (read-only restored, exit_plan_mode exposed, review report injected).
    expect(observed[4]!.modelId).toBe('gpt-6.2-sol')
    expect(observed[4]!.wireModel).toBe('gpt-6.2-sol')
    expect(observed[4]!.toolNames).toContain(EXIT_PLAN_MODE_TOOL_NAME)
    expect(observed[4]!.toolNames).not.toContain('write')
    expect(observed[4]!.contextIds).toContain('orchestrator-stage')
    expect(observed[4]!.contextText).toContain('call-review-1')
    expect(observed[4]!.contextText).not.toContain('Confirm marker text before writing orchestrator-smoke.txt.')
    expect(JSON.stringify(observed[4]!.wireInput)).toContain('Confirm marker text before writing orchestrator-smoke.txt.')
    // Turn 4: Luna executing revised plan.
    expect(observed[6]!.modelId).toBe(executorModel)
    expect(observed[6]!.wireModel).toBe(executorModel)
    expect(observed[6]!.toolNames).toContain('write')
    expect(observed[6]!.contextText).toContain('call-exit-plan-2')
    expect(observed[6]!.contextText).not.toContain('Step 1: Write marker ORCHESTRATOR_OK to orchestrator-smoke.txt.')
    expect(JSON.stringify(observed[6]!.wireInput)).toContain('Step 1: Write marker ORCHESTRATOR_OK to orchestrator-smoke.txt.')

    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.messages.filter(message => message.role === 'user')).toHaveLength(1)
    expect(snapshot.turns).toHaveLength(4)
    expect(snapshot.turns.map(turn => turn.status)).toEqual(['completed', 'completed', 'completed', 'completed'])
    expect(snapshot.turns.map(turn => turn.modelId)).toEqual(['gpt-6.2-sol', executorModel, 'gpt-6.2-sol', executorModel])
    expect(snapshot.turns.map(turn => turn.continuationOf)).toEqual([
      undefined,
      snapshot.turns[0]!.id,
      snapshot.turns[1]!.id,
      snapshot.turns[2]!.id,
    ])
    expect(snapshot.turns.map(turn => readTurnOrchestratorPhaseFromDatabase(getDb(), sessionId, turn.id))).toEqual([
      'planning',
      'executing',
      'review',
      'executing',
    ])
    // A new user request starts in planning, even if this model last sampled a review.
    const followup = projectRendererChatSendParams({
      sessionId, requestId: `followup-${sessionId}`, content: 'Summarize the completed change.',
      backendType: 'native_agent', apiProvider: 'openai-codex', model: executorModel, thinkingTier: 'mid', emitResponses,
      userTurn: { version: 1, messageId: `followup-user-${sessionId}`, displayContent: 'Summarize the completed change.', attachments: [], quotes: [] },
    })
    if (!followup.ok) throw new Error(followup.reasonCode)
    expect(await dispatchChatToSession(followup.params)).toMatchObject({ ok: true, completed: true })
    expect(observed[8]?.wireModel).toBe('gpt-6.2-sol')
    expect(observed[8]!.wireInput.slice(0, observed[5]!.wireInput.length)).toEqual(observed[5]!.wireInput)
    expect(observed[8]!.contextText).toMatch(/本轮开始规划用户任务。$/u)
  })

  it('handles orchestrator mid-execution user steering, post-handoff tool guard, and long-task progress/completion review across two models', async () => {
    const { SESSION_ORCHESTRATOR_METADATA_KEY } = await import('@shared/agents/orchestratorSettings')
    const { EXIT_PLAN_MODE_TOOL_NAME, REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME } = await import('@shared/chat/chatOrchestratorTools')
    const { readTurnOrchestratorPhaseFromDatabase } = await import('../../harness/tool-bindings/orchestrator-tools')
    const sessionId = 'orchestrator-steering-and-periodic-review'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'orchestrator-steering-review')
    fs.writeFileSync(path.join(workspaceRoot, 'notes.txt'), 'seed-note\n', 'utf8')
    harness.providerName = 'openai-codex-oauth'
    harness.orchestratorSettings = {
      version: 1,
      orchestratorModel: { provider: 'openai-codex', model: 'gpt-6.2-sol', thinkingTier: 'high' },
      executorModel: { provider: 'openai-codex', model: 'gpt-6-luna', thinkingTier: 'mid' },
    }
    createSession({
      id: sessionId,
      title: 'Orchestrator steering and long-task review',
      createdAt: 1,
      updatedAt: 1,
      metadata: {
        preferredWorkspaceId: `workspace-${sessionId}`,
        preferredWorkspacePath: workspaceRoot,
        preferredProjectPath: workspaceRoot,
        preferredBackendType: 'native_agent',
        preferredApiProvider: 'openai-codex',
        preferredModel: 'gpt-6-luna',
        [SESSION_ORCHESTRATOR_METADATA_KEY]: {
          version: 1,
          enabled: true,
          orchestratorModel: { provider: 'openai-codex', model: 'gpt-6.2-sol', thinkingTier: 'high' },
        },
      },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    selectWorkspacePermissionProfile(sessionId, 'user', ':danger-full-access')
    const origin = 'http://127.0.0.1:5173'
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: `${origin}/#/chat` },
      getURL: () => `${origin}/#/chat`,
      isDestroyed: () => false,
      send: () => undefined,
    })
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    initializeChatRuntime(() => win, { kind: 'development-origin', origin })

    const observed: Array<{
      step: number
      turnId: string
      modelId?: string
      toolNames: string[]
      contextIds: string[]
      contextText: string
      userTexts: string[]
      toolResultTexts: string[]
    }> = []
    let step = 0
    let steeringEnqueued = false
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: true },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        step += 1
        observed.push({
          step,
          turnId: request.turnId,
          modelId: request.modelId,
          toolNames: request.tools.map(tool => tool.name),
          contextIds: request.context.map(entry => entry.id ?? ''),
          contextText: request.context.flatMap(entry => entry.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n'),
          userTexts: request.messages
            .filter(message => message.role === 'user')
            .flatMap(message => message.content.flatMap(part => part.type === 'text' ? [part.text] : [])),
          toolResultTexts: request.messages
            .filter(message => message.role === 'tool')
            .flatMap(message => message.content.flatMap(part => part.type === 'text' ? [part.text] : [])),
        })

        // Turn 1 (Sol planning): submit initial plan via exit_plan_mode, then attempt a rogue post-handoff read.
        if (step === 1) {
          const args = { plan: 'Step 1: Read notes.txt and write steered-output.txt.' }
          yield { type: 'tool_call', call: { id: 'call-plan-1', name: EXIT_PLAN_MODE_TOOL_NAME, arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 2) {
          const args = { path: 'notes.txt' }
          yield { type: 'tool_call', call: { id: 'call-rogue-read', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 3) {
          yield { type: 'text_delta', delta: 'Plan handed off.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }

        // Turn 2 (Luna executing): read notes.txt while user sends a mid-turn steering message.
        if (step === 4) {
          if (!steeringEnqueued) {
            steeringEnqueued = true
            currentChatTurnControlService()!.enqueue({
              type: 'enqueue',
              sessionId,
              mode: 'steer',
              send: {
                sessionId,
                requestId: `steer-req-${sessionId}`,
                content: 'Also include STEERED_OK in steered-output.txt.',
                backendType: 'native_agent',
                apiProvider: 'openai-codex',
                model: 'gpt-6-luna',
                thinkingTier: 'mid',
                userTurn: {
                  version: 1,
                  messageId: `steer-user-${sessionId}`,
                  displayContent: 'Also include STEERED_OK in steered-output.txt.',
                  attachments: [],
                  quotes: [],
                },
              },
            })
          }
          const args = { path: 'notes.txt' }
          yield { type: 'tool_call', call: { id: 'call-exec1-read', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 5) {
          const args = { report: 'Read notes.txt; pausing for user steering review.', reason: 'user_steering' }
          yield { type: 'tool_call', call: { id: 'call-exec1-review', name: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME, arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 6) {
          yield { type: 'text_delta', delta: 'Handing back after user steering.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }

        // Turn 3 (Sol review): incorporate steered requirement and hand updated plan back to Luna.
        if (step === 7) {
          const args = { plan: 'Step 1: Verify notes.txt and write BASE_OK and STEERED_OK to steered-output.txt.' }
          yield { type: 'tool_call', call: { id: 'call-plan-2', name: EXIT_PLAN_MODE_TOOL_NAME, arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 8) {
          yield { type: 'text_delta', delta: 'Updated plan sent.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }

        // Turn 4 (Luna executing): 6 non-orchestrator tool rounds to trigger periodic/completion review checkpoint.
        if (step >= 9 && step <= 13) {
          const args = { path: 'notes.txt' }
          yield { type: 'tool_call', call: { id: `call-exec2-read-${step}`, name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 14) {
          const args = { path: 'steered-output.txt', content: 'BASE_OK\nSTEERED_OK\n' }
          yield { type: 'tool_call', call: { id: 'call-exec2-write', name: 'write', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 15) {
          const args = { report: 'Completed 6 rounds and wrote steered-output.txt with BASE_OK and STEERED_OK.', reason: 'completion_review' }
          yield { type: 'tool_call', call: { id: 'call-exec2-review', name: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME, arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 16) {
          yield { type: 'text_delta', delta: 'Submitted completion review.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }

        // Turn 5 (Sol final review): verify and conclude without calling exit_plan_mode.
        yield { type: 'text_delta', delta: 'Verified steered-output.txt contains BASE_OK and STEERED_OK. Task complete.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const projected = projectRendererChatSendParams({
      sessionId,
      requestId: `request-${sessionId}`,
      content: 'Write BASE_OK to steered-output.txt.',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-6-luna',
      thinkingTier: 'mid',
      emitResponses: false,
      userTurn: {
        version: 1,
        messageId: `user-${sessionId}`,
        displayContent: 'Write BASE_OK to steered-output.txt.',
        attachments: [],
        quotes: [],
      },
    })
    if (!projected.ok) throw new Error(projected.reasonCode ?? 'projection_failed')

    const result = await dispatchChatToSession(projected.params)
    expect(result).toMatchObject({ ok: true, completed: true })
    expect(fs.readFileSync(path.join(workspaceRoot, 'steered-output.txt'), 'utf8')).toBe('BASE_OK\nSTEERED_OK\n')

    expect(observed).toHaveLength(17)
    // Turn 1 planning blocks mutating tools including write/generate_image/schedule and blocks post-handoff tool execution without changing wire tools.
    expect(observed[0]!.toolNames).not.toContain('write')
    expect(observed[0]!.toolNames).not.toContain('generate_image')
    expect(observed[0]!.toolNames).not.toContain('schedule')
    expect(observed[1]!.toolNames).toEqual(observed[0]!.toolNames)
    expect(observed[2]!.toolResultTexts.some(text => text.includes('当前回合已完成编排阶段交接'))).toBe(true)

    // Turn 2 executing received steering and injected orchestrator-steering-handback on step 5.
    expect(observed[4]!.modelId).toBe('gpt-6-luna')
    expect(observed[4]!.contextIds).toContain('orchestrator-steering-handback')
    expect(observed[4]!.userTexts.some(text => text.includes('Also include STEERED_OK'))).toBe(true)

    // Turn 3 review ran on Sol with user_steering review context and steered user message visible.
    expect(observed[6]!.modelId).toBe('gpt-6.2-sol')
    expect(observed[6]!.contextIds).toContain('orchestrator-stage')
    expect(observed[6]!.contextText).toContain('执行期间收到用户补充消息')
    expect(observed[6]!.userTexts.some(text => text.includes('Also include STEERED_OK'))).toBe(true)

    // Turn 4 executing reached 6 tool rounds and injected orchestrator-periodic-review on step 15.
    expect(observed[14]!.modelId).toBe('gpt-6-luna')
    expect(observed[14]!.contextIds).toContain('orchestrator-periodic-review')

    // Turn 5 final review ran on Sol with completion_review context and finished directly.
    expect(observed[16]!.modelId).toBe('gpt-6.2-sol')
    expect(observed[16]!.contextIds).toContain('orchestrator-stage')
    expect(observed[16]!.contextText).toContain('多步/复杂任务收尾核验')

    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.turns).toHaveLength(5)
    expect(snapshot.turns.map(turn => turn.status)).toEqual(['completed', 'completed', 'completed', 'completed', 'completed'])
    expect(snapshot.turns.map(turn => turn.modelId)).toEqual(['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.2-sol'])
    expect(snapshot.turns.map(turn => turn.continuationOf)).toEqual([
      undefined,
      snapshot.turns[0]!.id,
      snapshot.turns[1]!.id,
      snapshot.turns[2]!.id,
      snapshot.turns[3]!.id,
    ])
    expect(snapshot.turns.map(turn => readTurnOrchestratorPhaseFromDatabase(getDb(), sessionId, turn.id))).toEqual([
      'planning',
      'executing',
      'review',
      'executing',
      'review',
    ])
  })
})
