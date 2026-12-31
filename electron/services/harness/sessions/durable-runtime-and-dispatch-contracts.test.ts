// SPDX-License-Identifier: MPL-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
  resolveHarnessConfig,
  UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
  type HarnessCompactor,
  type HarnessContextCheckpoint,
  type HarnessCoreConfigOverrides,
  type HarnessExternalContext,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'
import { resolveProviderHostedToolCandidate } from '@shared/providers/providerHostedTools'
import type { ProviderTurnSettlementProjection } from '@shared/providers/providerTurnSettlementContract'
import { readRegexRulesSettings } from '@shared/regex'
import { RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE } from '@shared/runtime/context/runtimePromptImage'
import { createReasoningRuntimeConfig } from '@shared/runtime/reasoningRuntime'
import { SESSION_EXECUTION_ROUTE_METADATA_KEY } from '@shared/runtime/sessionExecutionRoute'
import { buildClarificationRequestFromToolArgs, buildClarificationResult } from '@shared/tools/clarification'
import { compileToolExecutionPlan, type ToolExecutionPlanInput } from '@shared/tools/toolExecutionPlan'

const runtimeDependencies = vi.hoisted(() => ({
  createHarnessCore: vi.fn(),
  createHbsHarnessStorage: vi.fn(() => Object.freeze({})),
}))

vi.mock('@hongbaoshu/harness-core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@hongbaoshu/harness-core')>(),
  createHarnessCore: runtimeDependencies.createHarnessCore,
}))

vi.mock('../../persistence/database/app-database', () => ({ getDb: vi.fn() }))
vi.mock('../../persistence/database/hbs-harness-storage', () => ({
  createHbsHarnessStorage: runtimeDependencies.createHbsHarnessStorage,
}))

import type { ChatChunk } from '../../ai/types'
import { paddedPng } from '../../providers/assets/test-support/padded-png'
import { voiceExecutionRule, voiceProgressRule } from '../../voice/voice-delegation-rules'
import { bindAnswerProjection, projectRepeatedContext } from './repeated-context'
import { SessionRegexRuntime } from '../regex/session-regex-runtime'
import { fingerprintChatDispatchAdmission } from '../../chat/dispatch/chat-dispatch-admission-fingerprint'
import {
  buildProviderSessionStateMetadata,
  buildSessionExecutionRouteMetadata,
  hydrateSessionExecutionRoute,
  normalizeProviderSessionStateFromMetadata,
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
} from '../model-adapters/chat-route-and-provider-state'
import {
  bindDurableHbsHarnessCoreRuntime,
  snapshotDurableHarnessExternalContext,
} from './durable-harness-runtime'
import { createHarnessCoreProviderTurnSettlementProjectionController } from '../model-adapters/harness-core-provider-turn-settlement-projection'
import { projectHbsHarnessReasoningOptions } from '../model-adapters/harness-reasoning'
import { planProviderHostedSearchUnsupportedFallback } from '../model-adapters/provider-hosted-search-fallback'
import {
  createRuntimeContinuationDecision,
  type RuntimeContinuationDecisionKind,
  type RuntimeContinuationReason,
} from './runtime-continuation-decision'

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

describe('durable HBS Harness Core external context boundary', () => {
  it.each(['openai', 'openai-codex', 'google'])('projects only repeated visible context across durable %s turns', async providerId => {
    const actual = await vi.importActual<typeof import('@hongbaoshu/harness-core')>('@hongbaoshu/harness-core')
    const storage = actual.createInMemoryHarnessStorage()
    const samples: HarnessModelRequest[] = []
    const sessionId = 'repeated-context'
    const enabled = providerId !== 'google'
    const originals: string[] = []
    const trees: string[] = []
    const finalize = vi.fn(() => [])
    const regex = new SessionRegexRuntime(sessionId, {}, readRegexRulesSettings({ packs: [{
      id: 'desktop', name: 'Desktop', rules: [{ id: 'save', name: 'Save', stages: ['prompt_projection'],
        scope: { tier: 'global', maxDepth: 0 }, pattern: '保存', action: { type: 'hook', effect: 'inject_context', additionalContext: 'Save reminder' } }],
    }] }).packs)
    for (const n of [1, 2, 3, 4, 5]) {
      const guidance = n < 3 ? '在画布上绘图，按画布坐标操作。' : '在当前画面上标注，使用新的画面尺寸。'
      const input = '任务' + n + '\n\n<live_call_context>' + guidance + voiceExecutionRule
        + '<live_perception>更正' + n + '</live_perception>\n' + voiceProgressRule + '</live_call_context>\n\n附加上下文'
      originals.push(input)
      const tool = n === 2 ? 'window_manage' : n === 3 ? 'act' : 'observe'
      const snapshot = 'snap_' + n
      const observation = {
        window_id: n === 5 ? 'other' : 'paint', mode_used: 'skeleton', snapshot_id: snapshot, element_count: 4,
        elements_text: ['<untrusted_ui_content>', ...[1, 2, 3, 4].map(id =>
          '@' + snapshot + ':' + id + ' [button] [1,2,3,4] "保存" ' + (n >= 4 ? '{focused}' : '')), '</untrusted_ui_content>'].join('\n'),
      }
      const data = tool === 'observe' ? observation : tool === 'act' ? { post_observation: observation } : { initial_observation: observation }
      const tree = JSON.stringify({ ok: true, capabilityName: tool, data, warnings: ['keep-' + n] })
      trees.push(tree)
      runtimeDependencies.createHarnessCore.mockImplementationOnce(options => actual.createHarnessCore({ ...options, storage }))
      const binding = await bindDurableHbsHarnessCoreRuntime({
        authority: 'hbs_core_durable', sessionId, turnId: 'turn-' + n, inputMessageId: 'user-' + n,
        assistantMessageId: 'assistant-' + n, runtimeAuthorityGeneration: 1, currentUserMessage: { role: 'user', content: input },
        userMetadata: { hbsVoiceDelegatedTurnV1: { schemaVersion: 1, internal: true, callId: n === 4 ? 'new' : 'first' } },
        compactionPolicy: { enabled: true, mode: 'sliding_window', keepRecentTurns: 3 },
        inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR, planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
        resolveTools: async () => [{ name: tool, inputSchema: { type: 'object', properties: {} }, execute: () => ({
          status: 'completed', content: [{ type: 'text', text: tree },
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 } }],
        }) }],
        summaryModel: { async *stream() { yield { type: 'done' } } },
        ...bindAnswerProjection(providerId, { async *stream(request) {
          samples.push(request)
          if (request.messages.at(-1)?.role === 'user') {
            yield { type: 'tool_call', call: { id: 'call-' + n, name: tool, arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'ok' }
            yield { type: 'done', finishReason: 'stop' }
          }
        } }, regex, { finalizeModelRequest: finalize }),
      })
      for await (const event of binding.runtime.runTurn(binding.turnInput)) {
        expect(event.type, event.type === 'turn_failed' ? event.message : undefined).not.toBe('turn_failed')
      }
      const request = samples.at(-1)!
      expect(JSON.stringify(request.context)).toContain('Save reminder')
      const before = samples.at(-2)!.messages
      expect(request.messages.slice(0, before.length)).toEqual(before)
      const users = request.messages.filter(message => message.role === 'user')
      const tools = request.messages.filter(message => message.role === 'tool')
      const first = Math.max(0, n - 3)
      expect(users[0]?.content[0]).toEqual({ type: 'text', text: originals[first] })
      expect(tools[0]?.content[0]).toEqual({ type: 'text', text: trees[first] })
      const latest = users.at(-1)?.content[0]
      const result = tools.at(-1)?.content[0]
      expect(tools.at(-1)?.content[1]).toMatchObject({ type: 'image', source: { data: ONE_PIXEL_PNG_BASE64 } })
      if (enabled && (n === 2 || n === 3)) {
        if (latest?.type !== 'text' || result?.type !== 'text') throw new Error('missing projected text')
        expect(latest.text).not.toContain(voiceExecutionRule)
        expect(latest.text).not.toContain(voiceProgressRule)
        expect(latest.text).toContain('任务' + n)
        expect(latest.text).toContain('<live_perception>更正' + n + '</live_perception>')
        expect(latest.text).toContain('附加上下文')
        expect(latest.text).toContain('不得代做验证')
        if (n === 3) expect(latest.text).toContain(guidance)
        expect(result.text).toContain('控件列表与 snap_1 相同')
        expect(result.text).toContain('@' + snapshot + ':')
        expect(result.text).toContain('keep-' + n)
        expect(result.text).not.toContain('保存')
      } else {
        expect(latest).toEqual({ type: 'text', text: input })
        expect(result).toEqual({ type: 'text', text: tree })
      }
    }
    expect(finalize).toHaveBeenCalledTimes(samples.length)
    const session = (await storage.load(sessionId))!
    const stored = session.messages
    expect(stored.filter(message => message.role === 'user').map(message => message.content[0])).toEqual(originals.map(text => ({ type: 'text', text })))
    expect(stored.filter(message => message.role === 'tool').map(message => message.content[0])).toEqual(trees.map(text => ({ type: 'text', text })))
    if (!enabled) return
    // The checkpoint replaces the original reference targets with a summary.
    const cut = stored.findIndex(message => message.id === 'user-2')
    const compacted: HarnessSessionSnapshot = {
      ...session,
      contextCheckpoints: [{
        id: 'summary', createdAt: 1, sourceMessageCount: cut, sourceMessageIds: stored.slice(0, cut).map(message => message.id),
        summary: [{ type: 'text', text: 'history' }], estimatedTokensBefore: 100, estimatedTokensAfter: 10,
      }],
    }
    const view = projectRepeatedContext({
      ...samples.at(-1)!, messageTimeline: actual.createModelMessageTimeline(compacted),
      messages: actual.projectModelMessages(compacted, actual.DEFAULT_HARNESS_CONFIG),
    }, compacted)
    const results = view.messages.filter(message => message.role === 'tool')
    expect(results[0]?.content[0]).toEqual({ type: 'text', text: trees[1] })
    expect(JSON.stringify(results[1]?.content)).toContain('控件列表与 snap_2 相同')
    expect(view.messages.find(message => message.role === 'user' && JSON.stringify(message.content).includes('任务2'))?.content[0])
      .toEqual({ type: 'text', text: originals[1] })
  })

  it('delivers complete long clarification answers to the model and after runtime recovery', async () => {
    const actual = await vi.importActual<typeof import('@hongbaoshu/harness-core')>('@hongbaoshu/harness-core')
    const storage = actual.createInMemoryHarnessStorage()
    const answer = '  开头\n' + '需要完整传递的用户回答🌏\n'.repeat(5_000) + '尾部  '
    const built = buildClarificationRequestFromToolArgs('question-1', {
      questions: [{ key: 'details', prompt: 'Please provide details.' }],
    })
    if (!built.ok) throw new Error(built.reason)
    const reply = buildClarificationResult({
      request: built.request, status: 'submitted', answers: { details: { otherText: answer } },
    })
    const resultText = JSON.stringify({ data: { projection: reply.projection } })
    const requests: HarnessModelRequest[] = []
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: resultText }] }))
    const model: HarnessModel = { async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield { type: 'tool_call', call: { id: 'question-call', name: 'ask_user_question', arguments: {}, argumentsJson: '{}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: 'Received the answer.' }
        yield { type: 'done' }
      }
    } }
    for (const turn of [1, 2]) {
      runtimeDependencies.createHarnessCore.mockImplementationOnce(options => actual.createHarnessCore({ ...options, storage }))
      const binding = await bindDurableHbsHarnessCoreRuntime({
        authority: 'hbs_core_durable', sessionId: 'long-answer-session',
        turnId: 'turn-' + turn, inputMessageId: 'user-' + turn, assistantMessageId: 'assistant-' + turn,
        runtimeAuthorityGeneration: 1, currentUserMessage: { role: 'user', content: 'Continue.' },
        answerModel: model, summaryModel: model,
        inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
        planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
        inputCapacityTokens: 950_000, automaticTokenCompaction: false,
        resolveTools: async () => [{
          name: 'ask_user_question', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          execute,
        }],
      })
      const events = []
      for await (const event of binding.runtime.runTurn(binding.turnInput)) events.push(event)
      expect(events.at(-1)?.type).toBe('turn_completed')
    }
    expect(execute).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(3)
    for (const request of requests.slice(1)) {
      const received = request.messages.find(message => message.role === 'tool')?.content
        .filter(part => part.type === 'text').map(part => part.text).join('')
      expect(received === resultText).toBe(true)
    }
  })

  it.each([{ count: 1, bytes: 20 * 1024 * 1024 }, { count: 5, bytes: 2 * 1024 * 1024 }])('delivers ordinary tool text and $count admitted original images without secondary clipping', async ({ count, bytes }) => {
    const actual = await vi.importActual<typeof import('@hongbaoshu/harness-core')>('@hongbaoshu/harness-core')
    const storage = actual.createInMemoryHarnessStorage()
    const data = paddedPng(bytes).toString('base64')
    const fullText = 'complete result '.repeat(3_000) + 'tail'
    const requests: HarnessModelRequest[] = []
    const model: HarnessModel = { async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield { type: 'tool_call', call: { id: 'read-1', name: 'read', arguments: {}, argumentsJson: '{}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: 'Received.' }
        yield { type: 'done' }
      }
    } }
    runtimeDependencies.createHarnessCore.mockImplementationOnce(options => actual.createHarnessCore({ ...options, storage }))
    const binding = await bindDurableHbsHarnessCoreRuntime({
      authority: 'hbs_core_durable', sessionId: 'large-tool-result', turnId: 'turn', inputMessageId: 'user', assistantMessageId: 'assistant',
      runtimeAuthorityGeneration: 1, currentUserMessage: { role: 'user', content: 'Read.' }, answerModel: model, summaryModel: model,
      inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR, planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
      inputCapacityTokens: 950_000, automaticTokenCompaction: false,
      resolveTools: async () => [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [
        { type: 'text', text: fullText }, ...Array.from({ length: count }, () => ({ type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data } })),
      ] }) }],
    })
    const events = []
    for await (const event of binding.runtime.runTurn(binding.turnInput)) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests).toHaveLength(2)
    const result = requests[1].messages.find(message => message.role === 'tool')
    expect(result?.content[0]).toEqual({ type: 'text', text: fullText })
    const image = result?.content[1]
    expect(image?.type === 'image' && image.source.type === 'base64' && image.source.data === data).toBe(true)
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each(['sliding_window', 'plugin_managed'] as const)('retains complete recent turns in %s and leaves the stored transcript intact', async mode => {
    const actual = await vi.importActual<typeof import('@hongbaoshu/harness-core')>('@hongbaoshu/harness-core')
    const storage = actual.createInMemoryHarnessStorage()
    const samples: HarnessModelRequest[] = []
    const summarized = vi.fn()
    const sessionId = 'managed-window'
    for (const input of ['one', 'two', 'three']) {
      runtimeDependencies.createHarnessCore.mockImplementationOnce(options => actual.createHarnessCore({ ...options, storage }))
      const binding = await bindDurableHbsHarnessCoreRuntime({ authority: 'hbs_core_durable', sessionId, turnId: input, inputMessageId: input + '-input',
        assistantMessageId: input + '-output', runtimeAuthorityGeneration: 1, currentUserMessage: { role: 'user', content: input },
        compactionPolicy: { enabled: true, mode, keepRecentTurns: 2 }, automaticTokenCompaction: true, autoCompactTriggerTokens: 1,
        inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR, planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
        summaryModel: { async *stream() { summarized(); yield { type: 'done' } } },
        resolveTools: async () => [{ name: 'read_state', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [{ type: 'text', text: 'fact' }] }) }],
        answerModel: { async *stream(sample) {
          samples.push(sample)
          if (sample.messages.at(-1)?.role === 'user') {
            yield { type: 'tool_call', call: { id: input + '-call', name: 'read_state', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'Recorded.' }
            yield { type: 'done', finishReason: 'stop' }
          }
        } },
      })
      expect(binding.turnInput.automaticTokenCompaction).toBe(false)
      for await (const event of binding.runtime.runTurn(binding.turnInput)) expect(event.type, event.type === 'turn_failed' ? event.message : undefined).not.toBe('turn_failed')
    }
    const window = samples.at(-1)!.messages
    expect(window.filter(item => item.role === 'user').map(item => item.content[0])).toEqual(['two', 'three'].map(text => ({ type: 'text', text })))
    expect(window.flatMap(item => item.toolCalls?.map(call => call.id) ?? [])).toEqual(['two-call', 'three-call'])
    expect(window.flatMap(item => item.toolResult ? [item.toolResult.callId] : [])).toEqual(['two-call', 'three-call'])
    expect((await storage.load(sessionId))?.messages.filter(item => item.role === 'user')).toHaveLength(3)
    expect(summarized).not.toHaveBeenCalled()
  })

  it('creates a detached deeply frozen Core value snapshot', () => {
    const source = [{
      id: 'runtime-facts.v1',
      label: 'Runtime facts',
      content: [{ type: 'text' as const, text: 'status=completed' }],
      metadata: { source: 'host', nested: { sequence: 1 } },
    }]

    const snapshot = snapshotDurableHarnessExternalContext(source)
    source[0]!.content[0]!.text = 'mutated'
    source[0]!.metadata.nested.sequence = 2

    expect(snapshot).toEqual([{
      id: 'runtime-facts.v1',
      label: 'Runtime facts',
      content: [{ type: 'text', text: 'status=completed' }],
      metadata: { source: 'host', nested: { sequence: 1 } },
    }])
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot[0])).toBe(true)
    expect(Object.isFrozen(snapshot[0]?.content)).toBe(true)
    expect(Object.isFrozen(snapshot[0]?.content[0])).toBe(true)
    expect(Object.isFrozen(snapshot[0]?.metadata)).toBe(true)
    expect(Object.isFrozen(snapshot[0]?.metadata?.nested)).toBe(true)
  })

  it('uses one immutable empty snapshot', () => {
    const first = snapshotDurableHarnessExternalContext(undefined)
    const second = snapshotDurableHarnessExternalContext([])

    expect(first).toBe(second)
    expect(first).toEqual([])
    expect(Object.isFrozen(first)).toBe(true)
  })

  it('validates external-context image bytes before creating a Core runtime', () => {
    const snapshot = snapshotDurableHarnessExternalContext([{
      id: 'map-context',
      content: [{
        type: 'image',
        source: {
          type: 'base64',
          mediaType: 'image/png',
          data: ONE_PIXEL_PNG_BASE64,
        },
        width: 1,
        height: 1,
      }],
    }])

    expect(snapshot[0]?.content).toEqual([expect.objectContaining({
      type: 'image',
      source: expect.objectContaining({ mediaType: 'image/png' }),
    })])
    expect(() => snapshotDurableHarnessExternalContext([{
      content: [{
        type: 'image',
        source: { type: 'url', url: 'https://example.test/map.png', mediaType: 'image/png' },
      }],
    }])).toThrow('URL image')
    expect(() => snapshotDurableHarnessExternalContext([{
      content: [{
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'not-base64' },
      }],
    }])).toThrow('contains an invalid HBS image value')
    expect(runtimeDependencies.createHarnessCore).not.toHaveBeenCalled()
  })

  it('preserves all valid images across external-context entries independently of upload count', () => {
    const image = () => ({
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        mediaType: 'image/png',
        data: ONE_PIXEL_PNG_BASE64,
      },
      width: 1,
      height: 1,
    })

    const snapshot = snapshotDurableHarnessExternalContext([{
      id: 'first-map-set',
      content: Array.from({ length: 4 }, image),
    }, {
      id: 'second-map-set',
      content: Array.from({ length: 5 }, image),
    }])
    expect(snapshot.map(entry => entry.content.length)).toEqual([4, 5])
    expect(runtimeDependencies.createHarnessCore).not.toHaveBeenCalled()
  })

  it.each([
    ['non-array input', {}],
    ['unknown entry field', [{ content: [], productLease: 'must-not-cross' }]],
    ['malformed content', [{ content: [{ type: 'text', text: 42 }] }]],
    ['non-JSON metadata', [{ content: [], metadata: { issuedAt: new Date(0) } }]],
  ])('rejects %s', (_label, value) => {
    expect(() => snapshotDurableHarnessExternalContext(
      value as unknown as readonly HarnessExternalContext[],
    )).toThrow()
  })

  it('keeps temporary ordinary-chat failures recoverable until cancellation', async () => {
    const recoverSession = vi.fn(async () => false)
    runtimeDependencies.createHarnessCore.mockReturnValue({ recoverSession })
    const model: HarnessModel = Object.freeze({
      async *stream() {
        return
      },
    })

    const binding = await bindDurableHbsHarnessCoreRuntime({
      authority: 'hbs_core_durable',
      sessionId: 'session-default-core-retry',
      turnId: 'turn-default-core-retry',
      inputMessageId: 'user-default-core-retry',
      assistantMessageId: 'assistant-default-core-retry',
      runtimeAuthorityGeneration: 1,
      currentUserMessage: { role: 'user', content: 'hello' },
      answerModel: model,
      summaryModel: model,
      inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
      inputCapacityTokens: 950_000,
      autoCompactTriggerTokens: 900_000,
      initialInputTokenEstimate: 875_000,
      automaticTokenCompaction: false,
    })

    const options = runtimeDependencies.createHarnessCore.mock.calls[0]?.[0] as {
      config?: HarnessCoreConfigOverrides
      planningInputTokenEstimator?: unknown
    }
    expect(options.config).toHaveProperty('retry.maxAttempts', 6)
    expect(options.config).toHaveProperty('retry.allowUnclassified', false)
    expect(options.config).toHaveProperty('retry.maxUnreachableWindowMs', 300_000)
    expect(resolveHarnessConfig(options.config).retry.maxAttempts).toBe(6)
    expect(resolveHarnessConfig(options.config).retry.allowUnclassified).toBe(false)
    expect(options.planningInputTokenEstimator)
      .toBe(CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR)
    expect(resolveHarnessConfig(options.config).context.imageTokenEstimate)
      .toBe(RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE)
    expect(resolveHarnessConfig(options.config).toolLoop.maxTruncatedToolCallRecoveries).toBe(3)
    expect(resolveHarnessConfig(options.config).toolLoop.maxContentFilterRecoveries).toBe(2)
    expect(binding.turnInput).toMatchObject({
      inputCapacityTokens: 950_000,
      autoCompactTriggerTokens: 900_000,
      initialInputTokenEstimate: 875_000,
      automaticTokenCompaction: false,
    })
    expect(recoverSession).toHaveBeenCalledWith('session-default-core-retry')
  })

  it('sends the configured summary instruction through the durable compactor', async () => {
    runtimeDependencies.createHarnessCore.mockReturnValue({ recoverSession: vi.fn(async () => null) })
    const requests: HarnessModelRequest[] = []
    const model: HarnessModel = { async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: 'observed tool outcomes' }
      yield { type: 'done' }
    } }
    await bindDurableHbsHarnessCoreRuntime({
      authority: 'hbs_core_durable', sessionId: 'summary-policy', turnId: 'turn', inputMessageId: 'user',
      assistantMessageId: 'assistant', runtimeAuthorityGeneration: 1, currentUserMessage: { role: 'user', content: 'continue' },
      answerModel: model, summaryModel: model, inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
      compactionPolicy: { enabled: true, summaryPrompt: 'Keep pending decisions verbatim.' },
    })
    const options = runtimeDependencies.createHarnessCore.mock.calls[0]![0] as { compactor: HarnessCompactor; config: HarnessCoreConfigOverrides }
    await options.compactor.compact({
      sessionId: 'summary-policy', turnId: 'turn', modelId: 'model', inputCapacityTokens: 10000,
      previousSummaryMessageCount: 0, sourceMessageCount: 1,
      tokenAccounting: { approximateCharactersPerToken: 4, messageOverheadTokens: 4, imageTokenEstimate: 400 },
      inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR, context: [], tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'old work' }] }], targetTokens: 100,
      signal: new AbortController().signal,
    })
    expect(requests[0]?.trailingUserInstruction).toContain('Keep pending decisions verbatim.')
  })

  it('exposes the checkpoint selected from the recovered durable session', async () => {
    const olderCheckpoint: HarnessContextCheckpoint = Object.freeze({
      id: 'checkpoint-older',
      createdAt: 2,
      sourceMessageCount: 1,
      sourceMessageIds: Object.freeze(['message-1']),
      summary: Object.freeze([{ type: 'text' as const, text: 'older summary' }]),
      estimatedTokensBefore: 100,
      estimatedTokensAfter: 20,
    })
    const recoveredCheckpoint: HarnessContextCheckpoint = Object.freeze({
      id: 'checkpoint-current',
      createdAt: 4,
      sourceMessageCount: 2,
      sourceMessageIds: Object.freeze(['message-1', 'message-2']),
      summary: Object.freeze([{ type: 'text' as const, text: 'current summary' }]),
      estimatedTokensBefore: 200,
      estimatedTokensAfter: 30,
    })
    const recoveredSession: HarnessSessionSnapshot = Object.freeze({
      schemaVersion: 1,
      id: 'session-recovered-checkpoint',
      revision: 3,
      createdAt: 1,
      updatedAt: 4,
      messages: Object.freeze([{
        id: 'message-1',
        role: 'user' as const,
        content: Object.freeze([{ type: 'text' as const, text: 'first' }]),
        createdAt: 1,
      }, {
        id: 'message-2',
        role: 'assistant' as const,
        content: Object.freeze([{ type: 'text' as const, text: 'second' }]),
        createdAt: 2,
      }]),
      turns: Object.freeze([]),
      contextCheckpoints: Object.freeze([recoveredCheckpoint, olderCheckpoint]),
    })
    const recoverSession = vi.fn(async () => recoveredSession)
    runtimeDependencies.createHarnessCore.mockReturnValue({ recoverSession })
    const model: HarnessModel = Object.freeze({
      async *stream() {
        return
      },
    })

    const binding = await bindDurableHbsHarnessCoreRuntime({
      authority: 'hbs_core_durable',
      sessionId: recoveredSession.id,
      turnId: 'turn-recovered-checkpoint',
      inputMessageId: 'user-recovered-checkpoint',
      assistantMessageId: 'assistant-recovered-checkpoint',
      runtimeAuthorityGeneration: 1,
      currentUserMessage: { role: 'user', content: 'continue' },
      answerModel: model,
      summaryModel: model,
      inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
    })

    expect(binding.recoveredCheckpoint).toBe(recoveredCheckpoint)
  })

  it('does not create an independent Core summary ceiling', async () => {
    const recoverSession = vi.fn(async () => false)
    runtimeDependencies.createHarnessCore.mockReturnValue({ recoverSession })
    const model: HarnessModel = Object.freeze({
      async *stream() {
        return
      },
    })

    const binding = await bindDurableHbsHarnessCoreRuntime({
      authority: 'hbs_core_durable',
      sessionId: 'session-independent-summary-ceiling',
      turnId: 'turn-independent-summary-ceiling',
      inputMessageId: 'user-independent-summary-ceiling',
      assistantMessageId: 'assistant-independent-summary-ceiling',
      runtimeAuthorityGeneration: 1,
      currentUserMessage: { role: 'user', content: 'hello' },
      answerModel: model,
      summaryModel: model,
      inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
      maxOutputTokens: 8_192,
    })

    expect(binding.turnInput.maxOutputTokens).toBe(8_192)
    expect(binding.turnInput.compactionMaxOutputTokens).toBeUndefined()
  })

  it('adopts an immutable user tail and retains its model projection across a fresh runtime', async () => {
    const actual = await vi.importActual<typeof import('@hongbaoshu/harness-core')>('@hongbaoshu/harness-core')
    const storage = actual.createInMemoryHarnessStorage()
    const sessionId = 'regex-resend'
    const original = { id: 'old', role: 'user' as const, createdAt: 1, content: [{ type: 'text' as const, text: 'original' }] }
    await storage.save({ schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: 1,
      messages: [original], turns: [], contextCheckpoints: [] }, null)
    const packs = readRegexRulesSettings({ packs: [{ id: 'input', name: 'Admission', rules: [
      { id: 'r', name: 'Input', pattern: 'original', stages: ['user_input'], action: { type: 'replace', replacement: 'admitted' } },
    ] }] }).packs
    const samples: HarnessModelRequest[] = []
    const model: HarnessModel = { async *stream(request) { samples.push(request); yield { type: 'text_delta', delta: 'OK' }; yield { type: 'done' } } }
    for (const reuse of [true, false]) {
      runtimeDependencies.createHarnessCore.mockImplementationOnce(options => actual.createHarnessCore({ ...options, storage }))
      const binding = await bindDurableHbsHarnessCoreRuntime({
        regex: new SessionRegexRuntime(sessionId, {}, packs), authority: 'hbs_core_durable', sessionId,
        turnId: reuse ? 'resend' : 'next', inputMessageId: reuse ? 'old' : 'new', assistantMessageId: reuse ? 'a1' : 'a2',
        reuseInputMessage: reuse, runtimeAuthorityGeneration: 1, currentUserMessage: { role: 'user', content: reuse ? 'original' : 'again' },
        answerModel: model, summaryModel: model, inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
        planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
      })
      for await (const event of binding.runtime.runTurn(binding.turnInput)) {
        if (event.type === 'turn_failed') throw new Error(event.message)
      }
      expect((await storage.load(sessionId))?.messages[0]).toEqual(original)
    }
    expect(samples.map(sample => sample.messages[0]?.content)).toEqual(Array.from({ length: 2 }, () => [{ type: 'text', text: 'admitted' }]))
  })

  it('binds a replay to the authoritative retained Core user content', async () => {
    const retainedUser = Object.freeze({
      id: 'retained-user',
      role: 'user' as const,
      content: Object.freeze([{
        type: 'text' as const,
        text: '[provider-visible quote]\nvisible text',
      }]),
      createdAt: 10,
    })
    const recoveredSession: HarnessSessionSnapshot = Object.freeze({
      schemaVersion: 1,
      id: 'session-replay',
      revision: 2,
      createdAt: 1,
      updatedAt: 10,
      messages: Object.freeze([retainedUser]),
      turns: Object.freeze([]),
      contextCheckpoints: Object.freeze([]),
    })
    runtimeDependencies.createHarnessCore.mockReturnValue({
      recoverSession: vi.fn(async () => recoveredSession),
    })
    const model: HarnessModel = Object.freeze({
      async *stream() {
        return
      },
    })

    const binding = await bindDurableHbsHarnessCoreRuntime({
      authority: 'hbs_core_durable',
      sessionId: recoveredSession.id,
      turnId: 'replay-turn',
      inputMessageId: retainedUser.id,
      assistantMessageId: 'replay-assistant',
      runtimeAuthorityGeneration: 2,
      reuseInputMessage: true,
      currentUserMessage: { role: 'user', content: 'visible text' },
      answerModel: model,
      summaryModel: model,
      inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      planningInputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
    })

    expect(binding.turnInput).toMatchObject({
      inputMessageId: retainedUser.id,
      reuseInputMessage: true,
      message: retainedUser.content,
    })
    expect(binding.turnInput.message).toBe(retainedUser.content)
  })
})

describe('Harness Core Provider turn settlement projection', () => {
  function createSink() {
    const projections: Array<ProviderTurnSettlementProjection | null | undefined> = []
    const recordProviderTurnSettlementProjection = vi.fn((
      _sessionId: string,
      projection: ProviderTurnSettlementProjection | null | undefined,
    ) => {
      projections.push(projection)
    })
    return { projections, recordProviderTurnSettlementProjection }
  }

  it('clears the stale projection and publishes a final read-only Core stream projection', () => {
    const sink = createSink()
    const controller = createHarnessCoreProviderTurnSettlementProjectionController({
      sessionId: 'session-core-settlement',
      sink,
    })
    const chunks: ChatChunk[] = [
      { type: 'text', content: 'hello' },
      { type: 'tool_call', content: '', callId: 'call-1', toolName: 'file_read', arguments: { path: 'README.md' } },
      { type: 'tool_result', content: '', callId: 'call-1', success: true, result: { content: 'ok' } },
      { type: 'metadata', content: '', meta: {} },
      { type: 'done', content: '', finishReason: 'stop' },
    ]

    for (const chunk of chunks) controller.observe(chunk)
    expect(sink.projections).toEqual([undefined])

    controller.finalize()
    controller.finalize()

    expect(sink.recordProviderTurnSettlementProjection).toHaveBeenCalledTimes(2)
    expect(sink.recordProviderTurnSettlementProjection).toHaveBeenNthCalledWith(1, 'session-core-settlement', undefined)
    const projection = sink.projections[1]
    expect(projection?.events.map((event) => event.kind)).toEqual([
      'text', 'provider-tool-call', 'provider-tool-result', 'diagnostic', 'diagnostic',
    ])
    expect(projection?.settlement).toEqual({
      finishReason: 'stop',
      continuationState: 'complete',
      hasHbsToolFacts: false,
      hasExternalProviderClaims: true,
    })
  })

  it('keeps an empty or already finalized diagnostic clear', () => {
    const sink = createSink()
    const controller = createHarnessCoreProviderTurnSettlementProjectionController({
      sessionId: 'session-empty-settlement',
      sink,
    })

    controller.finalize()
    controller.observe({ type: 'done', content: '' })
    controller.finalize()

    expect(sink.recordProviderTurnSettlementProjection).toHaveBeenCalledTimes(1)
    expect(sink.projections).toEqual([undefined])
  })

  it('projects a synthesized stream failure without retaining its content', () => {
    const sink = createSink()
    const controller = createHarnessCoreProviderTurnSettlementProjectionController({
      sessionId: 'session-failed-settlement',
      sink,
    })

    controller.observe({ type: 'error', content: 'sensitive Provider detail', code: 'provider_stream_error', status: 502 })
    controller.finalize()

    expect(sink.projections[1]).toMatchObject({
      settlement: { finishReason: 'error', continuationState: 'failed' },
      events: [{ kind: 'error', errorCode: 'provider_stream_error', httpStatus: 502 }],
    })
    expect(JSON.stringify(sink.projections[1])).not.toContain('sensitive Provider detail')
  })

  it('projects Core cancellation as cancelled instead of a failed Provider turn', () => {
    const sink = createSink()
    const controller = createHarnessCoreProviderTurnSettlementProjectionController({
      sessionId: 'session-cancelled-settlement',
      sink,
    })

    controller.observe({ type: 'error', content: '生成已停止', code: 'user_cancelled' })
    controller.finalize()

    expect(sink.projections[1]).toMatchObject({
      settlement: { finishReason: 'cancelled', continuationState: 'cancelled' },
      events: [{ kind: 'diagnostic', sourceChunkType: 'done', finishReason: 'cancelled' }],
    })
  })

  it('keeps cancellation terminal when a projected tool call has not settled', () => {
    const sink = createSink()
    const controller = createHarnessCoreProviderTurnSettlementProjectionController({
      sessionId: 'session-cancelled-pending-tool-settlement',
      sink,
    })

    controller.observe({ type: 'tool_call', content: '', callId: 'call-pending-at-cancel', toolName: 'file_read', arguments: { path: 'README.md' } })
    controller.observe({ type: 'error', content: '生成已停止', code: 'user_cancelled' })
    controller.finalize()

    expect(sink.projections[1]?.settlement).toEqual({
      finishReason: 'cancelled',
      continuationState: 'cancelled',
      hasHbsToolFacts: false,
      hasExternalProviderClaims: true,
    })
  })

  it('projects an unsettled Core tool call as requiring tool follow-up', () => {
    const sink = createSink()
    const controller = createHarnessCoreProviderTurnSettlementProjectionController({
      sessionId: 'session-tool-followup-settlement',
      sink,
    })

    controller.observe({ type: 'tool_call', content: '', callId: 'call-pending', toolName: 'file_read', arguments: { path: 'README.md' } })
    controller.observe({ type: 'done', content: '', finishReason: 'stop' })
    controller.finalize()

    expect(sink.projections[1]).toMatchObject({
      settlement: { finishReason: 'tool_calls', continuationState: 'requires-tool-followup' },
    })
  })
})

describe('chat session execution route and Provider session-state metadata', () => {
  const metadata = buildSessionExecutionRouteMetadata({
    backendType: 'native_agent',
    apiProvider: 'deepseek',
    model: 'deepseek-v4-pro',
  })!

  it('persists provider and model as one versioned route', () => {
    expect(metadata[SESSION_EXECUTION_ROUTE_METADATA_KEY]).toEqual({
      version: 1,
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      model: 'deepseek-v4-pro',
      selectionId: 'api_deepseek::deepseek-v4-pro',
    })
  })

  it('hydrates a cold-start dispatch only when its model still matches', () => {
    expect(hydrateSessionExecutionRoute({ backendType: 'native_agent', model: 'deepseek-v4-pro' }, metadata)).toEqual({
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      model: 'deepseek-v4-pro',
    })

    expect(hydrateSessionExecutionRoute({ backendType: 'native_agent', model: 'another-model' }, metadata)).toEqual({
      backendType: 'native_agent',
      model: 'another-model',
    })
  })

  it('inherits thinking for a browser continuation without changing an explicit tier or a different route', () => {
    const current = { ...metadata, preferredThinkingTier: 'high' }
    const request = { backendType: 'native_agent' }
    expect(hydrateSessionExecutionRoute(request, current)).toMatchObject({ thinkingTier: 'high' })
    expect(hydrateSessionExecutionRoute({ ...request, thinkingTier: 'off' }, current)).toMatchObject({ thinkingTier: 'off' })
    expect(hydrateSessionExecutionRoute({ ...request, apiProvider: 'another', model: 'deepseek-v4-pro' }, current))
      .not.toHaveProperty('thinkingTier')
    expect(hydrateSessionExecutionRoute(request, { ...metadata, preferredThinkingTier: 'invalid' }))
      .not.toHaveProperty('thinkingTier')
  })

  it('does not erase the existing tuple when a catalog-free write omits provider', () => {
    const next = buildSessionExecutionRouteMetadata({
      existingMetadata: metadata,
      backendType: 'native_agent',
      model: 'deepseek-v4-pro',
    })
    expect(next?.[SESSION_EXECUTION_ROUTE_METADATA_KEY]).toEqual(metadata[SESSION_EXECUTION_ROUTE_METADATA_KEY])
    expect(next?.preferredApiProvider).toBe('deepseek')
  })

  it('seeds preferredThinkingTier and updates it on explicit tier switches while preserving it when omitted', () => {
    const seeded = buildSessionExecutionRouteMetadata({
      backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-6.2-sol', thinkingTier: 'high',
    })!
    expect(seeded.preferredThinkingTier).toBe('high')
    expect(seeded.lastExecutionThinkingTier).toBe('high')

    const voiceLowered = buildSessionExecutionRouteMetadata({
      existingMetadata: seeded,
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-6.2-sol',
      thinkingTier: 'low',
      preservePreferredThinkingTier: true,
    })!
    expect(voiceLowered.preferredThinkingTier).toBe('high')
    expect(voiceLowered.lastExecutionThinkingTier).toBe('low')

    const freshVoiceLowered = buildSessionExecutionRouteMetadata({
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-6.2-sol',
      thinkingTier: 'low',
      preservePreferredThinkingTier: true,
    })!
    expect(freshVoiceLowered.preferredThinkingTier).toBeUndefined()
    expect(freshVoiceLowered.lastExecutionThinkingTier).toBe('low')

    const switchedOff = buildSessionExecutionRouteMetadata({
      existingMetadata: voiceLowered, backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-6.2-sol', thinkingTier: 'off',
    })!
    expect(switchedOff.preferredThinkingTier).toBe('off')
    expect(switchedOff.lastExecutionThinkingTier).toBe('off')

    const preserved = buildSessionExecutionRouteMetadata({
      existingMetadata: switchedOff, backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-6.2-sol',
    })!
    expect(preserved.preferredThinkingTier).toBe('off')
    expect(preserved.lastExecutionThinkingTier).toBe('off')
  })

  it('round-trips the system prompt fingerprint through runtime and compatibility state', () => {
    const systemPromptFingerprint = `sha256:${'a'.repeat(64)}`
    const sessionState = buildProviderSessionStateMetadata({
      sessionId: 'session-1',
      nowIso: '2026-08-24T00:00:00.000Z',
      state: {
        provider: 'grok-build-cli', backendType: 'grok_build', model: 'grok-code-fast-1',
        resumeToken: 'provider-session-1', systemPromptFingerprint,
      },
    })

    expect(sessionState[PROVIDER_RUNTIME_STATE_KEY]).toMatchObject({
      resumeToken: 'provider-session-1', systemPromptFingerprint, runtimeOwnerSessionId: 'session-1', version: 1,
    })
    expect(sessionState[PROVIDER_SESSION_STATE_KEY]).toMatchObject({ resumeToken: 'provider-session-1', systemPromptFingerprint })
    expect(normalizeProviderSessionStateFromMetadata(sessionState)).toMatchObject({ resumeToken: 'provider-session-1', systemPromptFingerprint })
  })

  it('restores the fingerprint from legacy compatibility metadata', () => {
    const systemPromptFingerprint = `sha256:${'b'.repeat(64)}`
    expect(normalizeProviderSessionStateFromMetadata({
      [PROVIDER_SESSION_STATE_KEY]: {
        provider: 'grok-build-cli', backendType: 'grok_build', resumeToken: 'legacy-session', systemPromptFingerprint,
      },
    })).toMatchObject({ resumeToken: 'legacy-session', systemPromptFingerprint })
  })
})

describe('runtime continuation decision', () => {
  const FIXED_NOW = '2026-08-02T01:02:03.456Z'

  it.each<readonly [RuntimeContinuationReason, RuntimeContinuationDecisionKind]>([
    ['tool_use_followup', 'continue_now'],
    ['tool_budget_exhausted', 'pause_for_user'],
    ['context_budget_pressure', 'compact_and_continue'],
    ['output_truncated', 'continue_now'],
    ['background_pending', 'wait_background'],
    ['background_needs_attention', 'pause_for_user'],
    ['tool_pairing_repaired', 'continue_now'],
    ['provider_error', 'pause_for_user'],
    ['user_interrupt', 'stop'],
    ['recovery_guard_denied', 'stop'],
    ['checkpoint_recoverable', 'resume_from_checkpoint'],
  ])('maps %s to the default %s decision', (reason, expectedDecision) => {
    expect(createRuntimeContinuationDecision({ reason, now: FIXED_NOW }).decision).toBe(expectedDecision)
  })

  it('normalizes budget and pending summaries while applying the reason safety policy', () => {
    const decision = createRuntimeContinuationDecision({
      reason: 'background_needs_attention',
      now: FIXED_NOW,
      budget: { toolTurnLimit: 3.6, toolTurnsUsed: -2, estimatedInputTokens: 10.6 },
      pending: {
        backgroundTaskRefs: [' task:background-1 ', 'task:background-1', 'token:secret-value', 'not-a-ref'],
        nextSteps: [' Inspect   the background task. ', 'Inspect the background task.', 'Inspect https://example.test/raw payload.'],
      },
    })

    expect(decision.budget).toEqual({ status: 'within_budget', toolTurnLimit: 4, toolTurnsUsed: 0, estimatedInputTokens: 11 })
    expect(decision.pending).toEqual({
      pendingToolCallRefs: [], syntheticResultRefs: [], backgroundTaskRefs: ['task:background-1'],
      compactionSegmentRefs: [], checkpointRefs: [], nextSteps: ['Inspect the background task.'],
    })
    expect(decision.safety).toEqual({ requiresUserDecision: true, canAutoResume: false, staleCheckRequired: false })
  })

  it('derives reason budgets and safety without inventing pending references', () => {
    const exhausted = createRuntimeContinuationDecision({ reason: 'tool_budget_exhausted', now: FIXED_NOW })
    const checkpoint = createRuntimeContinuationDecision({ reason: 'checkpoint_recoverable', now: FIXED_NOW })
    expect(exhausted.budget).toEqual({ status: 'exhausted' })
    expect(exhausted.pending.pendingToolCallRefs).toEqual([])
    expect(checkpoint.safety).toEqual({ requiresUserDecision: false, canAutoResume: true, staleCheckRequired: true })
  })

  it('normalizes references and produces deterministic timestamps and ids from injected time', () => {
    const input = {
      reason: 'background_pending' as const,
      now: '2026-08-02T09:02:03.456+08:00',
      pending: { backgroundTaskRefs: [' task:job-1 ', 'task:job-1', 'raw:/tmp/output'] },
      debugRefs: [' trace:turn-1 ', 'trace:turn-1', 'stdout:captured'],
    }
    const first = createRuntimeContinuationDecision(input)
    const second = createRuntimeContinuationDecision(input)
    expect(first.createdAt).toBe(FIXED_NOW)
    expect(first.pending.backgroundTaskRefs).toEqual(['task:job-1'])
    expect(first.debugRefs).toEqual(['trace:turn-1'])
    expect(second).toEqual(first)
  })
})

describe('projectHbsHarnessReasoningOptions', () => {
  it.each([
    ['qwen', 'qwen3.8-max', 'xhigh'],
    ['moonshotai', 'kimi-k3.1-pro', 'max'],
    ['zhipuai', 'glm-5.3', 'max'],
    ['minimax', 'MiniMax-M3.1-Flash', 'max'],
  ])('carries %s native effort from the desktop selection without a hidden token budget', (provider, model, effort) => {
    expect(projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
      backendType: 'native_agent', apiProvider: provider, model, tier: 'max',
    }))).toEqual({ enabled: true, effort, summary: 'none' })
  })

  it.each(['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-7', 'claude-sonnet-5', 'unlisted-claude-model'])(
    'uses effort without a manual budget for Anthropic %s',
    (model) => {
      expect(projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
        backendType: 'native_agent', apiProvider: 'anthropic', model, tier: 'high',
      }))).toEqual({ enabled: true, effort: 'high', summary: 'none' })
    },
  )

  it.each(['claude-sonnet-4-5', 'claude-haiku-4-5-20251001', 'claude-3-7-sonnet-20250219'])(
    'retains manual reasoning budgets for legacy Anthropic %s',
    (model) => {
      expect(projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
        backendType: 'native_agent', apiProvider: 'anthropic', model, tier: 'low',
      }))).toEqual({ enabled: true, effort: 'low', budgetTokens: 4096, summary: 'none' })
    },
  )

  it('does not invent an exact token budget for Codex Responses reasoning', () => {
    const result = projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
      backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-5.6-sol', tier: 'low',
    }))
    expect(result).toEqual({ enabled: true, effort: 'low', summary: 'auto' })
    expect(Object.isFrozen(result)).toBe(true)
  })

  it('does not request a reasoning summary the provider cannot produce', () => {
    expect(projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
      backendType: 'native_agent', apiProvider: 'xai', model: 'grok-4.5', tier: 'high',
    }))).toEqual({ enabled: true, effort: 'high', summary: 'none' })
  })

  it('requests Gemini summaries using effort without inventing a numeric budget', () => {
    expect(projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
      backendType: 'native_agent', apiProvider: 'google', model: 'gemini-test', tier: 'low',
    }))).toEqual({ enabled: true, effort: 'low', summary: 'auto' })
  })

  it('projects disabled reasoning without a budget or summary request', () => {
    expect(projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
      backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-5.6-sol', tier: 'off',
    }))).toEqual({ enabled: false, effort: 'none', summary: 'none' })
  })
})

describe('automatic Host search retry selection', () => {
  const currentInput: ToolExecutionPlanInput = {
    preference: 'auto', searchPermitted: true, hostSearchExecutable: true, hostedSearchAuthorized: true,
    identity: { provider: 'xai', model: 'grok-4.6', endpoint: 'https://api.x.ai/v1' },
    hostedCandidate: resolveProviderHostedToolCandidate({ protocol: 'openai-responses', provider: 'xai', model: 'grok-4.6', capability: 'web.search' }),
  }
  const ready: Parameters<typeof planProviderHostedSearchUnsupportedFallback>[0] = {
    previousPlan: compileToolExecutionPlan(currentInput), currentInput,
    failedRequestId: 'failed-request', outcome: { status: 'incomplete', reason: 'provider_hosted_search_unsupported', retryable: true },
    failedSamplingHasOutput: false, hostSearchAuthorized: true, sameProviderRoute: true,
  }

  it('keeps the accepted auto choice and links a new Host route to its rejected request', () => {
    expect(planProviderHostedSearchUnsupportedFallback(ready)).toMatchObject({
      retryOf: 'failed-request', reason: 'provider_hosted_search_unsupported',
      plan: { preference: 'auto', search: { route: 'host', reason: 'host_after_hosted_unsupported' }, hostedSelections: [] },
    })
  })

  it.each([
    { failedSamplingHasOutput: true },
    { sameProviderRoute: false },
    { hostSearchAuthorized: false },
    { outcome: { status: 'incomplete' as const, reason: 'provider_search_failed', retryable: true } },
    { outcome: { status: 'incomplete' as const, reason: 'provider_hosted_search_unsupported', retryable: false } },
    { currentInput: { ...currentInput, hostSearchExecutable: false } },
    { currentInput: { ...currentInput, searchPermitted: false } },
    { currentInput: { ...currentInput, preference: 'provider' as const } },
    { currentInput: { ...currentInput, preference: 'off' as const } },
    { previousPlan: compileToolExecutionPlan({ ...currentInput, preference: 'provider' }) },
  ])('does not choose another search service when the attempt is outside the accepted fallback contract: %j', (changed) => {
    expect(planProviderHostedSearchUnsupportedFallback({ ...ready, ...changed })).toBeUndefined()
  })
})

describe('dispatch fingerprint content identity', () => {
  it('hashes all large content fields without a second byte admission limit', () => {
    const content = '中文😀'.repeat(350_000)
    const input = { content, rawUserContent: content }
    const first = fingerprintChatDispatchAdmission(input)
    expect(first.ok).toBe(true)
    expect(fingerprintChatDispatchAdmission({ rawUserContent: content, content })).toEqual(first)
    expect(fingerprintChatDispatchAdmission({ ...input, content: content + 'changed' })).not.toEqual(first)
    expect(fingerprintChatDispatchAdmission({ ...input, rawUserContent: content + 'changed' })).not.toEqual(first)
  })

  it('still rejects cycles, accessors, invalid Unicode and non-finite values', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const getter = vi.fn(() => 'should not run')
    const accessor = Object.defineProperty({}, 'content', { get: getter, enumerable: true })
    for (const value of [cyclic, accessor, { content: '\ud800' }, { content: Infinity }]) {
      expect(fingerprintChatDispatchAdmission(value)).toEqual({ ok: false, reasonCode: 'chat_dispatch_fingerprint_unsupported_value' })
    }
    expect(getter).not.toHaveBeenCalled()
  })

  it('hashes deeply nested (>32 levels) and high-node-count (>50,000 nodes) payloads cleanly', () => {
    let deep: Record<string, unknown> = { leaf: 'ok' }
    for (let depth = 0; depth < 48; depth += 1) {
      deep = { child: deep }
    }
    const manyNodes = Array.from({ length: 55_000 }, (_, index) => index)
    const result = fingerprintChatDispatchAdmission({ deep, manyNodes })
    expect(result.ok).toBe(true)
  })
})
