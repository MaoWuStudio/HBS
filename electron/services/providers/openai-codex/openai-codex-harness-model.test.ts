// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import http from 'node:http'
import {
  createHarnessCore,
  type HarnessFinalOutputContract,
  type HarnessModelMessage,
  type HarnessModelRequest,
  type HarnessToolCall,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { describe, expect, it, vi } from 'vitest'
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

  it('prewarms the ChatGPT subscription WebSocket with generate:false, chains Turn 1 as delta, and rotates cleanly on token refresh', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected loopback WS address.')
    const loopbackUrl = `ws://127.0.0.1:${address.port}/backend-api/codex/responses`
    const baseUrl = 'https://chatgpt.com/backend-api/codex'

    let connections = 0
    const receivedFrames: Record<string, unknown>[] = []
    const authHeaders: string[] = []
    server.on('connection', (socket, req) => {
      connections += 1
      authHeaders.push(String(req.headers.authorization ?? ''))
      socket.on('message', bytes => {
        const frame = JSON.parse(bytes.toString()) as Record<string, unknown>
        receivedFrames.push(frame)
        if (frame.generate === false) {
          socket.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_prewarm' } }))
          // Minimal Codex terminal envelope (response.done without inner status) must complete prewarm cleanly.
          socket.send(JSON.stringify({ type: 'response.done', response: { id: 'resp_prewarm', output: [] } }))
          return
        }
        const id = `resp_turn_${receivedFrames.length}`
        socket.send(JSON.stringify({ type: 'response.created', response: { id } }))
        socket.send(JSON.stringify({
          type: 'response.completed',
          response: {
            id,
            status: 'completed',
            output: [{
              id: `msg_${id}`,
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Done.' }],
            }],
          },
        }))
      })
    })

    let currentAccess = CREDENTIALS.access
    const config = createTestProviderConfig({
      provider: 'openai-codex',
      apiKey: undefined,
      maxTokens: undefined,
      model: 'gpt-6.2-sol',
      baseUrl,
    })
    const model = createOpenAICodexHarnessModel({
      getConfig: () => config,
      resolveCredentials: async () => ({ ...CREDENTIALS, access: currentAccess }),
      registerAbortController: () => () => {},
      connectResponsesSocket: (_url, headers, observer) => connectLoopbackResponsesSocket(loopbackUrl, headers, observer),
    })

    try {
      const { createResponsesHarnessModelRequest } = await import('../openai-responses/harness-request')
      const prewarmReq = createTestHarnessModelRequest({
        sessionId: 'codex-prewarm-sess',
        turnId: 'prewarm-1',
        modelId: 'gpt-6.2-sol',
        systemPrompt: 'Follow instructions concisely.',
        messages: [],
        tools: [],
        reasoning: { enabled: true, effort: 'medium' },
      })
      const prewarmWire = createResponsesHarnessModelRequest(config, prewarmReq, undefined, { allowEmptyHistory: true })
      const { stream: _stream, background: _background, ...prewarmConfig } = prewarmWire
      await model.prewarmSessionTransport('codex-prewarm-sess', prewarmConfig)

      expect(connections).toBe(1)
      expect(receivedFrames).toHaveLength(1)
      expect(receivedFrames[0]).toMatchObject({ type: 'response.create', generate: false, model: 'gpt-6.2-sol' })
      expect(authHeaders[0]).toBe(`Bearer ${CREDENTIALS.access}`)

      const turn1Events = await collectModelEvents(model.stream(createTestHarnessModelRequest({
        sessionId: 'codex-prewarm-sess',
        turnId: 'turn-1',
        modelId: 'gpt-6.2-sol',
        systemPrompt: 'Follow instructions concisely.',
        messages: [{ role: 'user', content: [textPart('Click target 1.')] }],
        tools: [],
        reasoning: { enabled: true, effort: 'low' },
      })))
      expect(turn1Events.at(-1)).toMatchObject({ type: 'done' })
      expect(connections).toBe(1)
      expect(receivedFrames).toHaveLength(2)
      expect(receivedFrames[1]).toMatchObject({
        type: 'response.create',
        previous_response_id: 'resp_prewarm',
        reasoning: { effort: 'medium' },
        input: [
          { type: 'configuration_update', reasoning: { effort: 'low' } },
          { role: 'user', content: [{ type: 'input_text', text: 'Click target 1.' }] },
        ],
      })

      // Token rotation between prewarm and Turn 1 must open a fresh socket rather than reusing stale auth.
      const rotatedWire = createResponsesHarnessModelRequest(config, createTestHarnessModelRequest({
        sessionId: 'codex-rotated-sess',
        turnId: 'prewarm-2',
        modelId: 'gpt-6.2-sol',
        systemPrompt: 'Follow instructions concisely.',
        messages: [],
        tools: [],
      }), undefined, { allowEmptyHistory: true })
      const { stream: _s2, background: _b2, ...rotatedConfig } = rotatedWire
      await model.prewarmSessionTransport('codex-rotated-sess', rotatedConfig)
      expect(connections).toBe(2)

      currentAccess = 'rotated-access-token'
      const rotatedEvents = await collectModelEvents(model.stream(createTestHarnessModelRequest({
        sessionId: 'codex-rotated-sess',
        turnId: 'turn-rotated',
        modelId: 'gpt-6.2-sol',
        systemPrompt: 'Follow instructions concisely.',
        messages: [{ role: 'user', content: [textPart('After rotation.')] }],
        tools: [],
      })))
      expect(rotatedEvents.at(-1)).toMatchObject({ type: 'done' })
      expect(connections).toBe(3)
      expect(authHeaders[2]).toBe('Bearer rotated-access-token')
      expect(receivedFrames.at(-1)?.previous_response_id).toBeNull()
    } finally {
      model.close()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each([
    ['exact modelId', 'gpt-6.2-sol'],
    ['prefixed modelId requiring normalization', 'openai-codex/gpt-6.2-sol'],
    ['omitted modelId defaulting to config model', undefined],
  ] as const)('preserves bound provider image request preparation for %s', async (_label, modelId) => {
    const { bindProviderImageRequestPreparation, wireContainsBase64Image } = await import('../assets/provider-image-request-budget')
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    const receivedFrames: Array<Record<string, unknown>> = []
    server.on('connection', socket => {
      socket.on('message', raw => {
        const frame = JSON.parse(String(raw)) as Record<string, unknown>
        receivedFrames.push(frame)
        const id = `resp_img_${receivedFrames.length}`
        socket.send(JSON.stringify({ type: 'response.created', response: { id } }))
        socket.send(JSON.stringify({
          type: 'response.completed',
          response: {
            id,
            status: 'completed',
            output: [{ type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }],
            usage: { input_tokens: 100, output_tokens: 2, total_tokens: 102 },
          },
        }))
      })
    })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected loopback WS address.')
    const loopbackUrl = `ws://127.0.0.1:${address.port}/backend-api/codex/responses`
    const config = createTestProviderConfig({
      provider: 'openai-codex',
      apiKey: undefined,
      maxTokens: undefined,
      model: 'gpt-6.2-sol',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
    })
    const model = createOpenAICodexHarnessModel({
      getConfig: () => config,
      resolveCredentials: async () => CREDENTIALS,
      registerAbortController: () => () => {},
      connectResponsesSocket: (_url, headers, observer) => connectLoopbackResponsesSocket(loopbackUrl, headers, observer),
    })

    const call = toolCall('call_1', 'act')
    const request = createTestHarnessModelRequest({
      sessionId: 'codex-img-prep-sess',
      turnId: 'turn-1',
      modelId,
      messages: [
        { role: 'user', content: [textPart('Click the target.')] },
        {
          role: 'assistant',
          content: [],
          toolCalls: [call],
        },
        {
          role: 'tool',
          toolResult: { callId: call.id, toolName: call.name, status: 'completed', isError: false },
          content: [
            textPart(JSON.stringify({ ok: true, capabilityName: 'act', data: { post_visual: { next_click: 'point only' } } })),
            { type: 'image', detail: 'original', source: { type: 'base64', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 } },
          ],
        },
      ],
      tools: [],
    })
    let hookCalls = 0
    let sawImageOnWire = false
    const unbind = bindProviderImageRequestPreparation(request, async (_project, wire) => {
      hookCalls += 1
      sawImageOnWire = wireContainsBase64Image(wire, ONE_PIXEL_PNG_BASE64)
      return wire
    })

    try {
      const events = await collectModelEvents(model.stream(request))
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      expect(hookCalls).toBe(1)
      expect(sawImageOnWire).toBe(true)
      expect(receivedFrames).toHaveLength(1)
    } finally {
      unbind()
      model.close()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
