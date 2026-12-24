// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import http from 'node:http'
import {
  createHarnessCore,
  HarnessAbortError,
  type HarnessEvent,
  type HarnessFinalOutputContract,
  type HarnessModelMessage,
  type HarnessModelRequest,
  type HarnessToolCall,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE } from '@shared/providers/provider-context-window-error'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import type { ProviderConfig } from '../../ai/types'
import type { ProviderOAuthCredentials } from '../auth/provider-oauth'
import { createResponsesHarnessModelRequest } from '../openai-responses/harness-model'
import { connectLoopbackResponsesSocket } from '../openai-responses/test-support/loopback-responses-socket'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { approximateFullProviderRequestTokens } from '../protocol/provider-request-manifest'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import {
  ONE_PIXEL_PNG_BASE64,
  collectModelEvents,
  createTestHarnessModelRequest,
  createTestProviderConfig,
  createTestToolCall,
  textPart,
} from '../test-support'
import { createOpenAICodexHarnessModel } from './openai-codex-harness-model'
import { createOpenAICodexWireSessionHeaders } from './openai-codex-model-runtime'
import { createOpenAICodexReviewerHarnessModel } from './openai-codex-reviewer-harness-model'
import {
  codexTestConfig as CONFIG,
  codexTestCredentials,
  codexTestRequest as modelRequest,
  completedCodexResponse,
  createCodexResponsesFixture,
} from './test-support/codex-responses-fixture'

const endpoint = 'https://chatgpt.com/backend-api/codex'

function project(request: Readonly<HarnessModelRequest>, baseUrl = endpoint) {
  return createResponsesHarnessModelRequest({ ...CONFIG, baseUrl }, request)
}

function toolCall(id: string, name = 'read_record'): HarnessToolCall {
  return createTestToolCall(id, name, Object.freeze({ id: `${id}-record` }))
}

function nestedToolArguments(depth: number): JsonObject {
  let value: JsonObject = { leaf: true }
  for (let index = 0; index < depth; index += 1) value = { nested: value }
  return value
}

function toolResult(
  call: Readonly<HarnessToolCall>,
  resultText: string,
  status: 'completed' | 'failed' | 'cancelled' | 'indeterminate' = 'completed',
): HarnessModelMessage {
  return Object.freeze({
    role: 'tool' as const,
    content: Object.freeze(resultText ? [textPart(resultText)] : []),
    toolResult: Object.freeze({
      callId: call.id,
      toolName: call.name,
      status,
      isError: status !== 'completed',
    }),
  })
}

function subscriptionModel(config: ProviderConfig, reply: (step: number) => Record<string, unknown>) {
  return createCodexResponsesFixture({ config, reply: step => completedCodexResponse([reply(step)], `resp-${step}`) })
}

function structuredReply() {
  return { type: 'message', id: 'result', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: '{"answer":"observed","note":null}', annotations: [] }] }
}

describe('OpenAI Codex Responses request projection', () => {
  it('projects complete historical tool arguments beyond former local budgets', () => {
    const args = { nested: nestedToolArguments(200), value: 'x'.repeat(4 * 1024 * 1024 + 1), values: Array.from({ length: 262_143 }, () => 0) }
    const call: HarnessToolCall = { id: 'large-call|fc-large', name: 'read_record', arguments: args, argumentsJson: JSON.stringify(args) }
    const wire = project(modelRequest({ messages: [
      { role: 'assistant', content: [], toolCalls: [call] }, toolResult(call, 'ok'),
    ] }))
    const item = wire.input.find(entry => entry.type === 'function_call')
    expect(item).toMatchObject({ call_id: 'large-call', name: call.name, arguments: call.argumentsJson })
  })

  it.each([
    // One 32px patch vs the low-detail cap of 256 patches when dimensions are unknown.
    { source: { type: 'base64', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 }, tokens: 2 },
    { source: { type: 'url', mediaType: 'image/png', url: 'https://example.invalid/unknown.png' }, tokens: 308 },
  ] as const)('uses the selected GPT image policy for the final $source.type payload estimate', async ({ source, tokens }) => {
    const model = 'gpt-6.2-sol'
    const fixture = subscriptionModel({ ...CONFIG, model }, structuredReply)
    const request = modelRequest({ modelId: model, messages: [{ role: 'user', content: [{
      type: 'image', detail: 'low', source,
    }] }] })
    const observe = vi.fn()
    const unregister = observeProviderRequestManifests(request.cacheHint, observe)
    try {
      await collectModelEvents(fixture.model.stream(request))
      const body = project(request)
      expect(fixture.frames[0]).toMatchObject({ input: body.input })
      expect(observe.mock.calls[0]?.[0].promptTokenEstimate).toMatchObject({
        source: 'utf8_approximation',
        provenance: 'utf8_bytes_per_token_v1_provider_documented_image_rule',
        coverage: 'full_provider_visible_request',
        promptTokens: approximateFullProviderRequestTokens(body, () => ({
          tokens, source: 'provider_documented_rule', confidence: 'upper_bound',
        })).promptTokens,
        imageTokenEvidence: [{ source: 'provider_documented_rule', confidence: 'upper_bound' }],
      })
    } finally { unregister(); fixture.close() }
  })

  it('projects adjacent call-result transactions in call order with explicit empty-result markers', () => {
    const first = toolCall('call-first|fc-first')
    const second = toolCall('call-second', 'lookup_record')
    const projection = project(modelRequest({
      messages: Object.freeze([
        Object.freeze({ role: 'user' as const, content: Object.freeze([textPart('Inspect.')]) }),
        Object.freeze({
          role: 'assistant' as const,
          content: Object.freeze([textPart('Checking.')]),
          toolCalls: Object.freeze([first, second]),
        }),
        toolResult(second, '', 'failed'),
        toolResult(first, ''),
      ]),
    }))

    expect(projection.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Inspect.' }] },
      { role: 'assistant', content: 'Checking.' },
      { type: 'function_call', call_id: 'call-first', name: first.name, arguments: first.argumentsJson },
      { type: 'function_call', call_id: second.id, name: second.name, arguments: second.argumentsJson },
      { type: 'function_call_output', call_id: 'call-first', output: [{ type: 'input_text', text: '[Tool completed without output.]' }] },
      { type: 'function_call_output', call_id: second.id, output: [{ type: 'input_text', text: '[Tool ended with status: failed.]' }] },
    ])
  })

  it.each([
    { argumentsJson: '{"query":', status: 'failed' },
    { argumentsJson: '[1,2]', status: 'failed' },
    { argumentsJson: '', status: 'failed' },
    { argumentsJson: '{"query":', status: 'cancelled' },
    { argumentsJson: '[1,2]', status: 'indeterminate' },
  ] as const)('projects invalid cross-provider arguments $argumentsJson and their $status result while retaining a valid peer transaction', ({ argumentsJson, status }) => {
    const invalid: HarnessToolCall = { id: 'invalid-input', name: 'read_record', arguments: null, argumentsJson }
    const valid = toolCall('valid-input')
    const projection = project(modelRequest({ messages: [
      { role: 'user', content: [textPart('Read records.')] },
      { role: 'assistant', content: [], toolCalls: [invalid, valid] },
      toolResult(invalid, `Recorded ${status} result.`, status),
      toolResult(valid, 'Record contents.'),
    ] }))
    expect(projection.input).toEqual(expect.arrayContaining([
      { type: 'function_call', call_id: valid.id, name: valid.name, arguments: valid.argumentsJson },
      { type: 'function_call', call_id: invalid.id, name: invalid.name, arguments: argumentsJson },
      { type: 'function_call_output', call_id: valid.id, output: [{ type: 'input_text', text: 'Record contents.' }] },
      { type: 'function_call_output', call_id: invalid.id, output: [{ type: 'input_text', text: `Recorded ${status} result.` }] },
    ]))
  })

  it('rejects a completed result paired with invalid arguments', () => {
    const invalid: HarnessToolCall = { id: 'invalid-input', name: 'read_record', arguments: null, argumentsJson: '[1]' }
    expect(() => project(modelRequest({ messages: [
      { role: 'user', content: [textPart('Read records.')] },
      { role: 'assistant', content: [], toolCalls: [invalid] },
      toolResult(invalid, 'Claimed success.'),
    ] }))).toThrow(/invalid arguments cannot have a successful result/u)
  })

  it('projects a minimal admitted base64 image without changing its identity', () => {
    const projection = project(modelRequest({
      messages: Object.freeze([Object.freeze({
        role: 'user' as const,
        content: Object.freeze([Object.freeze({
          type: 'image' as const,
          source: Object.freeze({
            type: 'base64' as const,
            mediaType: 'image/png',
            data: ONE_PIXEL_PNG_BASE64,
          }),
        })]),
      })]),
    }))

    expect(projection.input).toEqual([{
      role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`, detail: 'original' }],
    }])
  })

  it.each([
    {
      name: 'a URL image source',
      image: {
        type: 'image' as const,
        source: {
          type: 'url' as const,
          url: 'https://example.test/pixel.png',
          mediaType: 'image/png',
        },
      },
    },
    {
      name: 'bytes that do not match their declared media type',
      image: {
        type: 'image' as const,
        source: {
          type: 'base64' as const,
          mediaType: 'image/jpeg',
          data: ONE_PIXEL_PNG_BASE64,
        },
      },
    },
    {
      name: 'an unsupported low image detail request',
      image: {
        type: 'image' as const,
        detail: 'low' as const,
        source: {
          type: 'base64' as const,
          mediaType: 'image/png',
          data: ONE_PIXEL_PNG_BASE64,
        },
      },
    },
  ])('rejects $name on the legacy subscription model', ({ image }) => {
    expect(() => project(modelRequest({ messages: [{ role: 'user', content: [image] }] }))).toThrow()
  })

  it.each([
    ['read_record', 'original'], ['observe', 'auto'], ['act', 'auto'],
  ] as const)('preserves the subscription desktop budget separately from uploads for %s', (toolName, detail) => {
    const call = toolCall('observation', toolName)
    const projected = project(modelRequest({
      messages: Object.freeze([
        Object.freeze({
          role: 'user' as const,
          content: Object.freeze([textPart('Inspect Edge window')]),
        }),
        Object.freeze({
          role: 'assistant' as const,
          content: Object.freeze([]),
          toolCalls: Object.freeze([call]),
        }),
        Object.freeze({
          role: 'tool' as const,
          toolResult: Object.freeze({
            callId: call.id,
            toolName: call.name,
            status: 'completed' as const,
            isError: false,
          }),
          content: Object.freeze([
            textPart('{"ok":true}'),
            Object.freeze({
              type: 'image' as const,
              detail: 'high' as const,
              source: Object.freeze({
                type: 'base64' as const,
                mediaType: 'image/png',
                data: ONE_PIXEL_PNG_BASE64,
              }),
            }),
          ]),
        }),
      ]),
    }))

    expect(projected.input[2]).toEqual({
      type: 'function_call_output', call_id: call.id, output: [
        { type: 'input_text', text: '{"ok":true}' },
        { type: 'input_image', image_url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`, detail },
      ],
    })
  })

  it.each(['gpt-5.4', 'gpt-5.5', 'gpt-5.6-sol', 'gpt-6.2-sol', 'gpt-daybreak', 'codex-auto-review'])('uses original detail for repeated %s images', modelId => {
    const source = { type: 'base64' as const, mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 }
    const wire = project(modelRequest({
      modelId, messages: [{ role: 'user', content: [{ type: 'image', source, detail: 'high' }] }],
      context: [{ id: 'map', content: [{ type: 'image', source, detail: 'original' }] }],
    }))
    expect(wire.input).toMatchObject([
      { content: expect.arrayContaining([expect.objectContaining({ type: 'input_image', detail: 'original' })]) },
      { content: expect.arrayContaining([expect.objectContaining({ type: 'input_image', detail: 'original' })]) },
    ])
  })

  it('keeps the auto-only restriction on older subscription models and unknown proxies', () => {
    const image = { type: 'image' as const, detail: 'high' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 } }
    const messages = [{ role: 'user' as const, content: [image] }]
    expect(() => project(modelRequest({ modelId: 'gpt-4o', messages }))).toThrow(/image detail/u)
    expect(() => project(modelRequest({ messages }), 'https://custom.example/codex')).toThrow(/image detail/u)
  })
})

describe('Codex Responses WebSocket sampling', () => {
  const taskOutput: HarnessFinalOutputContract = {
    name: 'agent_task_output', toolMode: 'available',
    jsonSchema: {
      type: 'object', properties: { answer: { type: 'string' }, note: { type: 'string' } },
      required: ['answer'], additionalProperties: false,
    },
  }

  it('runs an ordinary subscription subtask with its tools, then returns the schema-validated final output', async () => {
    const modelId = 'gpt-6.2-sol'
    const fixture = subscriptionModel({ ...CONFIG, model: modelId }, step => step === 1 ? {
      type: 'function_call', id: 'fc-inspect', call_id: 'call-inspect', name: 'inspect', arguments: '{}', status: 'completed',
    } : structuredReply())
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [textPart('checked')] }))
    const core = createHarnessCore({ model: fixture.model, tools: [{ name: 'inspect', inputSchema: { type: 'object', properties: {} }, execute }] })
    try {
      const events = []
      for await (const e of core.runTurn({ sessionId: 'structured-subtask', modelId, message: [textPart('Investigate.')], finalOutput: taskOutput })) events.push(e)
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(events.filter(e => e.type === 'final_output')).toEqual([expect.objectContaining({
        output: expect.objectContaining({ value: { answer: 'observed' } }),
      })])
      expect(execute).toHaveBeenCalledOnce()
      expect(fixture.frames).toHaveLength(2)
      for (const frame of fixture.frames) {
        expect(frame).toMatchObject({
          tools: [{ type: 'function', name: 'inspect', strict: false }],
          text: { format: { type: 'json_schema', name: 'agent_task_output', strict: true,
            schema: { required: ['answer', 'note'], additionalProperties: false } } },
        })
      }
      expect(fixture.frames[1]).toMatchObject({
        previous_response_id: 'resp-1', input: [{ type: 'function_call_output', call_id: 'call-inspect',
          output: [{ type: 'input_text', text: 'checked' }] }],
      })
    } finally { fixture.close() }
  })

  it('takes the modern structured route with portable history when only legacy continuation exists', async () => {
    const modelId = 'openai-codex/gpt-6.2-sol'
    const priorCall = toolCall('legacy-call|legacy-item')
    const fixture = subscriptionModel({ ...CONFIG, model: modelId, finalOutputJsonSchemaCapabilityOverride: true }, structuredReply)
    try {
      const events = await collectModelEvents(fixture.model.stream(modelRequest({
        modelId, finalOutput: taskOutput,
        messages: [
          { role: 'assistant', content: [textPart('Prior answer.')], toolCalls: [priorCall], providerContinuation: {
            schemaVersion: 1, provider: 'openai-codex', protocol: 'openai-codex-responses', modelId: 'gpt-6.2-sol',
            data: { opaque: 'legacy-only-state' },
          } },
          toolResult(priorCall, 'Prior result.'),
          { role: 'user', content: [textPart('Finish.')] },
        ],
      })))
      expect(fixture.model.capabilities?.finalOutputJsonSchema).toBe(true)
      expect(events).toContainEqual({ type: 'final_output', value: { answer: 'observed' } })
      expect(fixture.frames).toHaveLength(1)
      expect(fixture.frames[0]!.input).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'function_call', call_id: 'legacy-call', name: priorCall.name }),
        expect.objectContaining({ type: 'function_call_output', call_id: 'legacy-call',
          output: [{ type: 'input_text', text: 'Prior result.' }] }),
      ]))
      const input = JSON.stringify(fixture.frames[0]!.input)
      expect(input).toContain('Prior answer.')
      expect(input).not.toContain('legacy-only-state')
    } finally { fixture.close() }
  })

  it('uses the default subscription model and rejects a schema mismatch without exposing tools on a final-only turn', async () => {
    const fixture = subscriptionModel({ ...CONFIG, model: undefined }, () => ({
      ...structuredReply(), content: [{ type: 'output_text', text: '{"answer":123,"note":null}', annotations: [] }],
    }))
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [] }))
    const core = createHarnessCore({
      model: fixture.model, config: { retry: { maxAttempts: 1 } },
      tools: [{ name: 'inspect', inputSchema: { type: 'object', properties: {} }, execute }],
    })
    try {
      const events = []
      for await (const e of core.runTurn({ sessionId: 'default-final-only', message: [textPart('Finish.')],
        finalOutput: { name: taskOutput.name, jsonSchema: taskOutput.jsonSchema } })) events.push(e)
      expect(fixture.model.capabilities?.finalOutputJsonSchema).toBe(true)
      expect(fixture.frames).toHaveLength(1)
      expect(fixture.frames[0]).toMatchObject({ text: { format: { type: 'json_schema', strict: true } } })
      expect(fixture.frames[0]).not.toHaveProperty('tools')
      expect(execute).not.toHaveBeenCalled()
      expect(events.some(e => e.type === 'final_output')).toBe(false)
      expect(events.at(-1)?.type).toBe('turn_failed')
    } finally { fixture.close() }
  })

  it('advertises structured and asynchronous tools only on supported model routes', async () => {
    const disabled = subscriptionModel({ ...CONFIG, model: 'gpt-6.2-sol', finalOutputJsonSchemaCapabilityOverride: false }, structuredReply)
    const old = subscriptionModel({ ...CONFIG, finalOutputJsonSchemaCapabilityOverride: true }, structuredReply)
    try {
      for (const [fixture, modelId] of [[disabled, 'gpt-6.2-sol'], [old, CONFIG.model!]] as const) {
        expect(fixture.model.capabilities.toolCalls).toBe(true)
        expect(fixture.model.capabilities.finalOutputJsonSchema).not.toBe(true)
        expect(Boolean(fixture.model.capabilities.asyncToolCalls)).toBe(fixture === disabled)
        const events = await collectModelEvents(fixture.model.stream(modelRequest({ modelId, finalOutput: taskOutput })))
        expect(events).toContainEqual(expect.objectContaining({ type: 'error' }))
        expect(fixture.frames).toHaveLength(0)
        expect(fixture.resolveCredentials).not.toHaveBeenCalled()
      }
    } finally { disabled.close(); old.close() }
  })

  it('delivers a large batch of deep tool arguments and replays all paired results', async () => {
    const args = nestedToolArguments(200)
    const output = Array.from({ length: 65 }, (_, i) => ({
      type: 'function_call', id: `item-${i}`, call_id: `call-${i}`, name: 'read_record',
      arguments: JSON.stringify({ index: i, args }), status: 'completed',
    }))
    const fixture = createCodexResponsesFixture({ reply: () => completedCodexResponse(output) })
    try {
      const events = await collectModelEvents(fixture.model.stream(modelRequest()))
      expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'tool_calls' })
      const calls = events.filter(entry => entry.type === 'tool_call').map(entry => entry.call)
      expect(calls).toHaveLength(output.length)
      expect(calls[0]?.arguments).toEqual({ index: 0, args })
      const continuation = events.find(entry => entry.type === 'provider_continuation')
      expect(continuation?.continuation.protocol).toBe('openai-responses')
      const request = modelRequest({ messages: [modelRequest().messages[0]!,
        { role: 'assistant', content: [], toolCalls: calls, providerContinuation: continuation!.continuation },
        ...calls.map(call => toolResult(call, `result-${call.id}`)),
      ] })
      for (const url of [endpoint, 'https://other.example/codex']) {
        const history = project(request, url).input
        expect(history.filter(item => item.type === 'function_call')).toHaveLength(65)
        expect(history.filter(item => item.type === 'function_call_output')).toHaveLength(65)
      }
    } finally { fixture.close() }
  })

  it.each([
    ['unknown custom model', {}, true],
    ['a text-only model', { visionCapabilityOverride: 'unsupported' }, false],
    ['a MIME type outside the override', { visionCapabilityOverride: 'supported', visionMediaTypesOverride: ['image/jpeg'] }, false],
  ] as const)('honors the captured image boundary for %s', async (_label, overrides, admit) => {
    const fixture = subscriptionModel({ ...CONFIG, ...overrides, baseUrl: 'https://custom.example/codex' }, structuredReply)
    const content = [{ type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 } }]
    try {
      const events = await collectModelEvents(fixture.model.stream(modelRequest({ messages: [{ role: 'user', content }] })))
      if (admit) {
        expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
        expect(fixture.frames[0]).toMatchObject({ input: [{ role: 'user', content: [{
          type: 'input_image', image_url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`, detail: 'auto',
        }] }] })
      } else {
        expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
        expect(fixture.resolveCredentials).not.toHaveBeenCalled()
        expect(fixture.frames).toHaveLength(0)
      }
    } finally { fixture.close() }
  })

  it('separates hashed wire session affinity from prefix cache keys, with independent socket lifetimes per factory', async () => {
    const first = subscriptionModel(CONFIG, structuredReply)
    const second = subscriptionModel({ ...CONFIG, maxTokens: undefined }, structuredReply)
    try {
      for (const [fixture, turn, key] of [[first, 'a', 'cache-a'], [first, 'b', 'cache-b'], [second, 'a', 'cache-a']] as const) {
        const request = modelRequest({ turnId: turn, cacheHint: { key, stablePrefixMessageCount: 0 },
          maxOutputTokens: fixture === first ? 512 : undefined })
        expect((await collectModelEvents(fixture.model.stream(request))).at(-1)).toMatchObject({ type: 'done' })
        expect(fixture.frames.at(-1)).toMatchObject({ prompt_cache_key: key, model: CONFIG.model, store: false })
        if (fixture === first) expect(fixture.frames.at(-1)?.max_output_tokens).toBe(512)
        else expect(fixture.frames.at(-1)).not.toHaveProperty('max_output_tokens')
      }
      const headers = first.connections[0]!.headers
      expect(first.connections).toHaveLength(1)
      expect(headers.get('authorization')).toBe('Bearer access-token')
      expect(headers.get('session-id')).toMatch(/^hbs-codex-v2-[0-9a-f]+$/u)
      expect(headers.get('session-id')).toBe(headers.get('x-client-request-id'))
      expect(headers.get('session-id')).toBe(second.connections[0]!.headers.get('session-id'))
      expect(headers.get('originator')).toBe('hongbaoshu')
      expect(first.unregister).toHaveBeenCalledTimes(2)
      first.close()
      expect(first.connections[0]?.close).toHaveBeenCalled()
      expect(second.connections[0]?.close).not.toHaveBeenCalled()
    } finally { first.close(); second.close() }
  })

  it('reports the served model and actual terminal token counts while binding replay to the requested model', async () => {
    const output = [structuredReply()]
    const fixture = createCodexResponsesFixture({ reply: () => [{
      type: 'response.completed',
      response: { id: 'response-served', model: 'gpt-5.5-2026-08-01', status: 'completed', output,
        usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20, input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 } } },
    }] })
    try {
      const events = await collectModelEvents(fixture.model.stream(modelRequest()))
      expect(events).toContainEqual(expect.objectContaining({
        type: 'metadata', metadata: expect.objectContaining({ providerRequestId: 'response-served', model: 'gpt-5.5-2026-08-01' }),
      }))
      expect(events.filter(event => event.type === 'usage')).toEqual([{
        type: 'usage', final: true, usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20, cachedInputTokens: 3, cacheWriteInputTokens: 2 },
      }])
      expect(events).toContainEqual(expect.objectContaining({
        type: 'provider_continuation', continuation: expect.objectContaining({ modelId: 'gpt-5.5' }),
      }))
    } finally { fixture.close() }
  })

  it.each(['gpt-5.5', 'gpt-6.2-sol'])('redacts echoed credentials in %s upstream diagnostics and retains routing evidence', async model => {
    const diagnostic = 'Please retry: Bearer opaque.value, sk-testsecret1, https://example.test?token=private; '
      + 'access-token refresh-token test-api-key test-auth-token'
    const fixture = createCodexResponsesFixture({
      config: { ...CONFIG, model, apiKey: 'test-api-key', authToken: 'test-auth-token' },
      reply: () => [{
        type: 'response.failed',
        response: { id: 'r1', status: 'failed', error: {
          code: 'server_is_overloaded', message: diagnostic, param: 'test-api-key',
        } },
      }],
    })
    try {
      const events = await collectModelEvents(fixture.model.stream(modelRequest({ modelId: model })))
      const failure = events.find(event => event.type === 'error')
      expect(failure).toMatchObject({ type: 'error', retryable: true, message: expect.stringContaining('Please retry') })
      expect(readProviderRequestFailure(failure!)).toMatchObject({ status: 503 })
      for (const secret of ['opaque.value', 'sk-testsecret1', 'private', 'access-token', 'refresh-token', 'test-api-key', 'test-auth-token']) {
        expect(JSON.stringify(events)).not.toContain(secret)
      }
    } finally { fixture.close() }
  })

  it('scopes wire cache affinity to the durable lineage, credential and normalized endpoint', () => {
    const root = { sessionId: 'root', affinitySessionId: 'root', credentialId: 'cred-a', baseUrl: 'https://test.invalid/backend-api' }
    const rootHeaders = createOpenAICodexWireSessionHeaders(root)
    const child = createOpenAICodexWireSessionHeaders({ ...root, sessionId: 'child', baseUrl: root.baseUrl + '/codex/responses' })
    expect(child['session-id']).toBe(rootHeaders['session-id'])
    expect(child['thread-id']).not.toBe(rootHeaders['x-client-request-id'])
    for (const change of [{ affinitySessionId: 'other-root' }, { credentialId: 'cred-b' }, { baseUrl: 'https://elsewhere.invalid' }]) {
      expect(createOpenAICodexWireSessionHeaders({ ...root, ...change })['session-id']).not.toBe(rootHeaders['session-id'])
    }
  })
})

describe('Codex subscription sampling over Responses WebSocket', () => {
  type Frame = Record<string, unknown>
  const created = { type: 'response.created', response: { id: 'resp-sampling', status: 'in_progress', output: [] } }
  const message = (text: string) => ({ type: 'message', id: 'msg', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] })
  const reasoningItem = (text: string, id = 'rs') => ({ type: 'reasoning', id, summary: [{ type: 'summary_text', text }] })
  const reasoningDelta = (delta: string, itemId = 'rs') => ({ type: 'response.reasoning_summary_text.delta', item_id: itemId, summary_index: 0, delta })
  const textDelta = (delta: string) => ({ type: 'response.output_text.delta', item_id: 'msg', delta })
  const tool = (args: string) => ({ type: 'function_call', id: 'fc', call_id: 'call', name: 'read_record', arguments: args, status: 'completed' })
  const completed = (output: Frame[], extra: Frame = {}) => ({
    type: 'response.completed', response: { id: 'resp-sampling', status: 'completed', output, ...extra },
  })
  const incomplete = (output: Frame[]) => ({
    type: 'response.incomplete', response: { id: 'resp-sampling', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output },
  })
  const failed = (error: Frame, usage?: Frame) => ({
    type: 'response.failed', response: { id: 'resp-sampling', status: 'failed', output: [], error, usage },
  })

  const disposals: Array<() => void> = []

  function setup(events: Frame[], options: { closeAfterReply?: boolean; modelId?: string; responseId?: string } = {}) {
    const fixture = createCodexResponsesFixture({
      config: { ...CONFIG, model: options.modelId ?? CONFIG.model },
      closeAfterReply: options.closeAfterReply,
      reply: () => [{ ...created, response: { ...created.response, id: options.responseId ?? created.response.id } }, ...events],
    })
    disposals.push(fixture.close)
    const sample = (overrides: Partial<HarnessModelRequest> = {}) => collectModelEvents(fixture.model.stream(modelRequest({
      modelId: options.modelId ?? CONFIG.model, ...overrides,
    })))
    return { ...fixture, sample }
  }

  function continuationFixture(transport: 'websocket' | 'http', reply: (step: number) => Frame[], modelId = CONFIG.model) {
    const config = { ...CONFIG, model: modelId }
    if (transport === 'websocket') {
      const fixture = createCodexResponsesFixture({ config, reply })
      disposals.push(fixture.close)
      return fixture
    }
    const frames: Frame[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      frames.push(JSON.parse(String(init?.body)) as Frame)
      return new Response(reply(frames.length).map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } })
    }
    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ ...config, providerFetch }),
      resolveCredentials: async () => codexTestCredentials,
      registerAbortController: () => () => {},
      connectResponsesSocket: (_url, _headers, observer) => {
        queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
        return { readyState: 3, send: vi.fn(), close: vi.fn() }
      },
    })
    disposals.push(model.close)
    return { model, frames }
  }

  afterEach(() => { while (disposals.length) disposals.pop()!() })

  it.each(['websocket', 'http'] as const)('rejects foreign terminals before dispatch or continuation over %s', async transport => {
    const { model, frames } = continuationFixture(transport, step => step === 1 ? [
      created, { type: 'response.output_item.done', output_index: 0, item: tool('{}') },
      completed([message('Foreign')], { id: 'other' }),
    ] : [completed([message('Recovered')])])
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('result')] }))
    const core = createHarnessCore({ model, tools: [{ name: 'read_record', inputSchema: { type: 'object', properties: {} }, execute }] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'id-test', message: [textPart('Read')] })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'response_id_mismatch', retryable: false })
    expect(execute).not.toHaveBeenCalled()
    expect(frames).toHaveLength(1)
    expect(model.hasSession('id-test')).toBe(false)
  })

  it.each(['websocket', 'http'] as const)('keeps compact output items in the transcript and next request over %s', async transport => {
    const parts = ['Hello', 'World'].map((text, i) => ({
      type: 'message', role: 'assistant', ...(i === 0 ? { phase: 'commentary' } : {}),
      content: [{ type: 'output_text', text }],
    }))
    const { model, frames } = continuationFixture(transport, step => step === 1 ? [
      ...parts.map(item => ({ type: 'response.output_item.done', item })),
      { type: 'response.completed', response: { id: 'compact' } },
    ] : [completed([message('Next.')])])
    const core = createHarnessCore({ model })
    const sessionId = 'compact-transcript'
    for (const prompt of ['Start.', 'Continue.']) {
      const events: HarnessEvent[] = []
      for await (const event of core.runTurn({ sessionId, message: [textPart(prompt)] })) events.push(event)
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      if (prompt === 'Start.') {
        expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('HelloWorld')
        const saved = (await core.getSession(sessionId))?.messages.at(-1)
        expect(saved?.content).toEqual([textPart('HelloWorld')])
        expect(saved?.providerContinuation?.data.outputItems).toEqual(parts)
      }
    }
    expect(frames).toHaveLength(2)
    if (transport === 'websocket') expect(frames[1]?.previous_response_id).toBe('compact')
    else {
      const body = JSON.stringify(frames[1]?.input)
      expect(body).toContain('Hello')
      expect(body).toContain('World')
    }
  })

  it.each([
    ['websocket', 'compact'], ['http', 'compact'], ['websocket', 'mixed'], ['http', 'mixed'],
  ] as const)('pairs parallel calls over %s with %s indexes and replays their results', async (transport, shape) => {
    const compact = (id: string, index: number) => ({ ...tool(JSON.stringify({ index })), id: 'item-' + id, call_id: id })
    const first = compact('first', 1)
    const second = compact('second', 2)
    const firstPosition = shape === 'mixed' ? { output_index: 4 } : {}
    const secondPosition = shape === 'mixed' ? { output_index: 8 } : {}
    const { model, frames } = continuationFixture(transport, step => step === 1 ? [
      { type: 'response.output_item.added', ...firstPosition, item: { ...first, status: 'in_progress', arguments: '' } },
      { type: 'response.output_item.added', item: { ...second, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', ...secondPosition, item_id: second.id, delta: second.arguments },
      { type: 'response.output_item.done', ...secondPosition, item: second },
      { type: 'response.output_item.done', item: first },
      { type: 'response.completed', response: { id: 'compact-tools' } },
    ] : [completed([message('Finished.')])], 'gpt-6-sol')
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const core = createHarnessCore({ model, tools: [{ name: 'read_record',
      inputSchema: { type: 'object', properties: { index: { type: 'integer' } } }, execute }] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'compact-tools', message: [textPart('Read both.')] })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(events.filter(e => e.type === 'tool_call').map(e => [e.call.id, e.call.arguments])).toEqual([
      ['first', { index: 1 }], ['second', { index: 2 }],
    ])
    expect(execute).toHaveBeenCalledTimes(2)
    expect(frames[1]?.input).toEqual(expect.arrayContaining(['first', 'second'].map(call_id =>
      expect.objectContaining({ type: 'function_call_output', call_id }))))
  })

  it.each([false, true])('maps enabled=%s reasoning without exposing disabled reasoning', async enabled => {
    const fixture = setup([reasoningDelta('private-'), completed([reasoningItem('private-final'), message('answer')])])
    const events = await fixture.sample({ reasoning: { enabled, effort: enabled ? 'max' : 'none', summary: enabled ? 'auto' : 'none' } })
    expect(fixture.frames[0]?.reasoning).toEqual(enabled ? { effort: 'max', summary: 'detailed' } : { effort: 'none' })
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta)).toEqual(enabled ? ['private-', 'final'] : [])
    expect(events.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', delta: 'answer' }])
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it.each(['concise', 'detailed'] as const)('passes explicit %s reasoning summary through Codex subscription requests', async summary => {
    const fixture = setup([reasoningDelta('step-'), completed([reasoningItem('step-done'), message('answer')])])
    const events = await fixture.sample({ reasoning: { enabled: true, effort: 'high', summary } })
    expect(fixture.frames[0]?.reasoning).toEqual({ effort: 'high', summary })
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta)).toEqual(['step-', 'done'])
  })

  it.each([
    { enabled: true, effort: 'high', summary: 'auto', budgetTokens: 8192 },
    { enabled: true, effort: 'ultra', summary: 'auto' },
    { enabled: true, effort: 'high', summary: 'brief' },
  ])('rejects unsupported reasoning options before credential resolution (%j)', async reasoning => {
    const fixture = setup([])
    expect(await fixture.sample({ reasoning: reasoning as HarnessModelRequest['reasoning'] })).toEqual([{
      type: 'error', code: 'openai_codex_harness_request_invalid', message: expect.stringMatching(/reasoning/iu), retryable: false,
    }])
    expect(fixture.resolveCredentials).not.toHaveBeenCalled()
    expect(fixture.connections).toHaveLength(0)
  })

  it('reconciles partial text and reasoning and emits the canonical call, native usage, continuation and manifest', async () => {
    const cacheHint = modelRequest().cacheHint
    const observed = vi.fn()
    disposals.push(observeProviderRequestManifests(cacheHint, observed))
    const fixture = setup([textDelta('Check'), reasoningDelta('Need '), completed([
      message('Checking.'), reasoningItem('Need data.'), tool('{"a":1,"z":2}'),
    ], { usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 } })])
    const events = await fixture.sample({ cacheHint, reasoning: { enabled: true, effort: 'high', summary: 'none' } })
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta)).toEqual(['Check', 'ing.'])
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta)).toEqual(['Need ', 'data.'])
    expect(events.filter(e => e.type === 'tool_call_delta').map(e => e.argumentsDelta).join('')).toBe('{"a":1,"z":2}')
    expect(events.filter(e => e.type === 'tool_call')).toEqual([{
      type: 'tool_call', call: { id: 'call', name: 'read_record', arguments: { z: 2, a: 1 }, argumentsJson: '{"a":1,"z":2}' },
    }])
    expect(events.filter(e => e.type === 'usage')).toEqual([{ type: 'usage', final: true, usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 } }])
    expect(events).toContainEqual(expect.objectContaining({ type: 'provider_continuation' }))
    expect(events).toContainEqual({ type: 'metadata', metadata: expect.objectContaining({ providerRequestId: 'resp-sampling', finishReason: 'tool_calls' }) })
    expect(observed).toHaveBeenCalledOnce()
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it('reconciles separate summary blocks and a trailing paragraph separator before emitting a tool call', async () => {
    const first = 'Inspect the source.\n\nKeep its styles.'
    const fixture = setup([reasoningDelta(first + '\n\n'), textDelta('Updating.'), reasoningDelta('Check ', 'rs-2'),
      completed([reasoningItem(first), message('Updating.'), reasoningItem('Check the result.', 'rs-2'), tool('{"path":"sample.docx"}')])])
    const events = await fixture.sample()
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta)).toEqual([first + '\n\n', 'Check ', 'the result.'])
    expect(events.filter(e => e.type === 'tool_call')).toEqual([{
      type: 'tool_call', call: { id: 'call', name: 'read_record', arguments: { path: 'sample.docx' }, argumentsJson: '{"path":"sample.docx"}' },
    }])
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it.each(['item', 'response'])('uses exact raw %s arguments for a rejected tool call', async source => {
    const item = tool('[1]')
    const fixture = setup(source === 'item'
      ? [{ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: 'resp-sampling', status: 'completed' } }]
      : [completed([item])])
    const events = await fixture.sample()
    expect(events.find(e => e.type === 'tool_call')).toMatchObject({ call: { id: 'call', arguments: null, argumentsJson: '[1]' } })
    expect(events.filter(e => e.type === 'tool_call_delta').map(e => e.argumentsDelta).join('')).toBe('[1]')
    expect(JSON.stringify(events.find(e => e.type === 'provider_continuation'))).toContain('[1]')
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it.each(['missing', 'different-name', 'different-item'])('withholds unresolved or contradictory function evidence (%s)', async mode => {
    const item = tool('[1]')
    const last = mode === 'missing' ? [] : [{ ...item, ...(mode === 'different-name' ? { name: 'other' } : { id: 'other' }) }]
    const events = await setup([{ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } }, completed(last)]).sample()
    expect(events.at(-1)).toMatchObject({
      type: 'error', code: mode === 'missing' ? 'response_tool_call_incomplete' : 'response_tool_call_reconciliation_failed',
    })
    expect(events.some(e => e.type === 'tool_call')).toBe(false)
  })

  it.each([
    ['changed reasoning', [reasoningDelta('Original.\n\n'), completed([reasoningItem('Different.')])], 'response_output_reconciliation_failed'],
    ['missing reasoning', [reasoningDelta('Original.'), completed([message('Answer.')])], 'response_output_reconciliation_failed'],
    ['changed text', [textDelta('left'), completed([message('right')])], 'response_output_reconciliation_failed'],
    ['missing text', [textDelta('left'), completed([])], 'response_output_reconciliation_failed'],
    ['missing wire call identity', [completed([{ ...tool('{}'), call_id: '' }])], 'openai_codex_harness_tool_call_invalid'],
  ] as const)('fails closed on %s', async (_label, frames, code) => {
    const events = await setup([...frames]).sample()
    expect(events.at(-1)).toMatchObject({ type: 'error', code })
    expect(events.some(e => e.type === 'done')).toBe(false)
  })

  it('fails on EOF before terminal confirmation', async () => {
    const events = await setup([], { closeAfterReply: true }).sample()
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'openai_websocket_delivery_unknown' })
    expect(events.some(e => e.type === 'done')).toBe(false)
  })

  it('retains partial text without replaying a length-limited response as a complete turn', async () => {
    const events = await setup([incomplete([message('Partial')])]).sample()
    expect(events).toContainEqual({ type: 'text_delta', delta: 'Partial' })
    expect(events.some(e => e.type === 'provider_continuation')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'incomplete', outcome: { reason: 'max_tokens' } })
  })

  it('clears safety buffering before content and withholds all length-limited tool calls', async () => {
    const events = await setup([{ type: 'safety_buffering' }, incomplete([tool('{}')])]).sample()
    expect(events.filter(e => e.type === 'metadata' && 'providerSafetyBuffering' in e.metadata)).toEqual([true, null]
      .map(value => ({ type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: value } })))
    expect(events.some(e => e.type === 'tool_call')).toBe(false)
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_call_delta', callId: 'call' }))
    expect(events.at(-1)).toMatchObject({ type: 'done', outcome: { reason: 'max_tokens', retryable: true } })
  })

  it.each([undefined, { input_tokens_details: { cached_tokens: -1 } }, {}])('publishes no invented usage (%j)', async usage => {
    const id = 'response-'.repeat(100)
    const events = await setup([completed([message('answer')], { usage, id, model: 42 })], { responseId: id }).sample()
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    expect(events).toContainEqual({ type: 'text_delta', delta: 'answer' })
    expect(events.some(e => e.type === 'error' || e.type === 'usage')).toBe(false)
    expect(events.find(e => e.type === 'metadata')).toMatchObject({ metadata: { providerRequestId: id } })
  })

  it('maps a confirmed context overflow without exposing provider text', async () => {
    const secret = 'Your input exceeds the context window of this model.'
    const events = await setup([failed({ code: 'context_length_exceeded', message: secret })]).sample()
    expect(events).toEqual([{ type: 'error', code: 'openai_codex_context_window_exceeded', message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
      retryable: false, failure: { kind: 'context_window_exceeded' } }])
    expect(JSON.stringify(events)).not.toContain(secret)
  })

  it('rejects an already-aborted request before resolving credentials or opening a socket', async () => {
    const fixture = setup([])
    await expect(fixture.sample({ signal: AbortSignal.abort('cancelled') })).rejects.toBeInstanceOf(HarnessAbortError)
    expect(fixture.resolveCredentials).not.toHaveBeenCalled()
    expect(fixture.connections).toHaveLength(0)
  })

  it('aborts during credential resolution without opening a socket', async () => {
    const fixture = setup([])
    let ready!: () => void
    fixture.resolveCredentials.mockReturnValueOnce(new Promise(resolve => { ready = () => resolve(codexTestCredentials) }))
    const controller = new AbortController()
    const result = fixture.sample({ signal: controller.signal })
    await vi.waitFor(() => expect(fixture.resolveCredentials).toHaveBeenCalledOnce())
    controller.abort('cancelled')
    ready()
    await expect(result).rejects.toBeInstanceOf(HarnessAbortError)
    expect(fixture.connections).toHaveLength(0)
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it('relays an in-flight abort and unregisters the provider controller', async () => {
    const fixture = setup([])
    const controller = new AbortController()
    const result = fixture.sample({ signal: controller.signal })
    await vi.waitFor(() => expect(fixture.frames).toHaveLength(1))
    controller.abort('cancelled')
    await expect(result).rejects.toBeInstanceOf(HarnessAbortError)
    expect(fixture.registerAbortController).toHaveBeenCalledWith('session-1', expect.any(AbortController))
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it('uses low effort on mandatory-reasoning Codex models when reasoning is disabled', async () => {
    const fixture = setup([completed([message('ok')])], { modelId: 'gpt-6.2-sol' })
    const events = await fixture.sample({ reasoning: { enabled: false, effort: 'none', summary: 'none' } })
    expect(fixture.frames).toHaveLength(1)
    expect(fixture.frames[0]?.reasoning).toMatchObject({ effort: 'low' })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it.each([
    ['server_is_overloaded', 'Our servers are currently overloaded. Please try again later.'],
    ['policy_capacity_unavailable', 'Selected model is at capacity. Please try a different model.'],
    [undefined, 'Selected model is at capacity. Please try a different model.'],
  ])('marks an overloaded subscription response as retryable (%s)', async (code, errorMessage) => {
    const events = await setup([failed({ code, message: errorMessage })]).sample()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'openai_codex_http_503', retryable: true, message: expect.stringContaining(errorMessage!) })])
  })

  it('emits actual terminal counters once before the failed result', async () => {
    const usage = { input_tokens: 4000, output_tokens: 100, total_tokens: 4100, input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 500 } }
    const events = await setup([failed({ code: 'server_error', message: 'Failed after sampling' }, usage)]).sample()
    expect(events).toEqual([
      { type: 'usage', final: true, usage: { inputTokens: 4000, cachedInputTokens: 2000, cacheWriteInputTokens: 500, outputTokens: 100, totalTokens: 4100 } },
      expect.objectContaining({ type: 'error' }),
    ])
  })

  it.each(['websocket', 'http'] as const)('completes ordinary subscription replies with minimal response.completed frames over %s', async transport => {
    const streamFrames: Frame[] = [
      { type: 'response.created', response: { id: 'resp-minimal' } },
      textDelta('Minimal '),
      textDelta('reply.'),
      { type: 'response.output_text.done', item_id: 'msg', text: 'Minimal reply.' },
      { type: 'response.output_item.done', output_index: 0, item: message('Minimal reply.') },
      { type: 'response.completed', response: { id: 'resp-minimal', usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } } },
    ]
    let events
    if (transport === 'websocket') {
      const fixture = createCodexResponsesFixture({ reply: () => streamFrames })
      disposals.push(fixture.close)
      events = await collectModelEvents(fixture.model.stream(modelRequest()))
    } else {
      const sseBody = streamFrames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
      const post = vi.fn<typeof fetch>(async () => new Response(sseBody, { headers: { 'content-type': 'text/event-stream' } }))
      const model = createOpenAICodexHarnessModel({
        getConfig: () => ({ ...CONFIG, providerFetch: post }),
        resolveCredentials: async () => codexTestCredentials,
        registerAbortController: () => () => {},
        connectResponsesSocket: (_url, _headers, observer) => {
          queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
          return { readyState: 3, send: vi.fn(), close: vi.fn() }
        },
      })
      disposals.push(model.close)
      events = await collectModelEvents(model.stream(modelRequest()))
      expect(post).toHaveBeenCalledOnce()
    }
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('Minimal reply.')
    expect(events).toContainEqual({ type: 'usage', final: true, usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } })
    expect(events).toContainEqual(expect.objectContaining({
      type: 'metadata', metadata: expect.objectContaining({ providerRequestId: 'resp-minimal', finishReason: 'stop' }),
    }))
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it.each([
    ['missing response id', { usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } }],
    ['blank response id', { id: '   ', usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } }],
    ['non-string response id', { id: 123 }],
    ['contradictory failed status', { id: 'resp-bad', status: 'failed' }],
    ['contradictory incomplete status', { id: 'resp-bad', status: 'incomplete' }],
    ['contradictory in_progress status', { id: 'resp-bad', status: 'in_progress' }],
    ['omitted status with error payload', { id: 'resp-bad', error: { code: 'server_error', message: 'Boom' } }],
    ['omitted status with incomplete_details', { id: 'resp-bad', incomplete_details: { reason: 'max_output_tokens' } }],
  ] as const)('still rejects response.completed with %s', async (_label, responsePayload) => {
    const events = await setup([
      textDelta('Answer.'),
      { type: 'response.output_item.done', output_index: 0, item: message('Answer.') },
      { type: 'response.completed', response: responsePayload },
    ], { responseId: 'resp-bad' }).sample()
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'response_terminal_payload_mismatch' })
    expect(events.some(e => e.type === 'done')).toBe(false)
  })

  it('never skips a turn of WebSocket history when a terminal response lacks a response id', async () => {
    let call = 0
    const fixture = createCodexResponsesFixture({
      reply: () => {
        call += 1
        if (call === 1) {
          return [
            { type: 'response.created', response: { id: 'resp-turn-1', status: 'in_progress', output: [] } },
            textDelta('Turn 1 reply.'),
            { type: 'response.output_item.done', output_index: 0, item: message('Turn 1 reply.') },
            { type: 'response.completed', response: { id: 'resp-turn-1', usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
          ]
        }
        if (call === 2) {
          // Turn 2 completes with explicit status but omits both response.created and response.id.
          return [
            textDelta('Turn 2 reply.'),
            { type: 'response.output_item.done', output_index: 0, item: message('Turn 2 reply.') },
            { type: 'response.completed', response: { status: 'completed', output: [message('Turn 2 reply.')] } },
          ]
        }
        return [
          { type: 'response.created', response: { id: 'resp-turn-3', status: 'in_progress', output: [] } },
          textDelta('Turn 3 reply.'),
          { type: 'response.output_item.done', output_index: 0, item: message('Turn 3 reply.') },
          { type: 'response.completed', response: { id: 'resp-turn-3', status: 'completed', output: [message('Turn 3 reply.')] } },
        ]
      },
    })
    disposals.push(fixture.close)

    const t1 = await collectModelEvents(fixture.model.stream(modelRequest({
      turnId: 't1',
      messages: [{ role: 'user', content: [textPart('turn-1')] }],
    })))
    expect(t1.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    const t1Continuation = t1.find(e => e.type === 'provider_continuation')?.continuation

    const t2 = await collectModelEvents(fixture.model.stream(modelRequest({
      turnId: 't2',
      messages: [
        { role: 'user', content: [textPart('turn-1')] },
        { role: 'assistant', content: [textPart('Turn 1 reply.')], providerContinuation: t1Continuation },
        { role: 'user', content: [textPart('turn-2')] },
      ],
    })))
    expect(t2.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    expect(fixture.frames[1]).toMatchObject({ previous_response_id: 'resp-turn-1' })
    const t2Continuation = t2.find(e => e.type === 'provider_continuation')?.continuation

    const t3 = await collectModelEvents(fixture.model.stream(modelRequest({
      turnId: 't3',
      messages: [
        { role: 'user', content: [textPart('turn-1')] },
        { role: 'assistant', content: [textPart('Turn 1 reply.')], providerContinuation: t1Continuation },
        { role: 'user', content: [textPart('turn-2')] },
        { role: 'assistant', content: [textPart('Turn 2 reply.')], providerContinuation: t2Continuation },
        { role: 'user', content: [textPart('turn-3')] },
      ],
    })))
    expect(t3.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    // Must fall back to full history (previous_response_id: null) instead of chaining onto stale resp-turn-1 and dropping turn-2.
    expect(fixture.frames[2]?.previous_response_id).toBeNull()
    expect(JSON.stringify(fixture.frames[2]?.input)).toContain('turn-2')
    expect(JSON.stringify(fixture.frames[2]?.input)).toContain('Turn 2 reply.')
  })

  it.each(['websocket', 'http'] as const)(
    'continues ordinary turns on response.completed end_turn=false and response.incomplete interrupted over %s',
    async transport => {
      for (const signal of ['end_turn_false', 'interrupted'] as const) {
        const firstFrames: Frame[] = signal === 'end_turn_false'
          ? [
              { type: 'response.created', response: { id: 'resp-cont-1' } },
              textDelta('First half. '),
              { type: 'response.output_text.done', item_id: 'msg', text: 'First half. ' },
              { type: 'response.output_item.done', output_index: 0, item: message('First half. ') },
              { type: 'response.completed', response: { id: 'resp-cont-1', end_turn: false } },
            ]
          : [
              { type: 'response.created', response: { id: 'resp-cont-1' } },
              textDelta('First half. '),
              { type: 'response.output_text.done', item_id: 'msg', text: 'First half. ' },
              { type: 'response.output_item.done', output_index: 0, item: message('First half. ') },
              { type: 'response.incomplete', response: { id: 'resp-cont-1', incomplete_details: { reason: 'interrupted' } } },
            ]
        const secondFrames: Frame[] = [
          { type: 'response.created', response: { id: 'resp-cont-2' } },
          textDelta('Second half.'),
          { type: 'response.output_text.done', item_id: 'msg-2', text: 'Second half.' },
          { type: 'response.output_item.done', output_index: 0, item: { ...message('Second half.'), id: 'msg-2' } },
          { type: 'response.completed', response: { id: 'resp-cont-2' } },
        ]
        const { model, frames } = continuationFixture(transport, step => step === 1 ? firstFrames : secondFrames)
        const core = createHarnessCore({ model })
        const events: HarnessEvent[] = []
        for await (const event of core.runTurn({
          sessionId: `codex-continue-${transport}-${signal}`,
          message: [textPart('Continue until done.')],
          automaticTokenCompaction: false,
        })) events.push(event)
        expect(frames).toHaveLength(2)
        expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('First half. Second half.')
        expect(events.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
      }
    },
  )

  it.each(['websocket', 'http'] as const)(
    'continues interrupted tool drafts and executes only confirmed siblings over %s',
    async transport => {
      for (const modelId of ['gpt-5.5', 'gpt-6-sol']) {
        for (const snapshot of ['stream-only', 'incomplete', 'without-status'] as const) {
          const mixed = snapshot !== 'stream-only'
          const draft = { ...tool(''), id: 'draft-item', call_id: 'abandoned', status: 'in_progress' }
          const confirmed = tool('{}')
          const terminalDraft = { ...draft, status: snapshot === 'incomplete' ? 'incomplete' : undefined, arguments: '{}' }
          const reply = (step: number) => step === 1 ? [
            created,
            { type: 'response.output_item.added', output_index: 0, item: draft },
            { type: 'response.function_call_arguments.delta', output_index: 0, item_id: draft.id, delta: '{"q":' },
            ...(mixed ? [{ type: 'response.output_item.done', output_index: 1, item: confirmed }] : []),
            { type: 'response.incomplete', response: { id: 'resp-sampling', status: 'incomplete',
              incomplete_details: { reason: 'interrupted' },
              ...(mixed ? { output: [terminalDraft, confirmed] } : {}),
            } },
          ] : [completed([message('Finished.')], { id: 'resp-final' })]
          const { model, frames } = continuationFixture(transport, reply, modelId)
          const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
          const core = createHarnessCore({ model, tools: [{ name: 'read_record',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute }] })
          const sessionId = `interrupted-${modelId}-${mixed}`
          const events: HarnessEvent[] = []
          for await (const event of core.runTurn({ sessionId, message: [textPart('Read it.')] })) events.push(event)
          const last = events.at(-1)
          expect(last, last?.type === 'turn_failed' ? last.message : undefined).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
          expect(execute).toHaveBeenCalledTimes(mixed ? 1 : 0)
          expect(events.filter(e => e.type === 'tool_call').map(e => e.call.id)).toEqual(mixed ? ['call'] : [])
          expect(frames).toHaveLength(2)
          expect(JSON.stringify(frames[1]?.input)).not.toContain('abandoned')
          if (mixed) expect(frames[1]?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call' }))
          const saved = await core.getSession(sessionId)
          expect(saved?.messages.at(-1)?.content).toEqual([textPart('Finished.')])
          expect(JSON.stringify(saved?.messages)).not.toContain('abandoned')
        }
      }
    },
  )

  it.each(['websocket', 'http'] as const)(
    'preserves minimal response.failed and response.incomplete reasons without inner status over %s',
    async transport => {
      const runStream = async (frames: Frame[]) => {
        if (transport === 'websocket') {
          const fixture = createCodexResponsesFixture({ reply: () => frames })
          disposals.push(fixture.close)
          return collectModelEvents(fixture.model.stream(modelRequest()))
        }
        const post = vi.fn<typeof fetch>(async () => new Response(
          frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        ))
        const httpModel = createOpenAICodexHarnessModel({
          getConfig: () => ({ ...CONFIG, providerFetch: post }),
          resolveCredentials: async () => codexTestCredentials,
          registerAbortController: () => () => {},
          connectResponsesSocket: (_url, _headers, observer) => {
            queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
            return { readyState: 3, send: vi.fn(), close: vi.fn() }
          },
        })
        disposals.push(httpModel.close)
        return collectModelEvents(httpModel.stream(modelRequest()))
      }

      const overflow = await runStream([
        { type: 'response.failed', response: { error: { code: 'context_length_exceeded', message: 'Context window exceeded.' } } },
      ])
      expect(overflow).toEqual([{
        type: 'error',
        code: 'openai_codex_context_window_exceeded',
        message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
        retryable: false,
        failure: { kind: 'context_window_exceeded' },
      }])

      const truncated = await runStream([
        textDelta('Partial'),
        { type: 'response.output_item.done', output_index: 0, item: message('Partial') },
        { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
      ])
      expect(truncated).toContainEqual({ type: 'text_delta', delta: 'Partial' })
      expect(truncated.at(-1)).toMatchObject({
        type: 'done',
        finishReason: 'length',
        nextAction: 'incomplete',
        outcome: { status: 'incomplete', reason: 'max_tokens' },
      })

      const contradictoryFailed = await runStream([
        { type: 'response.failed', response: { status: 'completed', error: { code: 'context_length_exceeded', message: 'Mismatch' } } },
      ])
      expect(contradictoryFailed.at(-1)).toMatchObject({ type: 'error', code: 'response_terminal_payload_mismatch' })

      const contradictoryIncomplete = await runStream([
        { type: 'response.incomplete', response: { status: 'completed', incomplete_details: { reason: 'max_output_tokens' } } },
      ])
      expect(contradictoryIncomplete.at(-1)).toMatchObject({ type: 'error', code: 'response_terminal_payload_mismatch' })
    },
  )

  it('completes HTTP SSE immediately at response.completed even when the server keeps the stream open', async () => {
    const encoder = new TextEncoder()
    let cancelled = false
    const frames: Frame[] = [
      { type: 'response.created', response: { id: 'resp-open-sse' } },
      textDelta('Finished without EOF.'),
      { type: 'response.output_text.done', item_id: 'msg', text: 'Finished without EOF.' },
      { type: 'response.output_item.done', output_index: 0, item: message('Finished without EOF.') },
      { type: 'response.completed', response: { id: 'resp-open-sse' } },
    ]
    const post = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
        }
        // Intentionally never close the HTTP response body.
      },
      cancel() {
        cancelled = true
      },
    }), { headers: { 'content-type': 'text/event-stream' } }))
    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ ...CONFIG, providerFetch: post, streamIdleTimeoutMs: 50 }),
      resolveCredentials: async () => codexTestCredentials,
      registerAbortController: () => () => {},
      connectResponsesSocket: (_url, _headers, observer) => {
        queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
        return { readyState: 3, send: vi.fn(), close: vi.fn() }
      },
    })
    disposals.push(model.close)

    const events = await collectModelEvents(model.stream(modelRequest()))
    expect(post).toHaveBeenCalledOnce()
    expect(cancelled).toBe(true)
    expect(events.some(e => e.type === 'error')).toBe(false)
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('Finished without EOF.')
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it.each(['upgrade-426', 'size-1009'] as const)(
    'compacts and recovers from context_length_exceeded over HTTP fallback (%s)',
    async fallbackKind => {
      let posts = 0
      const post = vi.fn<typeof fetch>(async () => {
        posts += 1
        const frames: Frame[] = posts === 1
          ? [
              { type: 'response.created', response: { id: 'resp-overflow' } },
              {
                type: 'response.failed',
                response: {
                  id: 'resp-overflow',
                  status: 'failed',
                  output: [],
                  error: { code: 'context_length_exceeded', message: 'Input exceeds context window.' },
                },
              },
            ]
          : [
              { type: 'response.created', response: { id: 'resp-recovered' } },
              textDelta('Recovered after compaction.'),
              { type: 'response.output_text.done', item_id: 'msg', text: 'Recovered after compaction.' },
              { type: 'response.output_item.done', output_index: 0, item: message('Recovered after compaction.') },
              { type: 'response.completed', response: { id: 'resp-recovered', status: 'completed', output: [message('Recovered after compaction.')] } },
            ]
        return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        })
      })
      const model = createOpenAICodexHarnessModel({
        getConfig: () => ({ ...CONFIG, providerFetch: post }),
        resolveCredentials: async () => codexTestCredentials,
        registerAbortController: () => () => {},
        connectResponsesSocket: (_url, _headers, observer) => {
          if (fallbackKind === 'upgrade-426') {
            queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
            return { readyState: 3, send: vi.fn(), close: vi.fn() }
          }
          queueMicrotask(() => observer.opened())
          return {
            readyState: 1,
            send: () => {
              queueMicrotask(() => observer.failed(new Error('Message too big'), 1009))
            },
            close: vi.fn(),
          }
        },
      })
      disposals.push(model.close)

      const compact = vi.fn(async () => ({ summary: [textPart('Compacted earlier conversation.')] }))
      const seedEvents: HarnessEvent[] = []
      // Seed one completed prior turn so compaction has a complete message group to summarize.
      const seedModel = createCodexResponsesFixture({
        reply: () => [created, completed([message('Earlier reply.')])],
      })
      disposals.push(seedModel.close)
      const coreWithHistory = createHarnessCore({
        model: {
          capabilities: model.capabilities,
          stream(request) {
            return request.turnId === 'seed-turn' ? seedModel.model.stream(request) : model.stream(request)
          },
        },
        compactor: { compact },
      })
      for await (const event of coreWithHistory.runTurn({
        sessionId: `http-overflow-${fallbackKind}`,
        turnId: 'seed-turn',
        message: [textPart('Turn 1.')],
        automaticTokenCompaction: false,
      })) seedEvents.push(event)
      expect(seedEvents.at(-1)?.type).toBe('turn_completed')

      const events: HarnessEvent[] = []
      for await (const event of coreWithHistory.runTurn({
        sessionId: `http-overflow-${fallbackKind}`,
        turnId: 'overflow-turn',
        message: [textPart('Turn 2.')],
        automaticTokenCompaction: false,
      })) events.push(event)
      expect(compact).toHaveBeenCalledOnce()
      expect(posts).toBe(2)
      expect(events.filter(e => e.type === 'context_compacted')).toHaveLength(1)
      expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('Recovered after compaction.')
      expect(events.at(-1)?.type).toBe('turn_completed')
    },
  )

  it.each(['websocket', 'http'] as const)(
    'propagates top-level safety_buffering on ordinary response events without dropping content over %s',
    async transport => {
      const frames: Frame[] = [
        { type: 'response.created', response: { id: 'resp-buf' }, safety_buffering: false },
        {
          type: 'response.in_progress',
          response: { id: 'resp-buf' },
          safety_buffering: { use_cases: ['cyber'], reasons: ['user_risk'] },
        },
        {
          type: 'response.output_text.delta',
          item_id: 'msg',
          delta: 'Buffered ',
          safety_buffering: { use_cases: ['cyber'], reasons: ['user_risk'], retry_model: 'gpt-fast' },
        },
        textDelta('answer.'),
        { type: 'response.output_text.done', item_id: 'msg', text: 'Buffered answer.' },
        { type: 'response.output_item.done', output_index: 0, item: message('Buffered answer.') },
        { type: 'response.completed', response: { id: 'resp-buf' } },
      ]
      let events
      if (transport === 'websocket') {
        const fixture = createCodexResponsesFixture({ reply: () => frames })
        disposals.push(fixture.close)
        events = await collectModelEvents(fixture.model.stream(modelRequest()))
      } else {
        const post = vi.fn<typeof fetch>(async () => new Response(
          frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        ))
        const httpModel = createOpenAICodexHarnessModel({
          getConfig: () => ({ ...CONFIG, providerFetch: post }),
          resolveCredentials: async () => codexTestCredentials,
          registerAbortController: () => () => {},
          connectResponsesSocket: (_url, _headers, observer) => {
            queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
            return { readyState: 3, send: vi.fn(), close: vi.fn() }
          },
        })
        disposals.push(httpModel.close)
        events = await collectModelEvents(httpModel.stream(modelRequest()))
      }
      const bufferingEvents = events.filter(e => e.type === 'metadata' && 'providerSafetyBuffering' in e.metadata)
      expect(bufferingEvents).toEqual([
        { type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: true } },
        { type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: null } },
      ])
      expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('Buffered answer.')
      expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })

      // Non-object / false / null top-level safety_buffering must not emit buffering metadata.
      const ignoredFixture = createCodexResponsesFixture({
        reply: () => [
          { type: 'response.created', response: { id: 'resp-nobuf' }, safety_buffering: null },
          {
            type: 'response.metadata',
            safety_buffering: false,
            metadata: { type: 'safety_buffering', use_cases: ['cyber'], reasons: ['user_risk'] },
          },
          { type: 'response.in_progress', response: { id: 'resp-nobuf' }, safety_buffering: { use_cases: ['cyber'] } },
          textDelta('Plain.'),
          { type: 'response.output_text.done', item_id: 'msg', text: 'Plain.' },
          { type: 'response.output_item.done', output_index: 0, item: message('Plain.') },
          { type: 'response.completed', response: { id: 'resp-nobuf' } },
        ],
      })
      disposals.push(ignoredFixture.close)
      const ignoredEvents = await collectModelEvents(ignoredFixture.model.stream(modelRequest()))
      expect(ignoredEvents.filter(e => e.type === 'metadata' && 'providerSafetyBuffering' in e.metadata)).toEqual([])
      expect(ignoredEvents.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    },
  )
})

describe('OpenAI Codex turn-scoped routing', () => {
  const CREDENTIALS: ProviderOAuthCredentials = Object.freeze({
    provider: 'openai-codex',
    credentialId: 'codex-cred-1',
    accountId: 'acct-1',
    access: 'token-1',
    refresh: 'refresh-1',
    expires: Date.now() + 300_000,
  })

  function buildWsCompletionEvents(text: string) {
    const item = {
      type: 'message',
      id: 'msg-1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    }
    const response = {
      id: 'resp-1',
      status: 'completed',
      output: [item],
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
    }
    return [
      { type: 'codex.response.metadata', headers: { 'x-codex-turn-state': 'sticky-session-state-v1' } },
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ]
  }

  function sampleSse(text: string): string {
    return buildWsCompletionEvents(text)
      .filter((event) => event.type !== 'codex.response.metadata')
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join('')
  }

  function makeRequest(sessionId: string, turnId: string, prompt: string): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId,
      turnId,
      modelId: 'gpt-5.5',
      messages: [{ role: 'user', content: [textPart(prompt)] }],
      cacheHint: { key: sessionId, stablePrefixMessageCount: 0 },
    })
  }

  it.each(['refresh during primary', 'refresh after primary', 'parallel disconnect'] as const)(
    'isolates overlapping samples on one credential (%s)', async scenario => {
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
      await new Promise<void>(resolve => server.once('listening', resolve))
      const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/codex`
      const authorizations: Array<string | undefined> = []
      let finishPrimary: (() => void) | undefined
      let allowRefresh: (() => void) | undefined
      let credentials = CREDENTIALS
      const resolveCredentials = vi.fn(async (request?: { forceRefresh: true }) => {
        if (request?.forceRefresh) {
          await new Promise<void>(resolve => { allowRefresh = resolve })
          credentials = { ...CREDENTIALS, access: 'refreshed-access' }
        }
        return credentials
      })
      server.on('connection', (socket, request) => socket.on('message', () => {
        authorizations.push(request.headers.authorization)
        const complete = () => {
          for (const event of buildWsCompletionEvents('done')) socket.send(JSON.stringify(event))
        }
        if (authorizations.length === 1) finishPrimary = complete
        else if (authorizations.length !== 2) complete()
        else if (scenario === 'parallel disconnect') socket.close()
        else socket.send(JSON.stringify({ type: 'error', status: 401, message: 'Access expired' }))
      }))
      const model = createOpenAICodexHarnessModel({
        getConfig: () => createTestProviderConfig({
          provider: 'openai-codex',
          apiKey: undefined,
          model: undefined,
          maxTokens: undefined,
          baseUrl,
        }), resolveCredentials,
        registerAbortController: () => () => {}, connectResponsesSocket: connectLoopbackResponsesSocket,
      })
      const sample = (turn: string) => collectModelEvents(model.stream(makeRequest('overlap', turn, turn)))
      try {
        const primary = sample('primary')
        await vi.waitFor(() => expect(finishPrimary).toBeDefined())
        const parallel = sample('parallel')
        if (scenario !== 'parallel disconnect') {
          await vi.waitFor(() => expect(allowRefresh).toBeDefined())
          if (scenario === 'refresh after primary') {
            finishPrimary!()
            expect((await primary).at(-1)?.type).toBe('done')
          }
          allowRefresh!()
        }
        expect((await parallel).at(-1)?.type).toBe(scenario === 'parallel disconnect' ? 'error' : 'done')
        if (scenario !== 'refresh after primary') {
          finishPrimary!()
          expect((await primary).at(-1)?.type).toBe('done')
        }
        expect((await sample('next')).at(-1)?.type).toBe('done')
        const initial = `Bearer ${CREDENTIALS.access}`
        expect(authorizations).toEqual(scenario === 'parallel disconnect'
          ? [initial, initial, initial] : [initial, initial, 'Bearer refreshed-access', 'Bearer refreshed-access'])
        expect(resolveCredentials.mock.calls.filter(([request]) => request?.forceRefresh))
          .toHaveLength(scenario === 'parallel disconnect' ? 0 : 1)
      } finally {
        allowRefresh?.()
        model.close()
        for (const socket of server.clients) socket.terminate()
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    },
  )

  it.each(['gpt-5.5', 'gpt-6.2-sol'])('resumes a persisted subscription tool exchange on the %s Responses wire while isolating private native items across routes', async modelId => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/backend-api`
    const frames: { input: unknown[] }[] = []
    server.on('connection', socket => socket.on('message', raw => {
      frames.push(JSON.parse(raw.toString()))
      for (const event of buildWsCompletionEvents('Resumed.')) socket.send(JSON.stringify(event))
    }))
    const model = createOpenAICodexHarnessModel({
      getConfig: () => createTestProviderConfig({
        provider: 'openai-codex',
        apiKey: undefined,
        maxTokens: undefined,
        model: modelId,
        baseUrl,
      }),
      resolveCredentials: async () => CREDENTIALS, registerAbortController: () => () => {},
      connectResponsesSocket: connectLoopbackResponsesSocket,
    })
    const callId = 'call_legacy|fc_legacy'
    const reasoning = { type: 'reasoning', id: 'rs_legacy', encrypted_content: 'fixture-opaque', summary: [] }
    const continuation = createProviderContinuation({
      provider: 'openai-codex', protocol: 'openai-codex-responses', endpoint: baseUrl, modelId,
    }, { content: [
      { type: 'thinking', thinking: '', thinkingSignature: JSON.stringify(reasoning) },
      { type: 'text', text: 'Checking.', textSignature: '{"v":1,"id":"msg_legacy","phase":"commentary"}' },
      { type: 'toolCall', id: callId, name: 'lookup', arguments: { id: 7 } },
    ] })
    const resumeRequest: HarnessModelRequest = {
      ...makeRequest('old-session', 'resume', 'Resume.'), modelId,
      messages: [
        { role: 'user', content: [textPart('Find record 7.')] },
        { role: 'assistant', content: [textPart('Checking.')], providerContinuation: JSON.parse(JSON.stringify(continuation)),
          toolCalls: [{ id: callId, name: 'lookup', arguments: { id: 7 }, argumentsJson: '{"id":7}' }] },
        { role: 'tool', content: [textPart('record-seven')],
          toolResult: { callId, toolName: 'lookup', status: 'completed', isError: false } },
        { role: 'user', content: [textPart('Summarize it.')] },
      ],
    }
    try {
      const events = await collectModelEvents(model.stream(resumeRequest))
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      expect(frames).toHaveLength(1)
      expect(frames[0]?.input).toMatchObject([
        { role: 'user', content: [{ text: 'Find record 7.' }] },
        reasoning,
        { role: 'assistant', id: 'msg_legacy', phase: 'commentary', content: [{ text: 'Checking.' }] },
        { type: 'function_call', id: 'fc_legacy', call_id: 'call_legacy', name: 'lookup', arguments: '{"id":7}' },
        { type: 'function_call_output', call_id: 'call_legacy', output: [{ text: 'record-seven' }] },
        { role: 'user', content: [{ text: 'Summarize it.' }] },
      ])
      expect(continuation.data.content).toHaveLength(3)

      const portable = project(resumeRequest, 'https://other.example/codex').input
      expect(portable).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'assistant', content: 'Checking.', phase: 'commentary' }),
        expect.objectContaining({ type: 'function_call', call_id: 'call_legacy', name: 'lookup', arguments: '{"id":7}' }),
        expect.objectContaining({ type: 'function_call_output', call_id: 'call_legacy' }),
      ]))
      expect(JSON.stringify(portable)).not.toContain('fixture-opaque')
    } finally {
      model.close()
      for (const socket of server.clients) socket.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each(['upgrade', 'response.metadata', 'codex.response.metadata'])('replays %s in the create frame only for its owning turn', async source => {
    const server = http.createServer()
    const sockets = new WebSocketServer({ server })
    let connections = 0
    sockets.on('headers', headers => {
      if (source === 'upgrade') headers.push('X-Codex-Turn-State: binding-' + (++connections))
    })
    const frames: Array<{ client_metadata?: Record<string, string> }> = []
    sockets.on('connection', socket => {
      socket.on('message', raw => {
        frames.push(JSON.parse(raw.toString()))
        if (source !== 'upgrade') socket.send(JSON.stringify({ type: source, headers: { 'x-codex-turn-state': 'frame-binding' } }))
        for (const event of buildWsCompletionEvents('done').slice(1)) socket.send(JSON.stringify(event))
      })
    })
    const address = await listenOnFetchLoopback(server)
    const model = createOpenAICodexHarnessModel({
      getConfig: () => createTestProviderConfig({
        provider: 'openai-codex',
        apiKey: undefined,
        maxTokens: undefined,
        model: 'gpt-6.2-sol',
        baseUrl: 'http://127.0.0.1:' + address.port,
      }),
      resolveCredentials: async () => CREDENTIALS, registerAbortController: () => () => {},
      connectResponsesSocket: connectLoopbackResponsesSocket,
    })
    try {
      for (const [session, turn] of [['one', 'a'], ['one', 'a'], ['one', 'b'], ['two', 'a']]) {
        const result = await collectModelEvents(model.stream(makeRequest(session!, turn!, 'sample')))
        expect(result.at(-1)?.type).toBe('done')
      }
      expect(frames.map(frame => frame.client_metadata?.['x-codex-turn-state'])).toEqual(source === 'upgrade'
        ? ['binding-1', 'binding-1', undefined, 'binding-2'] : [undefined, 'frame-binding', undefined, undefined])
    } finally {
      model.close()
      sockets.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('isolates compaction and subsequent turns during HTTP size fallback', async () => {
    const httpHeadersSeen: http.IncomingHttpHeaders[] = []
    const wsUpgradeHeadersSeen: http.IncomingHttpHeaders[] = []

    const server = http.createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      httpHeadersSeen.push(req.headers)
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-codex-turn-state': 'sticky-session-state-v1',
      })
      res.end(sampleSse('HTTP fallback reply'))
    })

    const wss = new WebSocketServer({ server })
    let wsMessageCount = 0
    wss.on('connection', (socket, req) => {
      wsUpgradeHeadersSeen.push(req.headers)
      socket.on('message', () => {
        wsMessageCount += 1
        if (wsMessageCount <= 2) {
          for (const event of buildWsCompletionEvents(`WS reply ${wsMessageCount}`)) {
            socket.send(JSON.stringify(event))
          }
          return
        }
        // 3rd WS request (Turn 2): simulate 1009 message-too-big closure before any event -> HTTP fallback!
        socket.close(1009, 'Message too big')
      })
    })

    const address = await listenOnFetchLoopback(server)
    const baseUrl = `http://127.0.0.1:${address.port}/backend-api/codex`

    const interactive = createOpenAICodexHarnessModel(
      {
        getConfig: () => createTestProviderConfig({
          provider: 'openai-codex',
          apiKey: undefined,
          maxTokens: undefined,
          model: 'gpt-5.5',
          baseUrl,
        }),
        resolveCredentials: vi.fn(async () => CREDENTIALS),
        registerAbortController: () => () => {},
        connectResponsesSocket: connectLoopbackResponsesSocket,
      },
    )

    try {
      // Turn 1 starts and captures `sticky-session-state-v1` over WebSocket
      const turn1Step1 = await collectModelEvents(interactive.stream(makeRequest('sess-w1', 'turn-1', 'Hello Turn 1')))
      expect(turn1Step1.some((e) => e.type === 'done')).toBe(true)

      // Concurrent auto-compaction runs on the same session while `turn-1` is still active, then releases first!
      const compactionEvents = await collectModelEvents(interactive.stream(makeRequest('sess-w1', 'compaction:1', 'Summarize')))
      expect(compactionEvents.some((e) => e.type === 'done')).toBe(true)
      interactive.releaseTurn?.('sess-w1', 'compaction:1')

      // Releasing `compaction:1` must NOT evict the active `turn-1` session or lose `sticky-session-state-v1`!
      expect(interactive.hasSession('sess-w1')).toBe(true)
      interactive.releaseTurn?.('sess-w1', 'turn-1')

      const turn2Events = await collectModelEvents(interactive.stream(makeRequest('sess-w1', 'turn-2', 'Oversized Turn 2')))
      expect(turn2Events.some((e) => e.type === 'done')).toBe(true)
      expect(httpHeadersSeen).toHaveLength(1)
      expect(httpHeadersSeen[0]?.['x-codex-turn-state']).toBeUndefined()
    } finally {
      interactive.close()
      wss.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it.each(['header', 'response.metadata', 'codex.response.metadata'])('retains %s routing state across HTTP fallback within the same turn', async source => {
    const httpHeadersSeen: http.IncomingHttpHeaders[] = []
    const server = http.createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      httpHeadersSeen.push(req.headers)
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        ...(source === 'header' ? { 'x-codex-turn-state': 'http-fallback-sticky-v1' } : {}),
      })
      const metadata = source === 'header' ? '' : `data: ${JSON.stringify({ type: source, headers: { 'x-codex-turn-state': 'http-fallback-sticky-v1' } })}\n\n`
      res.end(metadata + sampleSse('HTTP reply'))
    })
    const wss = new WebSocketServer({ server })
    wss.on('connection', (socket) => {
      socket.on('message', () => {
        socket.close(1009, 'Message too big')
      })
    })

    const address = await listenOnFetchLoopback(server)
    const baseUrl = `http://127.0.0.1:${address.port}/backend-api/codex`

    const interactive = createOpenAICodexHarnessModel(
      {
        getConfig: () => createTestProviderConfig({
          provider: 'openai-codex',
          apiKey: undefined,
          maxTokens: undefined,
          model: 'gpt-6.1-sol',
          baseUrl,
        }),
        resolveCredentials: vi.fn(async () => CREDENTIALS),
        registerAbortController: () => () => {},
        connectResponsesSocket: connectLoopbackResponsesSocket,
      },
    )

    try {
      const t1 = await collectModelEvents(interactive.stream(makeRequest('sess-http-1', 'turn-1', 'Oversized Turn 1')))
      expect(t1.some((e) => e.type === 'done')).toBe(true)
      await collectModelEvents(interactive.stream(makeRequest('sess-http-1', 'turn-1', 'Same turn continuation')))
      interactive.releaseTurn?.('sess-http-1', 'turn-1')

      const t2 = await collectModelEvents(interactive.stream(makeRequest('sess-http-1', 'turn-2', 'Oversized Turn 2')))
      expect(t2.some((e) => e.type === 'done')).toBe(true)
      expect(httpHeadersSeen).toHaveLength(3)
      expect(httpHeadersSeen[2]?.['x-codex-turn-state']).toBeUndefined()
      expect(httpHeadersSeen[1]?.['x-codex-turn-state']).toBe('http-fallback-sticky-v1')
    } finally {
      interactive.close()
      wss.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('forwards standard metadata through the GPT-5 subscription socket and reports only observed usage', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP port')
    const frames: Array<{ client_metadata?: Record<string, string> }> = []
    server.on('connection', socket => socket.on('message', raw => {
      frames.push(JSON.parse(raw.toString()))
      for (const event of buildWsCompletionEvents('done')) {
        if (event.type === 'codex.response.metadata') socket.send(JSON.stringify({ ...event, type: 'response.metadata' }))
        else if (event.type === 'response.completed' && frames.length === 1) {
          socket.send(JSON.stringify({ ...event, response: { ...event.response, usage: undefined } }))
        } else socket.send(JSON.stringify(event))
      }
    }))
    const access = 'e30.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString('base64url') + '.fixture'
    const model = createOpenAICodexHarnessModel({
      getConfig: () => createTestProviderConfig({
        provider: 'openai-codex',
        apiKey: undefined,
        maxTokens: undefined,
        model: 'gpt-5.5',
        baseUrl: 'http://127.0.0.1:' + address.port,
      }),
      resolveCredentials: async () => ({ ...CREDENTIALS, access, accountId: 'fixture-account' }),
      registerAbortController: () => () => {}, connectResponsesSocket: connectLoopbackResponsesSocket,
    })
    try {
      const first = await collectModelEvents(model.stream(makeRequest('subscription', 'a', 'first')))
      expect(first.at(-1)?.type).toBe('done')
      expect(first.some(event => event.type === 'usage')).toBe(false)
      const next = await collectModelEvents(model.stream(makeRequest('subscription', 'a', 'second')))
      expect(next).toContainEqual({ type: 'usage', final: true, usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } })
      await collectModelEvents(model.stream(makeRequest('subscription', 'b', 'new turn')))
      expect(frames.map(frame => frame.client_metadata?.['x-codex-turn-state'])).toEqual([undefined, 'sticky-session-state-v1', undefined])
    } finally {
      model.close()
      for (const socket of server.clients) socket.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('routes gpt-6+ consistently through interactive even without steering/async tools', async () => {
    const wsUpgradeHeadersSeen: http.IncomingHttpHeaders[] = []
    const server = http.createServer()
    const wss = new WebSocketServer({ server })
    wss.on('connection', (socket, req) => {
      wsUpgradeHeadersSeen.push(req.headers)
      socket.on('message', () => {
        for (const event of buildWsCompletionEvents('GPT-6 interactive reply')) {
          socket.send(JSON.stringify(event))
        }
      })
    })
    const address = await listenOnFetchLoopback(server)
    const baseUrl = `http://127.0.0.1:${address.port}/backend-api/codex`

    const model = createOpenAICodexHarnessModel({
      getConfig: () => createTestProviderConfig({
        provider: 'openai-codex',
        apiKey: undefined,
        maxTokens: undefined,
        model: 'gpt-6.1-sol',
        baseUrl,
      }),
      resolveCredentials: vi.fn(async () => CREDENTIALS),
      registerAbortController: () => () => {},
      connectResponsesSocket: connectLoopbackResponsesSocket,
    })

    try {
      const events = await collectModelEvents(model.stream({
        ...makeRequest('sess-gpt6', 'turn-1', 'Plain prompt without steering'),
        modelId: 'gpt-6.1-sol',
      }))
      expect(events.some((e) => e.type === 'done')).toBe(true)
      expect(wsUpgradeHeadersSeen).toHaveLength(1)
      expect(wsUpgradeHeadersSeen[0]?.originator).toBe('hongbaoshu')
      expect(String(wsUpgradeHeadersSeen[0]?.['session-id'] ?? '').length).toBeLessThanOrEqual(64)
    } finally {
      model.close()
      wss.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it.each(['header', 'response.metadata'])('scopes reviewer %s state while preserving developer instructions and cache affinity', async source => {
    const seenBodies: Record<string, unknown>[] = []
    const seenHeaders: Headers[] = []
    let callIndex = 0
    const fetchPort = vi.fn<typeof fetch>(async (_url, init) => {
      callIndex += 1
      seenHeaders.push(new Headers(init?.headers))
      seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const metadata = source === 'header' ? '' : `data: ${JSON.stringify({ type: source, headers: { 'x-codex-turn-state': 'reviewer-sticky-v1' } })}\n\n`
      return new Response(metadata + sampleSse(`Review ${callIndex}`), {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          ...(source === 'header' ? { 'x-codex-turn-state': 'reviewer-sticky-v1' } : {}),
        },
      })
    })
    const reviewer = createOpenAICodexReviewerHarnessModel({
      config: createTestProviderConfig({
        provider: 'openai-codex',
        apiKey: undefined,
        maxTokens: undefined,
        model: 'gpt-5.6',
        baseUrl: 'https://chatgpt.com/backend-api',
        authToken: 'rev-token',
        credentialIdentity: 'oauth:rev-cred-1',
        oauthCredentials: {
          provider: 'openai-codex',
          credentialId: 'rev-cred-1',
          accountId: 'rev-acct-1',
          access: 'rev-token',
          refresh: 'rev-refresh',
          expires: Date.now() + 300_000,
        },
      }),
      fetch: fetchPort,
      registerAbortController: () => () => {},
    })

    const longKey = 'k'.repeat(96)
    const firstReview = createTestHarnessModelRequest({
      sessionId: 'rev-session-1',
      turnId: 'rev-turn-1',
      modelId: 'gpt-5.6',
      systemPrompt: 'Reviewer policy instructions.',
      messages: [{ role: 'user', content: [textPart('Inspect command.')] }],
      cacheHint: { key: longKey, stablePrefixMessageCount: 0 },
    })
    await collectModelEvents(reviewer.stream(firstReview))
    await collectModelEvents(reviewer.stream(firstReview))
    await collectModelEvents(reviewer.stream(createTestHarnessModelRequest({
      sessionId: 'rev-session-1',
      turnId: 'rev-turn-2',
      modelId: 'gpt-5.6',
      systemPrompt: 'Reviewer policy instructions.',
      messages: [{ role: 'user', content: [textPart('Inspect second command.')] }],
      cacheHint: { key: longKey, stablePrefixMessageCount: 0 },
    })))

    expect(seenBodies).toHaveLength(3)
    expect(seenBodies[0]?.instructions).toBeUndefined()
    expect(seenBodies[0]?.prompt_cache_key).toBe('k'.repeat(64))
    expect((seenBodies[0]?.input as Record<string, unknown>[])?.[0]).toEqual({
      role: 'developer',
      content: [{ type: 'input_text', text: 'Reviewer policy instructions.' }],
    })
    expect(seenHeaders[1]?.get('x-codex-turn-state')).toBe('reviewer-sticky-v1')
    expect(seenHeaders[2]?.get('x-codex-turn-state')).toBeNull()
  })
})
