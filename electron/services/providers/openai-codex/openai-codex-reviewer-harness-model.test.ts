// SPDX-License-Identifier: MPL-2.0
import { issueHbsApprovalReviewerFinalOutputSchema } from '../protocol/provider-final-output-schema'
import {
  createHarnessCore,
  HarnessAbortError,
  type HarnessEvent,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const runtime = vi.hoisted(() => ({
  inputModalities: vi.fn<() => readonly string[] | undefined>(),
  netFetch: vi.fn<typeof fetch>(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ net: { fetch: runtime.netFetch } }).electronMock)
vi.mock('../capabilities/main-context-capability-registry', async importOriginal => ({
  ...await importOriginal<typeof import('../capabilities/main-context-capability-registry')>(),
  resolveMainModelInputModalities: runtime.inputModalities,
}))

import type { ProviderConfig } from '../../ai/types'
import {
  ONE_PIXEL_PNG_BASE64,
  collectModelEvents,
  createTestHarnessModelRequest,
  createTestProviderConfig,
  textPart,
} from '../test-support'
import { createOpenAICodexWireSessionHeaders } from './openai-codex-model-runtime'
import {
  createOpenAICodexReviewerHarnessModel,
} from './openai-codex-reviewer-harness-model'

const text = textPart

function providerConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return createTestProviderConfig({
    provider: 'openai-codex',
    apiKey: undefined,
    model: 'gpt-5.5',
    baseUrl: 'https://captured.example/backend-api',
    maxTokens: 4_096,
    authToken: 'captured-access',
    credentialIdentity: 'oauth:captured-credential',
    oauthCredentials: {
      provider: 'openai-codex',
      credentialId: 'captured-credential',
      access: 'captured-access',
      refresh: 'captured-refresh',
      expires: Date.now() + 600_000,
      accountId: 'captured-account',
    },
    ...overrides,
  })
}

function modelRequest(overrides: Partial<HarnessModelRequest> = {}): HarnessModelRequest {
  return createTestHarnessModelRequest({
    sessionId: 'reviewer-session',
    turnId: 'reviewer-turn',
    modelId: 'gpt-5.5',
    systemPrompt: 'Review safely.',
    messages: Object.freeze([
      Object.freeze({ role: 'user' as const, content: Object.freeze([text('Inspect this.')]) }),
    ]),
    cacheHint: Object.freeze({ key: 'reviewer-cache', stablePrefixMessageCount: 0 }),
    ...overrides,
  })
}

function finalOutputContract() {
  return Object.freeze({
    name: 'approval_review',
    jsonSchema: Object.freeze({
      type: 'object' as const,
      properties: Object.freeze({
        outcome: Object.freeze({ type: 'string' as const }),
      }),
      required: Object.freeze(['outcome']),
      additionalProperties: false,
    }),
  })
}

function sseResponse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function finalResponse(content: string): Response {
  return sseResponse([
    { type: 'response.output_text.delta', delta: content },
    { type: 'response.output_text.done', text: content },
    {
      type: 'response.completed',
      response: {
        id: 'resp-final',
        status: 'completed',
        output: [{
          type: 'message',
          id: 'msg-final',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: content, annotations: [] }],
        }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ])
}

function finalResponseWithAdditionalItem(
  content: string,
  item: Readonly<Record<string, unknown>>,
): Response {
  return sseResponse([
    { type: 'response.output_text.delta', delta: content },
    { type: 'response.output_text.done', text: content },
    {
      type: 'response.completed',
      response: {
        id: 'resp-final-with-extra-item',
        status: 'completed',
        output: [
          {
            type: 'message',
            id: 'msg-final-with-extra-item',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: content, annotations: [] }],
          },
          item,
        ],
      },
    },
  ])
}

function toolCallResponse(): Response {
  return sseResponse([{
    type: 'response.completed',
    response: {
      id: 'resp-tool',
      status: 'completed',
      output: [{
        type: 'function_call',
        id: 'fc_tool_1',
        call_id: 'call_tool_1',
        name: 'exec_command',
        arguments: '{"cmd":"pwd"}',
        status: 'completed',
      }],
    },
  }])
}

function reasoningToolCallResponse(): Response {
  return sseResponse([{
    type: 'response.completed',
    response: {
      id: 'resp-tool-reasoning',
      status: 'completed',
      output: [
        {
          type: 'reasoning',
          id: 'reasoning_tool_1',
          summary: [],
          encrypted_content: 'sealed-reviewer-reasoning',
        },
        {
          type: 'function_call',
          id: 'fc_tool_1',
          call_id: 'call_tool_1',
          name: 'exec_command',
          arguments: '{"cmd":"pwd"}',
          status: 'completed',
        },
      ],
    },
  }])
}

function repeatedPollingResponse(): Response {
  return sseResponse([{
    type: 'response.completed',
    response: {
      id: 'resp-poll',
      status: 'completed',
      output: [
        {
          type: 'reasoning',
          id: 'reasoning_poll',
          summary: [],
          encrypted_content: 'sealed-poll-reasoning',
        },
        {
          type: 'function_call',
          id: 'fc_poll',
          call_id: 'call_poll',
          name: 'control_command',
          arguments: '{"session_id":7,"chars":""}',
          status: 'completed',
        },
      ],
    },
  }])
}

const collect = collectModelEvents

function fixture(config = providerConfig(), fetchPort = vi.fn<typeof fetch>()) {
  const unregister = vi.fn()
  const registerAbortController = vi.fn(() => unregister)
  return {
    model: createOpenAICodexReviewerHarnessModel({
      config,
      registerAbortController,
      fetch: fetchPort,
    }),
    fetchPort,
    registerAbortController,
    unregister,
  }
}

describe('OpenAI Codex Reviewer HarnessModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    runtime.inputModalities.mockReset()
  })
  it.each(['completed', 'failed', 'incomplete', 'sentinel'] as const)(
    'settles the Reviewer on a CR-framed %s terminal without waiting for EOF',
    async status => {
      const transcript = (await finalResponse('Reviewed.').text()).replace('"type":"response.completed"', '"type":"response.done"')
        .replace('"status":"completed"', `"status":"${status}"`)
      const wire = status === 'sentinel' ? 'data: [DONE]\r\r' : transcript.replaceAll('\n', '\r')
      const bytes = new TextEncoder().encode(wire)
      const cancel = vi.fn(() => new Promise<void>(() => {}))
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, bytes.length - 1))
          controller.enqueue(bytes.subarray(bytes.length - 1))
        },
        cancel,
      })
      const harness = fixture(providerConfig(), vi.fn<typeof fetch>().mockResolvedValue(new Response(body)))
      const events = await collect(harness.model.stream(modelRequest()))
      if (status === 'completed') {
        expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
        expect(events).toContainEqual({ type: 'text_delta', delta: 'Reviewed.' })
      } else {
        expect(events.at(-1)).toMatchObject({
          type: 'error',
          code: status === 'failed' ? 'approval_reviewer_openai_codex_response_failed' : 'approval_reviewer_openai_codex_response_incomplete',
        })
        expect(events.some(event => event.type === 'tool_call' || event.type === 'final_output')).toBe(false)
      }
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
      expect(harness.unregister).toHaveBeenCalledOnce()
    },
  )
  it.each(['gpt-5.5', 'unknown-review-model'])('uses only the selected model capacity for explicit Reviewer budgets (%s)', async modelId => {
    const config = { ...providerConfig(), model: modelId, maxTokens: 129_024 }
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(finalResponse('Reviewed.'))
    const harness = fixture(config, fetchPort)
    const events = await collect(harness.model.stream(modelRequest({ modelId, maxOutputTokens: 129_024 })))
    expect(events.at(-1)?.type).toBe('done')
    const body = JSON.parse(String(fetchPort.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body.max_output_tokens).toBe(129_024)
    expect(body.model).toBe(modelId)
    expect(fetchPort).toHaveBeenCalledOnce()
  })

  it('freezes credentials and route, sends one strict POST, and emits validated final_output', async () => {
    const config: ProviderConfig = { ...providerConfig() }
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(
      finalResponse('{"outcome":"allow"}'),
    )
    const harness = fixture(config, fetchPort)

    config.baseUrl = 'https://mutated.example'
    config.model = 'other-model'
    config.authToken = 'mutated-access'
    config.oauthCredentials!.access = 'mutated-access'
    config.oauthCredentials!.accountId = 'mutated-account'

    const events = await collect(harness.model.stream(modelRequest({
      finalOutput: finalOutputContract(),
    })))

    expect(harness.model.capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
      finalOutputJsonSchema: true,
    })
    expect(fetchPort).toHaveBeenCalledOnce()
    expect(fetchPort.mock.calls[0]?.[0]).toBe(
      'https://captured.example/backend-api/codex/responses',
    )
    const init = fetchPort.mock.calls[0]?.[1]
    const headers = new Headers(init?.headers)
    const expectedSessionHeaders = createOpenAICodexWireSessionHeaders({
      sessionId: 'reviewer-session',
      affinitySessionId: 'reviewer-session',
      credentialId: 'captured-credential',
      baseUrl: 'https://captured.example/backend-api',
    })
    expect(headers.get('authorization')).toBe('Bearer captured-access')
    expect(headers.get('chatgpt-account-id')).toBe('captured-account')
    expect(headers.get('originator')).toBe('hongbaoshu')
    expect(headers.get('session-id')).toBe(expectedSessionHeaders['session-id'])
    expect(headers.get('x-client-request-id')).toBe(expectedSessionHeaders['x-client-request-id'])
    expect(headers.get('session_id')).toBeNull()
    expect(headers.get('thread-id')).toBeNull()
    const body = JSON.parse(String(init?.body)) as Record<string, any>
    expect(body).toMatchObject({
      model: 'gpt-5.5',
      store: false,
      stream: true,
      prompt_cache_key: 'reviewer-cache',
      text: {
        verbosity: 'low',
        format: {
          type: 'json_schema',
          name: 'approval_review',
          strict: true,
        },
      },
    })
    expect(body.tools).toBeUndefined()
    expect(events.map((event) => event.type)).toEqual([
      'usage',
      'final_output',
      'metadata',
      'done',
    ])
    expect(events[1]).toEqual({ type: 'final_output', value: { outcome: 'allow' } })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    expect(harness.registerAbortController).toHaveBeenCalledOnce()
    expect(harness.unregister).toHaveBeenCalledOnce()
  })

  it('omits max_output_tokens when neither the request nor captured config sets one', async () => {
    const config = providerConfig({ maxTokens: undefined })
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(finalResponse('Reviewed.'))
    const harness = fixture(config, fetchPort)

    await collect(harness.model.stream(modelRequest()))

    const body = JSON.parse(String(fetchPort.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body).not.toHaveProperty('max_output_tokens')
  })

  it('projects the complete Core tool transcript and current tool surface to Responses', async () => {
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(finalResponse('Reviewed.'))
    const harness = fixture(providerConfig(), fetchPort)
    const historicalCall = Object.freeze({
      id: 'call_history|fc_history',
      name: 'exec_command',
      arguments: Object.freeze({ cmd: 'pwd' }),
      argumentsJson: '{"cmd":"pwd"}',
    })
    const events = await collect(harness.model.stream(modelRequest({
      messages: Object.freeze([
        Object.freeze({ role: 'user' as const, content: Object.freeze([text('Inspect.')]) }),
        Object.freeze({
          role: 'assistant' as const,
          content: Object.freeze([]),
          toolCalls: Object.freeze([historicalCall]),
        }),
        Object.freeze({
          role: 'tool' as const,
          content: Object.freeze([text('safe result')]),
          toolResult: Object.freeze({
            callId: historicalCall.id,
            toolName: historicalCall.name,
            status: 'completed' as const,
            isError: false,
          }),
        }),
      ]),
      context: Object.freeze([Object.freeze({
        id: 'policy',
        label: 'Policy',
        content: Object.freeze([text('read-only')]),
      })]),
      tools: Object.freeze([Object.freeze({
        name: 'exec_command',
        description: 'Run a bounded command.',
        inputSchema: Object.freeze({
          type: 'object' as const,
          properties: Object.freeze({ cmd: Object.freeze({ type: 'string' as const }) }),
          required: Object.freeze(['cmd']),
          additionalProperties: false,
        }),
      })]),
    })))

    const body = JSON.parse(String(fetchPort.mock.calls[0]?.[1]?.body)) as Record<string, any>
    expect(body.input).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'function_call',
        call_id: 'call_history',
        name: 'exec_command',
      }),
      {
        type: 'function_call_output',
        call_id: 'call_history',
        output: 'safe result',
      },
      expect.objectContaining({ role: 'user' }),
    ]))
    expect(body.input[1]).not.toHaveProperty('id')
    expect(body.tools).toEqual([expect.objectContaining({
      type: 'function',
      name: 'exec_command',
      strict: false,
    })])
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it('emits bounded provider tool calls with the retained Responses item identity', async () => {
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(toolCallResponse())
    const harness = fixture(providerConfig(), fetchPort)
    const events = await collect(harness.model.stream(modelRequest({
      tools: Object.freeze([Object.freeze({
        name: 'exec_command',
        inputSchema: Object.freeze({
          type: 'object' as const,
          properties: Object.freeze({ cmd: Object.freeze({ type: 'string' as const }) }),
          required: Object.freeze(['cmd']),
          additionalProperties: false,
        }),
      })]),
    })))

    expect(events).toContainEqual({
      type: 'tool_call',
      call: {
        id: 'call_tool_1|fc_tool_1',
        name: 'exec_command',
        arguments: { cmd: 'pwd' },
        argumentsJson: '{"cmd":"pwd"}',
      },
    })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it('replays exact bounded Responses reasoning items on the next Core tool-loop POST', async () => {
    const fetchPort = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(reasoningToolCallResponse())
      .mockResolvedValueOnce(finalResponse('Reviewed.'))
    const harness = fixture(providerConfig(), fetchPort)
    const tool = Object.freeze({
      name: 'exec_command',
      inputSchema: Object.freeze({
        type: 'object' as const,
        properties: Object.freeze({ cmd: Object.freeze({ type: 'string' as const }) }),
        required: Object.freeze(['cmd']),
        additionalProperties: false,
      }),
    })

    const firstEvents = await collect(harness.model.stream(modelRequest({
      tools: Object.freeze([tool]),
    })))
    const toolCallEvent = firstEvents.find((event) => event.type === 'tool_call')
    expect(toolCallEvent?.type).toBe('tool_call')
    if (!toolCallEvent || toolCallEvent.type !== 'tool_call') {
      throw new Error('Expected the first Reviewer response to request a tool.')
    }

    const secondEvents = await collect(harness.model.stream(modelRequest({
      messages: Object.freeze([
        Object.freeze({ role: 'user' as const, content: Object.freeze([text('Inspect this.')]) }),
        Object.freeze({
          role: 'assistant' as const,
          content: Object.freeze([]),
          toolCalls: Object.freeze([toolCallEvent.call]),
        }),
        Object.freeze({
          role: 'tool' as const,
          content: Object.freeze([text('safe result')]),
          toolResult: Object.freeze({
            callId: toolCallEvent.call.id,
            toolName: toolCallEvent.call.name,
            status: 'completed' as const,
            isError: false,
          }),
        }),
      ]),
      tools: Object.freeze([tool]),
    })))

    expect(fetchPort).toHaveBeenCalledTimes(2)
    const secondBody = JSON.parse(
      String(fetchPort.mock.calls[1]?.[1]?.body),
    ) as Record<string, any>
    const reasoningIndex = secondBody.input.findIndex(
      (item: Record<string, unknown>) => item.type === 'reasoning',
    )
    const callIndex = secondBody.input.findIndex(
      (item: Record<string, unknown>) => item.type === 'function_call',
    )
    const resultIndex = secondBody.input.findIndex(
      (item: Record<string, unknown>) => item.type === 'function_call_output',
    )
    expect(secondBody.input[reasoningIndex]).toMatchObject({
      type: 'reasoning',
      id: 'reasoning_tool_1',
      encrypted_content: 'sealed-reviewer-reasoning',
    })
    expect(secondBody.input[callIndex]).toMatchObject({
      type: 'function_call',
      id: 'fc_tool_1',
      call_id: 'call_tool_1',
    })
    expect(secondBody.input[resultIndex]).toEqual({
      type: 'function_call_output',
      call_id: 'call_tool_1',
      output: 'safe result',
    })
    expect(reasoningIndex).toBeLessThan(callIndex)
    expect(callIndex).toBeLessThan(resultIndex)
    expect(secondBody.input.filter(
      (item: Record<string, unknown>) => item.type === 'function_call',
    )).toHaveLength(1)
    expect(secondEvents.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it('fails closed before I/O when retained Responses items no longer match Core history', async () => {
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(reasoningToolCallResponse())
    const harness = fixture(providerConfig(), fetchPort)
    const tool = Object.freeze({
      name: 'exec_command',
      inputSchema: Object.freeze({
        type: 'object' as const,
        properties: Object.freeze({ cmd: Object.freeze({ type: 'string' as const }) }),
        required: Object.freeze(['cmd']),
        additionalProperties: false,
      }),
    })
    await collect(harness.model.stream(modelRequest({ tools: Object.freeze([tool]) })))
    const alteredCall = Object.freeze({
      id: 'call_altered|fc_altered',
      name: 'exec_command',
      arguments: Object.freeze({ cmd: 'pwd' }),
      argumentsJson: '{"cmd":"pwd"}',
    })

    const events = await collect(harness.model.stream(modelRequest({
      messages: Object.freeze([
        Object.freeze({ role: 'user' as const, content: Object.freeze([text('Inspect this.')]) }),
        Object.freeze({
          role: 'assistant' as const,
          content: Object.freeze([]),
          toolCalls: Object.freeze([alteredCall]),
        }),
        Object.freeze({
          role: 'tool' as const,
          content: Object.freeze([text('safe result')]),
          toolResult: Object.freeze({
            callId: alteredCall.id,
            toolName: alteredCall.name,
            status: 'completed' as const,
            isError: false,
          }),
        }),
      ]),
      tools: Object.freeze([tool]),
    })))

    expect(fetchPort).toHaveBeenCalledOnce()
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_harness_request_invalid',
      retryable: false,
    })])
  })

  it('replays repeated identical polling transactions in their Core turn order', async () => {
    const fetchPort = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(repeatedPollingResponse())
      .mockResolvedValueOnce(repeatedPollingResponse())
      .mockResolvedValueOnce(finalResponse('Polling complete.'))
    const harness = fixture(providerConfig(), fetchPort)
    const tool = Object.freeze({
      name: 'control_command',
      inputSchema: Object.freeze({
        type: 'object' as const,
        properties: Object.freeze({
          session_id: Object.freeze({ type: 'number' as const }),
          chars: Object.freeze({ type: 'string' as const }),
        }),
        required: Object.freeze(['session_id', 'chars']),
        additionalProperties: false,
      }),
    })
    const firstEvents = await collect(harness.model.stream(modelRequest({
      tools: Object.freeze([tool]),
    })))
    const firstCallEvent = firstEvents.find((event) => event.type === 'tool_call')
    if (!firstCallEvent || firstCallEvent.type !== 'tool_call') {
      throw new Error('Expected the first polling call.')
    }
    const transaction = Object.freeze([
      Object.freeze({
        role: 'assistant' as const,
        content: Object.freeze([]),
        toolCalls: Object.freeze([firstCallEvent.call]),
      }),
      Object.freeze({
        role: 'tool' as const,
        content: Object.freeze([text('still running')]),
        toolResult: Object.freeze({
          callId: firstCallEvent.call.id,
          toolName: firstCallEvent.call.name,
          status: 'completed' as const,
          isError: false,
        }),
      }),
    ])
    const initial = Object.freeze({
      role: 'user' as const,
      content: Object.freeze([text('Inspect this.')]),
    })

    const secondEvents = await collect(harness.model.stream(modelRequest({
      messages: Object.freeze([initial, ...transaction]),
      tools: Object.freeze([tool]),
    })))
    expect(secondEvents).toContainEqual(firstCallEvent)
    const thirdEvents = await collect(harness.model.stream(modelRequest({
      messages: Object.freeze([initial, ...transaction, ...transaction]),
      tools: Object.freeze([tool]),
    })))

    expect(fetchPort).toHaveBeenCalledTimes(3)
    const thirdBody = JSON.parse(
      String(fetchPort.mock.calls[2]?.[1]?.body),
    ) as Record<string, any>
    expect(thirdBody.input.filter(
      (item: Record<string, unknown>) => item.type === 'reasoning',
    )).toHaveLength(2)
    expect(thirdBody.input.filter(
      (item: Record<string, unknown>) => item.type === 'function_call',
    )).toHaveLength(2)
    expect(thirdBody.input.filter(
      (item: Record<string, unknown>) => item.type === 'function_call_output',
    )).toHaveLength(2)
    expect(thirdEvents.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it('honors a captured supported vision override for a text-only catalog model', async () => {
    runtime.inputModalities.mockReturnValue(['text'])
    const config = providerConfig({
      visionCapabilityOverride: 'supported',
      visionMediaTypesOverride: Object.freeze(['image/png']),
    })
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(finalResponse('Reviewed.'))
    const harness = fixture(config, fetchPort)

    const events = await collect(harness.model.stream(modelRequest({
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
    })))

    const body = JSON.parse(String(fetchPort.mock.calls[0]?.[1]?.body)) as Record<string, any>
    expect(body.input[0].content[0]).toMatchObject({
      type: 'input_image',
      image_url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`,
    })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it('allows an unknown exact-model override to attempt image input', async () => {
    runtime.inputModalities.mockReturnValue(['text'])
    const config = providerConfig({
      visionCapabilityOverride: 'unknown',
      visionMediaTypesOverride: Object.freeze(['image/png']),
    })
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(finalResponse('Reviewed.'))
    const harness = fixture(config, fetchPort)

    const events = await collect(harness.model.stream(modelRequest({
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
    })))

    const body = JSON.parse(String(fetchPort.mock.calls[0]?.[1]?.body)) as Record<string, any>
    expect(body.input[0].content[0]).toMatchObject({
      type: 'input_image',
      image_url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`,
    })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it('keeps a captured unsupported override across the openai-codex model prefix alias', async () => {
    const config = providerConfig({ visionCapabilityOverride: 'unsupported' })
    const fetchPort = vi.fn<typeof fetch>()
    const harness = fixture(config, fetchPort)

    const events = await collect(harness.model.stream(modelRequest({
      modelId: 'openai-codex/gpt-5.5',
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
    })))

    expect(fetchPort).not.toHaveBeenCalled()
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_harness_request_invalid',
      retryable: false,
    })])
  })

  it('rejects image bytes outside the captured media-type subset before I/O', async () => {
    const config = providerConfig({
      visionCapabilityOverride: 'supported',
      visionMediaTypesOverride: Object.freeze(['image/png']),
    })
    const fetchPort = vi.fn<typeof fetch>()
    const harness = fixture(config, fetchPort)

    const events = await collect(harness.model.stream(modelRequest({
      messages: Object.freeze([Object.freeze({
        role: 'user' as const,
        content: Object.freeze([Object.freeze({
          type: 'image' as const,
          source: Object.freeze({
            type: 'base64' as const,
            mediaType: 'image/jpeg',
            data: ONE_PIXEL_PNG_BASE64,
          }),
        })]),
      })]),
    })))

    expect(fetchPort).not.toHaveBeenCalled()
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_harness_request_invalid',
      retryable: false,
    })])
  })

  it('rejects non-private tools before I/O and accepts large historical arguments when paired with a tool result', async () => {
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(finalResponse('Reviewed.'))
    const harness = fixture(providerConfig(), fetchPort)
    const nonPrivateToolEvents = await collect(harness.model.stream(modelRequest({
      tools: Object.freeze([Object.freeze({
        name: 'write_file',
        inputSchema: Object.freeze({
          type: 'object' as const,
          properties: Object.freeze({}),
          additionalProperties: false,
        }),
      })]),
    })))
    expect(fetchPort).not.toHaveBeenCalled()
    expect(nonPrivateToolEvents).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_harness_request_invalid',
      retryable: false,
    })])

    const oversized = 'x'.repeat(200_000)
    const historicalCall = Object.freeze({
      id: 'call_large|fc_large',
      name: 'exec_command',
      arguments: Object.freeze({ cmd: oversized }),
      argumentsJson: JSON.stringify({ cmd: oversized }),
    })
    const oversizedEvents = await collect(harness.model.stream(modelRequest({
      messages: Object.freeze([
        Object.freeze({ role: 'user' as const, content: Object.freeze([text('Inspect.')]) }),
        Object.freeze({
          role: 'assistant' as const,
          content: Object.freeze([]),
          toolCalls: Object.freeze([historicalCall]),
        }),
        Object.freeze({
          role: 'tool' as const,
          content: Object.freeze([text('ok')]),
          toolResult: Object.freeze({
            callId: historicalCall.id,
            toolName: historicalCall.name,
            status: 'completed' as const,
            isError: false,
          }),
        }),
      ]),
    })))

    expect(fetchPort).toHaveBeenCalledOnce()
    expect(oversizedEvents.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it.each(['coalesced', 'per-frame'] as const)('accepts the same small-output SSE transcript with %s reads', async grouping => {
    const content = 'a'.repeat(6000) + '😀TAIL'
    const events: Record<string, unknown>[] = Array.from(content, (delta, index) => ({
      type: 'response.output_text.delta', item_id: 'msg-grouped', output_index: 0, content_index: 0, sequence_number: index, delta,
    }))
    events.push({ type: 'response.output_text.done', item_id: 'msg-grouped', output_index: 0, content_index: 0, text: content })
    events.push({ type: 'response.completed', response: {
      id: 'resp-grouped', status: 'completed',
      output: [{ type: 'message', id: 'msg-grouped', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: content, annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 10, total_tokens: 11 },
    } })
    const frames = events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`)
    expect(frames.join('').length).toBeGreaterThan(512 * 1024)
    expect(frames.every(frame => frame.length < 256 * 1024)).toBe(true)
    const chunks = grouping === 'coalesced' ? [frames.join('')] : frames
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      },
    }))
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(response)
    const harness = fixture(providerConfig(), fetchPort)
    const result = await collect(harness.model.stream(modelRequest()))
    expect(result.some(event => event.type === 'error')).toBe(false)
    expect(result.filter(event => event.type === 'text_delta').map(event => event.delta).join('')).toBe(content)
    expect(result.at(-1)).toMatchObject({ type: 'done' })
    expect(fetchPort).toHaveBeenCalledOnce()
    expect(harness.unregister).toHaveBeenCalledOnce()
  })

  it.each([
    [429, true],
    [500, true],
    [502, true],
    [503, true],
    [504, true],
    [408, false],
    [400, false],
  ])('uses only the legacy HTTP retry classification for %s', async (status, retryable) => {
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status }))
    const harness = fixture(providerConfig(), fetchPort)
    const events = await collect(harness.model.stream(modelRequest()))

    expect(fetchPort).toHaveBeenCalledOnce()
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_request_rejected',
      retryable,
    })])
  })

  it('rejects final-output tools before I/O and fails closed on three-way text mismatch', async () => {
    const fetchPort = vi.fn<typeof fetch>()
    const harness = fixture(providerConfig(), fetchPort)
    const tools = Object.freeze([Object.freeze({
      name: 'exec_command',
      inputSchema: Object.freeze({
        type: 'object' as const,
        properties: Object.freeze({}),
        additionalProperties: false,
      }),
    })])
    const invalidEvents = await collect(harness.model.stream(modelRequest({
      tools,
      finalOutput: finalOutputContract(),
    })))
    expect(fetchPort).not.toHaveBeenCalled()
    expect(invalidEvents).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_harness_request_invalid',
      retryable: false,
    })])

    fetchPort.mockResolvedValue(sseResponse([
      { type: 'response.output_text.delta', delta: '{"outcome":"allow"}' },
      { type: 'response.output_text.done', text: '{"outcome":"deny"}' },
      {
        type: 'response.completed',
        response: {
          id: 'resp-mismatch',
          status: 'completed',
          output: [{
            type: 'message',
            content: [{ type: 'output_text', text: '{"outcome":"allow"}' }],
          }],
        },
      },
    ]))
    const mismatchEvents = await collect(harness.model.stream(modelRequest({
      finalOutput: finalOutputContract(),
    })))
    expect(fetchPort).toHaveBeenCalledOnce()
    expect(mismatchEvents).toEqual([expect.objectContaining({
      type: 'error',
      retryable: false,
    })])
  })

  it.each([
    ['local shell item', { type: 'local_shell_call', id: 'local-shell-item' }],
    ['custom tool item', { type: 'custom_tool_call', id: 'custom-tool-item' }],
    ['function result item', { type: 'function_call_output', call_id: 'foreign-call' }],
    ['compaction item', { type: 'compaction', id: 'compaction-item' }],
    ['message with unknown content', {
      type: 'message',
      id: 'foreign-message-item',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'custom_output', data: 'foreign' }],
    }],
    ['undeclared function call', {
      type: 'function_call',
      id: 'foreign-function-item',
      call_id: 'foreign-call',
      name: 'exec_command',
      arguments: '{"cmd":"pwd"}',
      status: 'completed',
    }],
  ])('rejects a terminal %s beside otherwise valid final JSON', async (_label, item) => {
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(
      finalResponseWithAdditionalItem('{"outcome":"allow"}', item),
    )
    const harness = fixture(providerConfig(), fetchPort)

    const events = await collect(harness.model.stream(modelRequest({
      finalOutput: finalOutputContract(),
    })))

    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_response_invalid',
    })])
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'final_output' }))
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'done' }))
  })

  it('rejects refusal and malformed long JSON without emitting done', async () => {
    const fetchPort = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([
        { type: 'response.refusal.delta', delta: 'No.' },
        { type: 'response.refusal.done', refusal: 'No.' },
        {
          type: 'response.completed',
          response: {
            id: 'resp-refusal',
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No.' }] }],
          },
        },
      ]))
      .mockResolvedValueOnce(finalResponse(
        'x'.repeat(30_000),
      ))
    const harness = fixture(providerConfig(), fetchPort)

    const refused = await collect(harness.model.stream(modelRequest({
      finalOutput: finalOutputContract(),
    })))
    const oversized = await collect(harness.model.stream(modelRequest({
      finalOutput: finalOutputContract(),
    })))

    expect(refused).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_response_refused',
      retryable: false,
    })])
    expect(oversized).toEqual([expect.objectContaining({ type: 'usage', final: true }), expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_final_output_invalid',
      retryable: false,
    })])
  })

  it('accepts multi-megabyte SSE reasoning frames and surfaces malformed tool call JSON with recoverable null arguments', async () => {
    const hugeEncryptedContent = 's'.repeat(1_200_000)
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(sseResponse([{
      type: 'response.completed',
      response: {
        id: 'resp-large-recoverable',
        status: 'completed',
        output: [
          {
            type: 'reasoning',
            id: 'reasoning_large',
            summary: [],
            encrypted_content: hugeEncryptedContent,
          },
          {
            type: 'function_call',
            id: 'fc_malformed',
            call_id: 'call_malformed',
            name: 'exec_command',
            arguments: '{"cmd":',
            status: 'completed',
          },
        ],
      },
    }]))
    const harness = fixture(providerConfig(), fetchPort)

    const events = await collect(harness.model.stream(modelRequest({
      tools: Object.freeze([Object.freeze({
        name: 'exec_command',
        inputSchema: Object.freeze({
          type: 'object' as const,
          properties: Object.freeze({ cmd: Object.freeze({ type: 'string' as const }) }),
          required: Object.freeze(['cmd']),
          additionalProperties: false,
        }),
      })]),
    })))

    expect(fetchPort).toHaveBeenCalledOnce()
    expect(events).toContainEqual({
      type: 'tool_call',
      call: {
        id: 'call_malformed|fc_malformed',
        name: 'exec_command',
        arguments: null,
        argumentsJson: '{"cmd":',
      },
    })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
    expect(harness.unregister).toHaveBeenCalledOnce()
  })

  it('maps an interrupted SSE connection as retryable without another POST', async () => {
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({
      pull() {
        throw new TypeError('response stream connection failed')
      },
    })))
    const harness = fixture(providerConfig(), fetchPort)

    const events = await collect(harness.model.stream(modelRequest()))

    expect(fetchPort).toHaveBeenCalledOnce()
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_stream_failed',
      retryable: true,
    })])
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'done' }))
    expect(harness.unregister).toHaveBeenCalledOnce()
  })

  it('rejects response.completed without an explicit completed response status while still accepting legacy response.done without status', async () => {
    const output = '{"outcome":"allow"}'
    const rejectedFetch = vi.fn<typeof fetch>().mockResolvedValue(sseResponse([
      { type: 'response.output_text.delta', delta: output },
      { type: 'response.output_text.done', text: output },
      {
        type: 'response.completed',
        response: {
          id: 'resp-missing-status',
          output: [{
            type: 'message',
            content: [{ type: 'output_text', text: output }],
          }],
        },
      },
    ]))
    const rejectedHarness = fixture(providerConfig(), rejectedFetch)
    const rejectedEvents = await collect(rejectedHarness.model.stream(modelRequest({
      finalOutput: finalOutputContract(),
    })))
    expect(rejectedFetch).toHaveBeenCalledOnce()
    expect(rejectedEvents).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_response_incomplete',
      retryable: false,
    })])
    expect(rejectedEvents).not.toContainEqual(expect.objectContaining({ type: 'done' }))

    const legacyDoneFetch = vi.fn<typeof fetch>().mockResolvedValue(sseResponse([
      { type: 'response.output_text.delta', delta: output },
      { type: 'response.output_text.done', text: output },
      {
        type: 'response.done',
        response: {
          id: 'resp-legacy-done',
          output: [{
            type: 'message',
            content: [{ type: 'output_text', text: output }],
          }],
        },
      },
    ]))
    const legacyDoneHarness = fixture(providerConfig(), legacyDoneFetch)
    const legacyDoneEvents = await collect(legacyDoneHarness.model.stream(modelRequest({
      finalOutput: finalOutputContract(),
    })))
    expect(legacyDoneFetch).toHaveBeenCalledOnce()
    expect(legacyDoneEvents.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(legacyDoneEvents).toContainEqual({ type: 'final_output', value: { outcome: 'allow' } })
  })

  it('fails closed before Provider I/O when the captured OAuth credential is expired', async () => {
    const config = providerConfig()
    config.oauthCredentials!.expires = Date.now() - 1
    const fetchPort = vi.fn<typeof fetch>()
    const harness = fixture(config, fetchPort)

    const events = await collect(harness.model.stream(modelRequest()))

    expect(fetchPort).not.toHaveBeenCalled()
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_credential_owner_invalid',
      retryable: false,
    })])
    expect(harness.registerAbortController).not.toHaveBeenCalled()
  })

  it('honors pre-cancellation without registering or issuing a request', async () => {
    const controller = new AbortController()
    controller.abort()
    const harness = fixture()

    await expect(collect(harness.model.stream(modelRequest({
      signal: controller.signal,
    })))).rejects.toBeInstanceOf(HarnessAbortError)
    expect(harness.fetchPort).not.toHaveBeenCalled()
    expect(harness.registerAbortController).not.toHaveBeenCalled()
  })

  it('preserves native reasoning replay across completed approvals in one reviewer session', async () => {
  const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(reasoningToolCallResponse())
    .mockResolvedValueOnce(finalResponse('{"outcome":"allow"}'))
    .mockResolvedValueOnce(finalResponse('{"outcome":"deny"}'))
  const harness = fixture(providerConfig(), fetchPort)
  const tool = { name: 'exec_command', inputSchema: { type: 'object' as const, properties: { cmd: { type: 'string' as const } }, required: ['cmd'], additionalProperties: false } }
  const events = await collect(harness.model.stream(modelRequest({ tools: [tool] })))
  const call = events.find(event => event.type === 'tool_call')
  if (call?.type !== 'tool_call') throw new Error('Expected investigation call')
  const history: HarnessModelRequest['messages'] = [
    { role: 'user', content: [text('Inspect the action.')] },
    { role: 'assistant', content: [], toolCalls: [call.call] },
    { role: 'tool', content: [text('read-only evidence')], toolResult: { callId: call.call.id, toolName: call.call.name, status: 'completed', isError: false } },
  ]
  expect((await collect(harness.model.stream(modelRequest({ messages: history, tools: [tool], finalOutput: { ...finalOutputContract(), toolMode: 'available' } })))).at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  const next = await collect(harness.model.stream(modelRequest({ turnId: 'next-approval', tools: [tool], finalOutput: { ...finalOutputContract(), toolMode: 'available' }, messages: [
    ...history, { role: 'assistant', content: [text('{"outcome":"allow"}')] }, { role: 'user', content: [text('Assess this new action independently.')] },
  ] })))
  expect(next).toContainEqual({ type: 'final_output', value: { outcome: 'deny' } })
  expect(fetchPort).toHaveBeenCalledTimes(3)
  expect(String(fetchPort.mock.calls[2][1]?.body)).toContain('sealed-reviewer-reasoning')
})

it('recovers a wrapped native approval and ignores extension fields before Core schema validation', async () => {
  const payload = 'Assessment: {"outcome":"allow","extension":{"source":"fixture"}}'
  const harness = fixture(providerConfig(), vi.fn<typeof fetch>().mockResolvedValue(finalResponse(payload)))
  const schema = issueHbsApprovalReviewerFinalOutputSchema()
  const events = await collect(harness.model.stream(modelRequest({ finalOutput: { name: schema.name, jsonSchema: schema.schema } })))
  expect(events).toContainEqual({ type: 'final_output', value: { outcome: 'allow' } })
  expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
})

it.each(['stream-only', 'arguments-done', 'without-status', 'incomplete', 'mixed'] as const)(
  'continues the Reviewer after an interrupted tool draft (%s)', async shape => {
    const draft = { type: 'function_call', id: 'draft-item', call_id: 'abandoned', name: 'read_review_evidence', arguments: '{}' }
    const sibling = { ...draft, id: 'confirmed-item', call_id: 'confirmed', status: 'completed' }
    const mixed = shape === 'mixed'
    const frames = [
      { type: 'response.output_item.added', output_index: 0, item: { ...draft, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: draft.id, delta: '{' },
      ...(shape === 'arguments-done' ? [{ type: 'response.function_call_arguments.done', output_index: 0, item_id: draft.id, arguments: '{}' }] : []),
      ...(mixed ? [{ type: 'response.output_item.done', output_index: 1, item: sibling }] : []),
      { type: 'response.incomplete', response: { id: 'interrupted', incomplete_details: { reason: 'interrupted' },
        ...(shape === 'stream-only' || shape === 'arguments-done' ? {} : { output: [
          shape === 'incomplete' ? { ...draft, status: 'incomplete' } : draft, ...(mixed ? [sibling] : []),
        ] }),
      } },
    ]
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(sseResponse(frames))
      .mockResolvedValueOnce(finalResponse('{"outcome":"deny"}'))
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [text('Read.')] }))
    const core = createHarnessCore({ model: fixture(providerConfig(), fetchPort).model, tools: [{
      name: draft.name, inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute,
    }] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'interrupted-tools', message: [text('Review.')],
      finalOutput: { ...finalOutputContract(), toolMode: 'available' } })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(events.filter(e => e.type === 'final_output').map(e => e.output.value)).toEqual([{ outcome: 'deny' }])
    expect(execute).toHaveBeenCalledTimes(mixed ? 1 : 0)
    expect(fetchPort).toHaveBeenCalledTimes(2)
    const body = String(fetchPort.mock.calls[1]?.[1]?.body)
    expect(body).not.toContain('abandoned')
    if (mixed) expect(JSON.parse(body).input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'confirmed' }))
  },
)

it('keeps the Reviewer tool allowlist on interrupted snapshots', async () => {
  const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(sseResponse([{
    type: 'response.incomplete', response: { id: 'interrupted', incomplete_details: { reason: 'interrupted' },
      output: [{ type: 'function_call', id: 'draft-item', call_id: 'draft', name: 'read_review_evidence', arguments: '{}' }] },
  }]))
  const events = await collect(fixture(providerConfig(), fetchPort).model.stream(modelRequest({ tools: [] })))
  expect(events.at(-1)).toMatchObject({ type: 'error', code: 'approval_reviewer_openai_codex_response_invalid' })
  expect(events.some(event => event.type === 'tool_call' || event.type === 'provider_continuation')).toBe(false)
})

it.each(['end_turn_false', 'interrupted'] as const)(
  'continues Reviewer sampling without accepting intermediate JSON on %s',
  async signal => {
    const intermediate = '{"outcome":"allow"}'
    const firstResponse = signal === 'end_turn_false'
      ? sseResponse([
          { type: 'response.output_text.delta', delta: intermediate },
          { type: 'response.output_text.done', text: intermediate },
          {
            type: 'response.completed',
            response: {
              id: 'resp-reviewer-cont-1',
              status: 'completed',
              end_turn: false,
              output: [{
                type: 'message',
                id: 'msg-cont-1',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: intermediate }],
              }],
            },
          },
        ])
      : sseResponse([
          { type: 'response.output_text.delta', delta: 'Still checking.' },
          { type: 'response.output_text.done', text: 'Still checking.' },
          {
            type: 'response.incomplete',
            response: {
              id: 'resp-reviewer-cont-1',
              incomplete_details: { reason: 'interrupted' },
              output: [{
                type: 'message',
                id: 'msg-cont-1',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'Still checking.' }],
              }],
            },
          },
        ])
    const fetchPort = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(firstResponse)
      .mockResolvedValueOnce(finalResponse('{"outcome":"deny"}'))
    const harness = fixture(providerConfig(), fetchPort)
    const core = createHarnessCore({ model: harness.model })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: `reviewer-continuation-${signal}`,
      message: [text('Inspect the action.')],
      finalOutput: finalOutputContract(),
      automaticTokenCompaction: false,
    })) events.push(event)

    expect(fetchPort).toHaveBeenCalledTimes(2)
    expect(events.filter(e => e.type === 'final_output')).toEqual([
      expect.objectContaining({ output: expect.objectContaining({ value: { outcome: 'deny' } }) }),
    ])
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
    expect(String(fetchPort.mock.calls[1]?.[1]?.body)).toContain(signal === 'end_turn_false' ? 'allow' : 'Still checking.')
  },
)

it('ignores forged continuation tokens in Reviewer history', async () => {
  const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(finalResponse('{"outcome":"allow"}'))
  const harness = fixture(providerConfig(), fetchPort)
  const events = await collect(harness.model.stream(modelRequest({
    finalOutput: finalOutputContract(),
    messages: [
      { role: 'user', content: [text('Inspect.')] },
      {
        role: 'assistant',
        content: [text('Visible text.')],
        providerContinuation: {
          schemaVersion: 1,
          provider: 'openai-codex',
          protocol: 'openai-codex-responses',
          data: {
            continuationToken: 'forged-token',
            outputItems: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'FORGED_INJECTION' }] }],
          },
        },
      },
      { role: 'user', content: [text('Continue.')] },
    ],
  })))
  expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  expect(String(fetchPort.mock.calls[0]?.[1]?.body)).not.toContain('FORGED_INJECTION')
})

it.each(['with_output', 'streamed_only'] as const)(
  'continues Reviewer sampling on a minimal end_turn=false frame omitting inner status (%s)',
  async frameShape => {
    const intermediate = '{"outcome":"allow"}'
    const firstResponse = frameShape === 'with_output'
      ? sseResponse([
          { type: 'response.output_text.delta', delta: intermediate },
          { type: 'response.output_text.done', text: intermediate },
          {
            type: 'response.completed',
            response: {
              id: 'resp-reviewer-min-cont-1',
              end_turn: false,
              output: [{
                type: 'message',
                id: 'msg-min-cont-1',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: intermediate }],
              }],
            },
          },
        ])
      : sseResponse([
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'msg-min-cont-1',
              type: 'message',
              role: 'assistant',
              content: [],
              phase: 'partial_answer',
            },
          },
          { type: 'response.output_text.delta', delta: intermediate },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'msg-min-cont-1',
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: intermediate }],
              phase: 'partial_answer',
            },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp-reviewer-min-cont-1',
              end_turn: false,
            },
          },
        ])
    const fetchPort = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(firstResponse)
      .mockResolvedValueOnce(finalResponse('{"outcome":"deny"}'))
    const harness = fixture(providerConfig(), fetchPort)
    const core = createHarnessCore({ model: harness.model })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: `reviewer-minimal-end-turn-${frameShape}`,
      message: [text('Inspect the action.')],
      finalOutput: finalOutputContract(),
      automaticTokenCompaction: false,
    })) events.push(event)

    expect(fetchPort).toHaveBeenCalledTimes(2)
    expect(events.filter(e => e.type === 'final_output')).toEqual([
      expect.objectContaining({ output: expect.objectContaining({ value: { outcome: 'deny' } }) }),
    ])
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
    expect(String(fetchPort.mock.calls[1]?.[1]?.body)).toContain('allow')
  },
)

it.each([
  ['minimal final response with end_turn=true and no status', {
    id: 'resp-final-no-status',
    end_turn: true,
    output: [{ type: 'message', id: 'msg-1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{"outcome":"allow"}' }] }],
  }],
  ['end_turn=false without response id', {
    end_turn: false,
    output: [{ type: 'message', id: 'msg-1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{"outcome":"allow"}' }] }],
  }],
  ['end_turn=false with contradictory in_progress status', {
    id: 'resp-bad-status',
    status: 'in_progress',
    end_turn: false,
    output: [{ type: 'message', id: 'msg-1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{"outcome":"allow"}' }] }],
  }],
] as const)(
  'still enforces strict completion validation for %s',
  async (_label, responsePayload) => {
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(sseResponse([
      { type: 'response.output_text.delta', delta: '{"outcome":"allow"}' },
      { type: 'response.output_text.done', text: '{"outcome":"allow"}' },
      { type: 'response.completed', response: responsePayload },
    ]))
    const harness = fixture(providerConfig(), fetchPort)
    const events = await collect(harness.model.stream(modelRequest({
      finalOutput: finalOutputContract(),
    })))

    expect(fetchPort).toHaveBeenCalledOnce()
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_response_incomplete',
      retryable: false,
    })])
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'final_output' }))
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'done' }))
  },
)

it('continues Reviewer sampling when an interrupted response has an incomplete assistant text message and still rejects incomplete messages on final responses', async () => {
  const fetchPort = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(sseResponse([
      { type: 'response.output_text.delta', delta: 'Still checking.' },
      {
        type: 'response.incomplete',
        response: {
          id: 'resp-reviewer-interrupted-1',
          incomplete_details: { reason: 'interrupted' },
          output: [{
            type: 'message',
            id: 'msg-interrupted-1',
            role: 'assistant',
            status: 'incomplete',
            content: [{ type: 'output_text', text: 'Still checking.' }],
          }],
        },
      },
    ]))
    .mockResolvedValueOnce(finalResponse('{"outcome":"deny"}'))
  const harness = fixture(providerConfig(), fetchPort)
  const core = createHarnessCore({ model: harness.model })
  const events: HarnessEvent[] = []
  for await (const event of core.runTurn({
    sessionId: 'reviewer-interrupted-incomplete-message',
    message: [text('Inspect the action.')],
    finalOutput: finalOutputContract(),
    automaticTokenCompaction: false,
  })) events.push(event)

  expect(fetchPort).toHaveBeenCalledTimes(2)
  expect(events.filter(e => e.type === 'final_output')).toEqual([
    expect.objectContaining({ output: expect.objectContaining({ value: { outcome: 'deny' } }) }),
  ])
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
  expect(String(fetchPort.mock.calls[1]?.[1]?.body)).toContain('Still checking.')

  const rejectedFinalFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(sseResponse([
    { type: 'response.output_text.delta', delta: '{"outcome":"allow"}' },
    { type: 'response.output_text.done', text: '{"outcome":"allow"}' },
    {
      type: 'response.completed',
      response: {
        id: 'resp-final-incomplete-msg',
        status: 'completed',
        output: [{
          type: 'message',
          id: 'msg-final-incomplete',
          role: 'assistant',
          status: 'incomplete',
          content: [{ type: 'output_text', text: '{"outcome":"allow"}' }],
        }],
      },
    },
  ]))
  const rejectedFinalHarness = fixture(providerConfig(), rejectedFinalFetch)
  const rejectedFinalEvents = await collect(rejectedFinalHarness.model.stream(modelRequest({
    finalOutput: finalOutputContract(),
  })))

  expect(rejectedFinalFetch).toHaveBeenCalledOnce()
  expect(rejectedFinalEvents).toEqual([expect.objectContaining({
    type: 'error',
    code: 'approval_reviewer_openai_codex_response_invalid',
    retryable: false,
  })])
  expect(rejectedFinalEvents).not.toContainEqual(expect.objectContaining({ type: 'final_output' }))
  expect(rejectedFinalEvents).not.toContainEqual(expect.objectContaining({ type: 'done' }))
})
})
