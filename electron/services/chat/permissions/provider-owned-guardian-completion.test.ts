// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { clearMainContextCapabilitySnapshotForTest, replaceMainContextCapabilitySnapshot } from '../../providers/capabilities/main-context-capability-registry'

const reviewerEnvironmentIssuance = vi.hoisted(() => ({
  environments: new WeakSet<object>(),
}))

vi.mock(
  '../../tools/permissions/approval-reviewer-read-only-environment',
  async (importOriginal) => {
    const actual = await importOriginal<typeof import(
      '../../tools/permissions/approval-reviewer-read-only-environment'
    )>()
    return {
      ...actual,
      isIssuedApprovalReviewerReadOnlyEnvironment(value: unknown) {
        return Boolean(value)
          && typeof value === 'object'
          && reviewerEnvironmentIssuance.environments.has(value as object)
      },
    }
  },
)

import type {
  HarnessModel,
  HarnessModelEvent,
  HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import {
  issueHbsApprovalReviewerFinalOutputSchema
} from '../../providers/protocol/provider-final-output-schema'
import type { HarnessCoreSessionModelLeaseInput } from '../../ai/provider-manager-harness-core-model'
import type {
  ChatChunk,
} from '../../ai/types'
import type { HbsApprovalReviewerOwnerSnapshot } from '../../tools/permissions/approval-review-turn-binding'
import type { ApprovalReviewerReadOnlyEnvironment } from '../../tools/permissions/approval-reviewer-read-only-environment'
import type { HbsApprovalReviewerCompletionRequest } from '../../tools/permissions/approval-reviewer'
import {
  completeProviderOwnedGuardianSampling,
  createProviderOwnedGuardianCompletionOwner,
  type ProviderOwnedGuardianCompletionManager
} from './provider-owned-guardian-completion'
import { createResponsesHarnessModel } from '../../providers/openai-responses/harness-model'
import type { OpenAIResponsesStreamEvent } from '../../providers/openai-responses/index'
import type { ResponsesHarnessModelTransport } from '../../providers/openai-responses/harness-model'
import OpenAI from 'openai'
import { createServer } from 'node:http'
import type { ProviderToolCallReferenceProtocol } from '@shared/providers/providerToolCallReferenceContract'
import { createOpenAICompatibleHarnessModel } from '../../providers/openai-compatible/openai-compatible-harness-model'
import { chunk, completionCreateMock, completionStream, createModelWithClient } from '../../providers/openai-compatible/test-support/harness-model-fixture'
import { summarizeApprovalUsage } from '@shared/permissions/approvalReviewUsage'
import { createApprovalReviewDiagnostics } from '../../tools/permissions/approval-review-diagnostics'
import { reportApprovalReview, withApprovalReviewDisplay } from '../../tools/permissions/approval-review-display'
import { readToolCallApprovalReview } from '@shared/runtime/readback/toolCallDisplay'

function owner(
  providerId = 'private-provider',
  model = 'hbs-user-model',
): HbsApprovalReviewerOwnerSnapshot {
  return Object.freeze({
    executionRoute: Object.freeze({
      kind: 'direct_model' as const,
      backendType: 'native_agent' as const,
      providerId,
      modelId: model,
      authOwner: 'host' as const,
    }),
    providerConfig: Object.freeze({
      provider: providerId,
      model,
      apiKey: 'captured-user-key',
      baseUrl: `https://${providerId}.example/v1`,
    }),
    digest: `sha256:${'a'.repeat(64)}` as const,
  })
}

function openAIWireOwner(): HbsApprovalReviewerOwnerSnapshot {
  const snapshot = owner('openai', 'gpt-5')
  return Object.freeze({
    ...snapshot,
    providerConfig: Object.freeze({
      ...snapshot.providerConfig,
      baseUrl: 'https://api.openai.com/v1',
    }),
  })
}

function managerHarness(input: Readonly<{
  model?: HarnessModel
  leaseError?: ChatChunk
  providerName?: string
  toolCallReferenceProtocol?: ProviderToolCallReferenceProtocol
}>) {
  const configureForExecutionRoute = vi.fn()
  const getSessionProviderName = vi.fn(() => (
    input.providerName ?? 'openai-compatible-test'
  ))
  const destroyAll = vi.fn()
  const release = vi.fn()
  const acquireHarnessCoreSessionModelLease = vi.fn((_input: Readonly<HarnessCoreSessionModelLeaseInput>) => ({
    toolCallReferenceProtocol: input.toolCallReferenceProtocol,
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.leaseError === undefined ? {} : { error: input.leaseError }),
    release,
  }))
  const sendRoutedMessage = vi.fn()
  const manager = {
    configureForExecutionRoute,
    getSessionProviderName,
    acquireHarnessCoreSessionModelLease,
    destroyAll,
  } satisfies ProviderOwnedGuardianCompletionManager
  return {
    manager,
    configureForExecutionRoute,
    getSessionProviderName,
    sendRoutedMessage,
    acquireHarnessCoreSessionModelLease,
    release,
    destroyAll,
  }
}

function issuedReviewerEnvironment(output = 'read-only-result'): ApprovalReviewerReadOnlyEnvironment {
  const environment = Object.freeze({
    owner: 'main-approval-reviewer' as const,
    sessionId: 'parent-session',
    parentTurnId: 'parent-turn',
    workspaceRoot: 'D:\\workspace',
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    network: 'parent-restricted-or-offline' as const,
    execute: vi.fn(async () => Object.freeze({
      result: Object.freeze({
        status: 'completed' as const,
        providerData: Object.freeze({ output }),
      }),
    })),
    close: vi.fn(async () => undefined),
  }) satisfies ApprovalReviewerReadOnlyEnvironment
  reviewerEnvironmentIssuance.environments.add(environment)
  return environment
}

function approvalReviewerRequest(input: Readonly<{
  requestId: string
  reviewerOwner: Readonly<HbsApprovalReviewerOwnerSnapshot>
  reviewerReadOnlyEnvironment: Readonly<ApprovalReviewerReadOnlyEnvironment>
  allowedTools: HbsApprovalReviewerCompletionRequest['allowedTools']
  userPrompt?: string
}>): HbsApprovalReviewerCompletionRequest {
  return Object.freeze({
    requestId: input.requestId,
    sessionId: 'parent-session',
    systemPrompt: 'Review policy.',
    userPrompt: input.userPrompt ?? 'Review action.',
    signal: new AbortController().signal,
    allowedTools: Object.freeze([...input.allowedTools]),
    reviewerReadOnlyEnvironment: input.reviewerReadOnlyEnvironment,
    finalOutputJsonSchema: issueHbsApprovalReviewerFinalOutputSchema(),
    model: input.reviewerOwner.executionRoute.modelId,
    reviewerOwner: input.reviewerOwner,
  })
}

describe('Provider-owned Guardian completion', () => {
  afterEach(clearMainContextCapabilitySnapshotForTest)

  it.each(['xai', 'openai'])('carries a real %s Responses tool transaction and structured decision in one approval turn', async provider => {
    const reviewerOwner = owner(provider, provider === 'xai' ? 'grok-4.7' : 'gpt-5')
    const environment = issuedReviewerEnvironment()
    const progress = vi.fn<NonNullable<HbsApprovalReviewerCompletionRequest['onProgress']>>()
    const request = { ...approvalReviewerRequest({ requestId: `responses-${provider}`, reviewerOwner, reviewerReadOnlyEnvironment: environment, allowedTools: ['exec_command'] }), onProgress: progress }
    const stream = vi.fn(async (_request: Parameters<ResponsesHarnessModelTransport['stream']>[0]) => {
      const first = stream.mock.calls.length === 1
      const content = `Assessment: ${JSON.stringify({ outcome: 'allow', provider_note: 'ignored extension' })}`
      const output = first
        ? [{ id: 'item-read', type: 'function_call', call_id: 'read-current', name: 'exec_command', arguments: '{"cmd":"Get-Location"}', status: 'completed' }]
        : [{ id: 'item-answer', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content, annotations: [] }] }]
      const events = [
        ...(!first ? [{ type: 'response.output_text.delta', delta: content, item_id: 'item-answer', output_index: 0, content_index: 0 }, { type: 'response.output_text.done', text: content, item_id: 'item-answer', output_index: 0, content_index: 0 }] : []),
        { type: 'response.completed', response: { id: `response-${first ? 1 : 2}`, object: 'response', created_at: 1, model: reviewerOwner.executionRoute.modelId, status: 'completed', output, output_text: first ? '' : content, error: null, incomplete_details: null, usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20, input_tokens_details: { cached_tokens: 5, cache_write_tokens: 3 }, output_tokens_details: { reasoning_tokens: 7 } } } },
      ]
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event as unknown as OpenAIResponsesStreamEvent } }
    })
    const model = createResponsesHarnessModel({ getConfig: () => ({ ...reviewerOwner.providerConfig, ...(provider === 'xai' ? { baseUrl: 'https://api.x.ai/v1' } : {}) }), getTransport: () => ({ stream }), registerAbortController: () => vi.fn() })
    const harness = managerHarness({ model })
    await expect(completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request }, { managerFactory: () => harness.manager, nonce: 'wire' })).resolves.toBe('{"outcome":"allow"}')
    expect(stream).toHaveBeenCalledTimes(2)
    expect(environment.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolName: 'exec_command', args: { cmd: 'Get-Location' } }))
    const bodies = stream.mock.calls.map(args => args[0])
    expect(bodies.every(body => body.reasoning?.effort === 'low')).toBe(true)
    expect(bodies.every(body => JSON.stringify(body).includes('json_schema'))).toBe(true)
    expect(JSON.stringify(bodies[1])).toContain('read-only-result')
    const reports = progress.mock.calls.flatMap(([value]) => value.modelUsage ? [{ ...value.modelUsage, tokens: value.modelUsage.tokens ?? {}, final: value.modelUsage.final ?? false, attempt: 1, provider }] : [])
    expect(summarizeApprovalUsage(reports)).toMatchObject({ requestCount: 2, tokens: { inputTokens: 20, cachedInputTokens: 10, cacheWriteInputTokens: 6, outputTokens: 20, reasoningOutputTokens: 14, totalTokens: 40 } })
  })

  it('rejects an incomplete Provider outcome even when its structured response is valid and finish reason is stop', async () => {
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const harness = managerHarness({ model: {
      capabilities: { toolCalls: false, reasoning: true, finalOutputJsonSchema: true },
      async *stream() {
        yield { type: 'final_output', value: { outcome: 'allow' } }
        yield { type: 'done', finishReason: 'stop', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'provider_activity_incomplete', retryable: true } }
      },
    } })
    await expect(completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request: approvalReviewerRequest({ requestId: 'incomplete-review', reviewerOwner: openAIWireOwner(), allowedTools: [], reviewerReadOnlyEnvironment }) }, {
      managerFactory: () => harness.manager, nonce: 'incomplete-nonce',
    })).rejects.toMatchObject({ reviewerFailure: { phase: 'response_collection', code: 'hbs_approval_reviewer_response_incomplete' } })
  })

  it('investigates and returns a structured decision in the same private Core turn without an extra sampling request', async () => {
    const reviewerOwner = owner('openai', 'full-guardian-model')
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment('D:\\workspace')
    const request = approvalReviewerRequest({
      requestId: 'full-request',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: ['exec_command'],
    })
    const modelRequests: HarnessModelRequest[] = []
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({ toolCalls: true, reasoning: true, finalOutputJsonSchema: true }),
      async *stream(modelRequest: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
        modelRequests.push(modelRequest)
        if (modelRequests.length === 1) {
          yield {
            type: 'tool_call',
            call: { id: 'review-call-1', name: 'exec_command', arguments: { cmd: 'Get-Location' }, argumentsJson: '{"cmd":"Get-Location"}' },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', delta: '{"outcome":"allow"}' }
          yield { type: 'final_output', value: { outcome: 'allow' } }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    })
    const harness = managerHarness({ model })
    await expect(completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request }, {
      managerFactory: () => harness.manager, nonce: 'fixed-nonce',
    })).resolves.toBe('{"outcome":"allow"}')

    const sessionId = harness.acquireHarnessCoreSessionModelLease.mock.calls[0][0].sessionId
    expect(harness.acquireHarnessCoreSessionModelLease).toHaveBeenCalledWith(expect.objectContaining({
      sessionId, model: 'full-guardian-model', executionRoute: request.reviewerOwner.executionRoute,
    }))
    expect(modelRequests).toHaveLength(2)
    expect(modelRequests[0]).toMatchObject({
      sessionId,
      turnId: 'full-request:attempt:1:approval-reviewer-investigation',
      modelId: 'full-guardian-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Review action.' }] }],
      tools: [{ name: 'exec_command' }],
    })
    expect(modelRequests[1]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'assistant', toolCalls: [expect.objectContaining({ id: 'review-call-1', name: 'exec_command' })] }),
      expect.objectContaining({ role: 'tool', toolResult: expect.objectContaining({ callId: 'review-call-1', toolName: 'exec_command', status: 'completed' }) }),
    ]))
    expect(modelRequests[1]).toMatchObject({
      sessionId,
      turnId: 'full-request:attempt:1:approval-reviewer-investigation',
      tools: [{ name: 'exec_command' }],
      finalOutput: { name: 'hbs_approval_review', jsonSchema: request.finalOutputJsonSchema.schema },
    })
    expect(modelRequests[0]?.finalOutput).toEqual(modelRequests[1]?.finalOutput)
    expect(reviewerReadOnlyEnvironment.execute).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'exec_command', callId: 'review-call-1', args: { cmd: 'Get-Location' }, signal: expect.any(AbortSignal),
    }))
    expect(reviewerReadOnlyEnvironment.close).not.toHaveBeenCalled()
    expect(harness.sendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
  })

  it('executes independent investigation calls beyond the former per-batch limit', async () => {
    const reviewerOwner = owner('private-provider', 'bounded-reviewer-model')
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({
      requestId: 'bounded-tool-batch',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: Object.freeze(['exec_command']),
    })
    const modelRequests: HarnessModelRequest[] = []
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({
        toolCalls: true,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      async *stream(modelRequest: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
        modelRequests.push(modelRequest)
        if (modelRequests.length > 1) {
          yield { type: 'final_output', value: { outcome: 'deny' } }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        if (modelRequests.length === 1) {
          for (let index = 0; index < 9; index += 1) {
            yield {
              type: 'tool_call',
              call: Object.freeze({
                id: `over-budget-call-${index}`,
                name: 'exec_command',
                arguments: Object.freeze({ cmd: `Get-Item item-${index}` }),
                argumentsJson: JSON.stringify({ cmd: `Get-Item item-${index}` }),
              }),
            }
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
      },
    })
    const harness = managerHarness({ model })

    await expect(completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      managerFactory: () => harness.manager,
      nonce: 'bounded-tool-batch-nonce',
    })).resolves.toBe('{"outcome":"deny"}')

    expect(modelRequests).toHaveLength(2)
    const projectedToolResults = modelRequests[1]?.messages.filter((message) => (
      message.role === 'tool'
    )) ?? []
    expect(projectedToolResults).toHaveLength(9)
    expect(projectedToolResults.every((message) => (
      message.toolResult?.status === 'completed'
    ))).toBe(true)
    expect(JSON.stringify(projectedToolResults)).toContain('read-only-result')
    expect(reviewerReadOnlyEnvironment.execute).toHaveBeenCalledTimes(9)
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
  })

  it('continues investigation beyond the former model-step and execution limits', async () => {
    const reviewerOwner = owner('private-provider', 'budgeted-reviewer-model')
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({
      requestId: 'budgeted-review',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: Object.freeze(['exec_command']),
    })
    const modelRequests: HarnessModelRequest[] = []
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({
        toolCalls: true,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      async *stream(modelRequest: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
        modelRequests.push(modelRequest)
        if (modelRequests.length === 66) {
          yield { type: 'final_output', value: { outcome: 'allow' } }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        const callNumber = modelRequests.length
        yield {
          type: 'tool_call',
          call: Object.freeze({
            id: `budget-call-${callNumber}`,
            name: 'exec_command',
            arguments: Object.freeze({ cmd: `Get-Item item-${callNumber}` }),
            argumentsJson: JSON.stringify({ cmd: `Get-Item item-${callNumber}` }),
          }),
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    })
    const harness = managerHarness({ model })

    await expect(completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      managerFactory: () => harness.manager,
      nonce: 'budgeted-nonce',
    })).resolves.toBe('{"outcome":"allow"}')

    expect(modelRequests).toHaveLength(66)
    expect(modelRequests.slice(0, 65).every((candidate) => (
      candidate.turnId === 'budgeted-review:attempt:1:approval-reviewer-investigation'
      && candidate.finalOutput !== undefined
    ))).toBe(true)
    expect(modelRequests.every(candidate => candidate.tools.length === 1)).toBe(true)
    expect(reviewerReadOnlyEnvironment.execute).toHaveBeenCalledTimes(65)
    expect(harness.sendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
  })

  it('fails closed on an investigation failure other than model_turn_limit_exceeded', async () => {
    const reviewerOwner = owner('private-provider', 'failing-reviewer-model')
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({
      requestId: 'failed-investigation',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: Object.freeze([]),
    })
    const modelRequests: HarnessModelRequest[] = []
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      async *stream(modelRequest: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
        modelRequests.push(modelRequest)
        yield {
          type: 'error',
          message: 'provider unavailable',
          code: 'provider_unavailable',
          retryable: false,
        }
      },
    })
    const harness = managerHarness({ model })

    await expect(completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      managerFactory: () => harness.manager,
      nonce: 'failed-investigation-nonce',
    })).rejects.toMatchObject({
      reviewerFailure: { phase: 'provider_completion', retryable: false },
    })

    expect(modelRequests).toHaveLength(1)
    expect(modelRequests[0]?.turnId).toBe(
      'failed-investigation:attempt:1:approval-reviewer-investigation',
    )
    expect(modelRequests.some((candidate) => candidate.turnId.endsWith('finalization'))).toBe(false)
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
  })

  it('binds the captured effective input capacity to the review turn', async () => {
    const baseOwner = owner('private-provider', 'large-context-reviewer-model')
    const reviewerOwner = Object.freeze({
      ...baseOwner,
      providerConfig: Object.freeze({
        ...baseOwner.providerConfig,
        contextWindowTokens: 64_000,
      }),
    })
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({
      requestId: 'large-context-review',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: Object.freeze([]),
      // Core's provider-neutral fallback charges one token per UTF-8 byte. This
      // prompt fits 64K but exceeds the unbound 32K default.
      userPrompt: 'capacity '.repeat(4_500),
    })
    const modelRequests: HarnessModelRequest[] = []
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      async *stream(modelRequest: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
        modelRequests.push(modelRequest)
        if (modelRequest.finalOutput) {
          yield { type: 'final_output', value: { outcome: 'allow' } }
        } else {
          yield { type: 'text_delta', delta: 'Investigation complete.' }
        }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    const harness = managerHarness({ model })

    await expect(completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      managerFactory: () => harness.manager,
      nonce: 'large-context-nonce',
    })).resolves.toBe('{"outcome":"allow"}')

    expect(modelRequests).toHaveLength(1)
    expect(modelRequests.map((candidate) => candidate.turnId)).toEqual([
      'large-context-review:attempt:1:approval-reviewer-investigation',
    ])
    expect(harness.getSessionProviderName).toHaveBeenCalledWith(
      modelRequests[0].sessionId,
    )
  })

  it('lets the Provider decide unknown-capacity requests instead of applying a local hard gate', async () => {
    const reviewerOwner = owner('private-provider', 'unknown-context-reviewer-model')
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({
      requestId: 'unknown-context-review',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: Object.freeze([]),
      userPrompt: `${'capacity '.repeat(15_000)} exact-middle-action ${'尾部'.repeat(40_000)}`,
    })
    const stream = vi.fn(async function* (
      modelRequest: HarnessModelRequest,
    ): AsyncGenerator<HarnessModelEvent> {
      if (modelRequest.finalOutput) {
        yield { type: 'final_output', value: { outcome: 'allow' } }
      } else {
        yield { type: 'text_delta', delta: 'Investigation complete.' }
      }
      yield { type: 'done', finishReason: 'stop' }
    })
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      stream,
    })
    const harness = managerHarness({ model })

    await expect(completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      managerFactory: () => harness.manager,
      nonce: 'unknown-context-nonce',
    })).resolves.toBe('{"outcome":"allow"}')

    expect(stream).toHaveBeenCalledOnce()
    for (const [modelRequest] of stream.mock.calls) {
      expect(JSON.stringify(modelRequest)).toContain(request.userPrompt)
    }
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
  })

  it('filters view_image when a captured unsupported override uses the Codex model prefix alias', async () => {
    const baseOwner = owner('openai-codex', 'gpt-5.5')
    const reviewerOwner = Object.freeze({
      ...baseOwner,
      executionRoute: Object.freeze({
        ...baseOwner.executionRoute,
        modelId: 'openai-codex/gpt-5.5',
      }),
      providerConfig: Object.freeze({
        ...baseOwner.providerConfig,
        visionCapabilityOverride: 'unsupported' as const,
      }),
    })
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({
      requestId: 'text-only-review',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: Object.freeze(['view_image']),
    })
    const modelRequests: HarnessModelRequest[] = []
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      async *stream(modelRequest: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
        modelRequests.push(modelRequest)
        if (modelRequest.finalOutput) {
          yield { type: 'final_output', value: { outcome: 'allow' } }
        }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    const harness = managerHarness({ model })

    await expect(completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      managerFactory: () => harness.manager,
      nonce: 'text-only-nonce',
    })).resolves.toBe('{"outcome":"allow"}')

    expect(modelRequests).toHaveLength(1)
    expect(modelRequests.every((candidate) => candidate.tools.length === 0)).toBe(true)
    expect(reviewerReadOnlyEnvironment.execute).not.toHaveBeenCalled()
  })

  it('retains view_image for an unknown image-capable wire route', async () => {
    const reviewerOwner = owner('private-provider', 'future-reviewer-model')
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({
      requestId: 'unknown-vision-review',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: Object.freeze(['view_image']),
    })
    const modelRequests: HarnessModelRequest[] = []
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({
        toolCalls: true,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      async *stream(modelRequest: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
        modelRequests.push(modelRequest)
        if (modelRequest.finalOutput) {
          yield { type: 'final_output', value: { outcome: 'allow' } }
        } else {
          yield { type: 'text_delta', delta: 'Investigation complete.' }
        }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    const harness = managerHarness({ model })

    await expect(completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      managerFactory: () => harness.manager,
      nonce: 'unknown-vision-nonce',
    })).resolves.toBe('{"outcome":"allow"}')

    expect(modelRequests).toHaveLength(1)
    expect(modelRequests[0]?.tools.map((tool) => tool.name)).toContain('view_image')
  })

  it('rejects a non-empty reviewer tool surface when the raw model lacks toolCalls', async () => {
    const reviewerOwner = owner('private-provider', 'tool-free-reviewer-model')
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({
      requestId: 'tool-capability-review',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: Object.freeze(['exec_command']),
    })
    const stream = vi.fn(async function* (): AsyncGenerator<HarnessModelEvent> {
      yield { type: 'done', finishReason: 'stop' }
    })
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      stream,
    })
    const harness = managerHarness({ model })

    await expect(completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      managerFactory: () => harness.manager,
      nonce: 'tool-capability-nonce',
    })).rejects.toMatchObject({
      reviewerFailure: {
        phase: 'provider_completion',
        code: 'provider_tool_preparation_failed',
        retryable: false,
      },
    })

    expect(stream).not.toHaveBeenCalled()
    expect(reviewerReadOnlyEnvironment.execute).not.toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
  })

  it('uses the captured openai-codex subscription owner for a single structured review turn', async () => {
    const reviewerOwner = owner('openai-codex', 'subscription-reviewer-model')
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({
      requestId: 'subscription-request',
      reviewerOwner,
      reviewerReadOnlyEnvironment,
      allowedTools: Object.freeze(['exec_command']),
    })
    const modelRequests: HarnessModelRequest[] = []
    const model: HarnessModel = Object.freeze({
      capabilities: Object.freeze({
        toolCalls: true,
        reasoning: true,
        finalOutputJsonSchema: true,
      }),
      async *stream(modelRequest: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
        modelRequests.push(modelRequest)
        yield { type: 'final_output', value: { outcome: 'allow' } }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    const harness = managerHarness({
      model,
      providerName: 'openai-codex-oauth',
    })

    await expect(completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      managerFactory: () => harness.manager,
      nonce: 'core-nonce',
    })).resolves.toBe('{"outcome":"allow"}')

    const sessionId = harness.acquireHarnessCoreSessionModelLease.mock.calls[0][0].sessionId
    expect(harness.configureForExecutionRoute).toHaveBeenCalledWith(
      reviewerOwner.executionRoute,
      { providerConfig: reviewerOwner.providerConfig, sessionId },
    )
    expect(harness.acquireHarnessCoreSessionModelLease).toHaveBeenCalledOnce()
    expect(harness.acquireHarnessCoreSessionModelLease).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        model: 'subscription-reviewer-model',
        executionRoute: reviewerOwner.executionRoute,
      }),
    )
    expect(harness.getSessionProviderName).toHaveBeenCalledWith(sessionId)
    expect(modelRequests).toHaveLength(1)
    expect(modelRequests[0]).toMatchObject({
      sessionId,
      turnId: 'subscription-request:attempt:1:approval-reviewer-investigation',
      tools: [{ name: 'exec_command' }],
      finalOutput: {
        name: 'hbs_approval_review',
        jsonSchema: request.finalOutputJsonSchema.schema,
      },
    })
    expect(modelRequests[0]?.messages.at(-1)).toMatchObject({
      role: 'user',
      content: [expect.objectContaining({
        type: 'text',
        text: 'Review action.',
      })],
    })
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
  })

  it.each([{}, { finalOutputJsonSchema: false }] as const)('retains answer-only JSON finalization when structured output is unavailable (%j)', async schema => {
    const reviewerOwner = owner('private-provider', 'text-reviewer')
    const reviewerReadOnlyEnvironment = issuedReviewerEnvironment()
    const request = approvalReviewerRequest({ requestId: 'text-fallback', reviewerOwner, reviewerReadOnlyEnvironment, allowedTools: ['exec_command'] })
    const modelRequests: HarnessModelRequest[] = []
    const harness = managerHarness({ model: { capabilities: { toolCalls: true, reasoning: false, ...schema },
      async *stream(modelRequest) {
        modelRequests.push(modelRequest)
        if (modelRequests.length === 1) {
          yield { type: 'tool_call', call: { id: 'text-read', name: 'exec_command', arguments: { cmd: 'Get-Location' }, argumentsJson: '{"cmd":"Get-Location"}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', delta: modelRequest.tools.length === 0 ? '{"outcome":"allow"}' : 'The read-only investigation is complete.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    } })
    await expect(completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request }, { managerFactory: () => harness.manager, nonce: 'fallback' })).resolves.toBe('{"outcome":"allow"}')
    expect(modelRequests.map(value => value.turnId)).toEqual(['text-fallback:attempt:1:approval-reviewer-investigation', 'text-fallback:attempt:1:approval-reviewer-investigation', 'text-fallback:attempt:1:approval-reviewer-finalization'])
    expect(modelRequests.every(value => value.finalOutput === undefined)).toBe(true)
    expect(modelRequests.at(-1)?.tools).toEqual([])
    expect(reviewerReadOnlyEnvironment.execute).toHaveBeenCalledOnce()
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
  })

  it('uses the last valid text decision directly after investigation and reports safe progress', async () => {
    const reviewerOwner = owner('xai', 'grok-4.7')
    const environment = issuedReviewerEnvironment()
    const onProgress = vi.fn<NonNullable<HbsApprovalReviewerCompletionRequest['onProgress']>>()
    const request = { ...approvalReviewerRequest({ requestId: 'text-direct', reviewerOwner, reviewerReadOnlyEnvironment: environment,
      allowedTools: ['exec_command'] }), onProgress }
    const modelRequests: HarnessModelRequest[] = []
    const harness = managerHarness({ model: { capabilities: { toolCalls: true, reasoning: true, finalOutputJsonSchema: false }, async *stream(input) {
      modelRequests.push(input)
      if (modelRequests.length === 1) {
        yield { type: 'text_delta', delta: 'Inspecting local state.' }
        yield { type: 'tool_call', call: { id: 'read', name: 'exec_command', arguments: { cmd: 'Get-Location' }, argumentsJson: '{"cmd":"Get-Location"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: '{"outcome":"allow"}' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } } })
    await expect(completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request }, { managerFactory: () => harness.manager }))
      .resolves.toBe('{"outcome":"allow"}')
    expect(modelRequests).toHaveLength(2)
    expect(modelRequests.every(input => input.turnId.endsWith('investigation'))).toBe(true)
    expect(modelRequests[0].reasoning).toMatchObject({ enabled: true, effort: 'low' })
    expect(onProgress).toHaveBeenCalledWith({ stage: 'investigating', toolStarted: true })
    expect(onProgress).toHaveBeenCalledWith({ responseObserved: true })
    expect(onProgress).toHaveBeenCalledWith({ reasoningEffort: 'low' })
    expect(JSON.stringify(onProgress.mock.calls)).not.toContain('Inspecting local state')
    expect(JSON.stringify(onProgress.mock.calls)).not.toContain('Get-Location')
  })

  it('preserves DeepSeek thinking and user output configuration on the raw adapter request', async () => {
    const base = owner('deepseek', 'deepseek-v4-pro')
    const reviewerOwner = { ...base, providerConfig: { ...base.providerConfig, maxTokens: 9_000 } }
    const create = vi.fn(async (_request: unknown) => ({ async *[Symbol.asyncIterator]() {
      yield { id: 'completion-review', object: 'chat.completion.chunk', created: 0, model: 'deepseek-v4-pro',
        choices: [{ index: 0, delta: { content: '{"outcome":"allow"}' }, finish_reason: 'stop' }] }
    } }))
    const client = { chat: { completions: { create } } } as unknown as OpenAI
    const model = createOpenAICompatibleHarnessModel({ getClient: () => client, getConfig: () => reviewerOwner.providerConfig,
      registerAbortController: () => () => {} })
    const harness = managerHarness({ model })
    const request = approvalReviewerRequest({ requestId: 'deepseek-policy', reviewerOwner,
      reviewerReadOnlyEnvironment: issuedReviewerEnvironment(), allowedTools: [] })
    await expect(completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request }, { managerFactory: () => harness.manager }))
      .resolves.toBe('{"outcome":"allow"}')
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).not.toHaveProperty('thinking.type', 'disabled')
    expect(create.mock.calls[0][0]).toHaveProperty('max_tokens', 9_000)
  })
})

describe('approval runtime wire policy', () => {
  afterEach(clearMainContextCapabilitySnapshotForTest)

  it.each(['gpt-5.4', 'gpt-5.5', 'gpt-5.6', 'gpt-6-sol'])('defaults official Chat tool reviews to none for %s without overriding explicit effort', async modelId => {
    const base = owner('openai', modelId)
    const reviewerOwner = { ...base, providerConfig: { ...base.providerConfig, baseUrl: 'https://eu.api.openai.com/v1',
      openaiProtocol: 'responses' as const, modelProtocols: { [modelId]: 'chat_completions' as const } } }
    const create = completionCreateMock(() => completionStream(chunk({ content: '{"outcome":"allow"}' }, 'stop', { model: modelId })))
    const { model } = createModelWithClient(create, reviewerOwner.providerConfig)
    const managerFactory = () => managerHarness({ model }).manager
    const onProgress = vi.fn()
    const request = { ...approvalReviewerRequest({ requestId: 'official-chat', reviewerOwner,
      reviewerReadOnlyEnvironment: issuedReviewerEnvironment(), allowedTools: ['exec_command'] }), onProgress }
    await expect(completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request }, { managerFactory }))
      .resolves.toBe('{"outcome":"allow"}')
    expect(create.mock.calls[0][0]).toMatchObject({ model: modelId, reasoning_effort: 'none', tools: [{ function: { name: 'exec_command' } }] })
    expect(onProgress).toHaveBeenCalledWith({ reasoningEffort: 'off' })
    await expect(completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request: { ...request, reasoningEffort: 'high' } },
      { managerFactory })).rejects.toMatchObject({ reviewerFailure: { phase: 'provider_completion' } })
    expect(onProgress).toHaveBeenCalledWith({ reasoningEffort: 'high' })
    expect(create).toHaveBeenCalledOnce()
    await completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request: { ...request, allowedTools: [] } }, { managerFactory })
    expect(create.mock.calls[1][0]).toHaveProperty('reasoning_effort', 'low')
  })

  it.each([
    ['auto', 'openai', { openaiProtocol: 'auto' }],
    ['Responses override', 'openai', { modelProtocols: { 'gpt-6-sol': 'responses' } }],
    ['relay', 'openai', { baseUrl: 'https://relay.example/v1' }],
    ['adapter', 'openai', { protocolAdapterId: 'fixture' }],
    ['subscription', 'openai-codex', {}],
  ] as const)('keeps low for tool reviews on the %s route', async (_route, provider, config) => {
    const base = owner(provider, 'gpt-6-sol')
    const reviewerOwner = { ...base, providerConfig: { ...base.providerConfig, baseUrl: 'https://api.openai.com/v1',
      openaiProtocol: 'chat_completions' as const, ...config } }
    const onProgress = vi.fn()
    const request = { ...approvalReviewerRequest({ requestId: 'other-route', reviewerOwner,
      reviewerReadOnlyEnvironment: issuedReviewerEnvironment(), allowedTools: ['exec_command'] }), onProgress }
    const harness = managerHarness({ model: { capabilities: { toolCalls: true, reasoning: true }, async *stream() {
      yield { type: 'text_delta', delta: '{"outcome":"allow"}' }
      yield { type: 'done', finishReason: 'stop' }
    } } })
    await completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request }, { managerFactory: () => harness.manager })
    expect(onProgress).toHaveBeenCalledWith({ reasoningEffort: 'low' })
  })

  it.each(['low', 'unsupported', 'unknown', 'other-endpoint'] as const)('uses exact model capabilities or a legal unknown-model attempt: %s', async mode => {
    const reviewerOwner = owner('openai', 'gpt-review-fixture')
    if (mode !== 'unknown') replaceMainContextCapabilitySnapshot({ 'api:openai': [{
      id: 'gpt-review-fixture', displayName: 'Fixture', provider: 'openai', supportsThinking: true,
      contextWindowIdentity: { provider: 'openai', backendType: 'native_agent', productRoute: 'openai',
        endpointFingerprint: fingerprintProviderEndpoint(mode === 'other-endpoint' ? 'https://other.example/v1' : reviewerOwner.providerConfig.baseUrl!), model: 'gpt-review-fixture', modelVersion: 'fixture-v1' },
      reasoningCapability: { source: 'provider_metadata', supportedTiers: mode === 'low' ? ['low', 'high'] : ['high'] },
    }] })
    const create = vi.fn(async (_request: unknown) => ({ async *[Symbol.asyncIterator]() {
      yield { id: 'approval-wire', object: 'chat.completion.chunk', created: 0, model: 'gpt-review-fixture',
        choices: [{ index: 0, delta: { content: '{"outcome":"allow"}' }, finish_reason: 'stop' }] }
    } }))
    const model = createOpenAICompatibleHarnessModel({ getClient: () => ({ chat: { completions: { create } } }) as unknown as OpenAI,
      getConfig: () => reviewerOwner.providerConfig, registerAbortController: () => () => {} })
    const harness = managerHarness({ model })
    await completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request: approvalReviewerRequest({ requestId: mode,
      reviewerOwner, reviewerReadOnlyEnvironment: issuedReviewerEnvironment(), allowedTools: [] }) }, { managerFactory: () => harness.manager })
    const wire = create.mock.calls[0][0]
    expect(wire).toHaveProperty('model', 'gpt-review-fixture')
    expect(wire).not.toHaveProperty('max_tokens')
    expect(wire).not.toHaveProperty('max_completion_tokens')
    if (mode === 'unsupported') expect(wire).not.toHaveProperty('reasoning_effort')
    else expect(wire).toHaveProperty('reasoning_effort', 'low')
  })

  it('collects long streamed reasoning and a wrapped long decision through Core', async () => {
    const rationale = 'Evidence detail. '.repeat(2_000)
    const answer = `Decision:\n${JSON.stringify({ outcome: 'allow', rationale, extra: 'ignored' })}`
    const harness = managerHarness({ model: { capabilities: { toolCalls: true, reasoning: true }, async *stream() {
      yield { type: 'reasoning_delta', delta: 'Investigation detail. '.repeat(2_000) }
      yield { type: 'text_delta', delta: answer.slice(0, 20_000) }
      yield { type: 'text_delta', delta: answer.slice(20_000) }
      yield { type: 'done', finishReason: 'stop' }
    } } })
    await expect(completeProviderOwnedGuardianSampling({ kind: 'approval-reviewer', request: approvalReviewerRequest({
      requestId: 'long-decision', reviewerOwner: owner(), reviewerReadOnlyEnvironment: issuedReviewerEnvironment(), allowedTools: [],
    }) }, { managerFactory: () => harness.manager })).resolves.toBe(answer)
  })
})

function scopedApproval(requestId: string, overrides: Partial<HbsApprovalReviewerCompletionRequest> = {}): HbsApprovalReviewerCompletionRequest {
  return { ...approvalReviewerRequest({ requestId, reviewerOwner: overrides.reviewerOwner ?? owner(), reviewerReadOnlyEnvironment: issuedReviewerEnvironment(), allowedTools: [] }),
    reuseScope: { bindingDigest: 'binding-a', permissionDigest: 'permission-a', workspaceRoot: 'D:\\workspace' }, ...overrides }
}

function reusableOwner(model: HarnessModel, toolCallReferenceProtocol?: ProviderToolCallReferenceProtocol) {
  const instances: ReturnType<typeof managerHarness>[] = []
  const factory = vi.fn(() => { const instance = managerHarness({ model, toolCallReferenceProtocol }); instances.push(instance); return instance.manager })
  return { sampling: createProviderOwnedGuardianCompletionOwner({ managerFactory: factory }), instances, factory }
}

describe('Main approval preparation and reuse', () => {
  it('prepares without any sampling, then reuses committed context with the current action', async () => {
    const requests: HarnessModelRequest[] = []
    const { sampling, instances, factory } = reusableOwner({ async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: '{"outcome":"allow"}' }
      yield { type: 'done', finishReason: 'stop' }
    } })
    const first = scopedApproval('first', { userPrompt: 'Current action A', onProgress: vi.fn() })
    const second = scopedApproval('second', { userPrompt: 'Current action B', onProgress: vi.fn() })
    try {
      sampling.prewarm({ sessionId: first.sessionId, reviewerOwner: first.reviewerOwner, reuseScope: first.reuseScope! })
      expect(factory).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(0)
      expect(instances[0].acquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
      await sampling.complete({ kind: 'approval-reviewer', request: first })
      await sampling.complete({ kind: 'approval-reviewer', request: second })
      expect(factory).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(2)
      expect(requests[0].sessionId).toBe(requests[1].sessionId)
      expect(requests[1].messages.map(message => message.content)).toEqual(expect.arrayContaining([
        [{ type: 'text', text: 'Current action A' }], [{ type: 'text', text: 'Current action B' }],
      ]))
      expect(second.onProgress).toHaveBeenCalledWith(expect.objectContaining({ sessionMode: 'warm', reusedTurns: 1 }))
      expect(instances[0].destroyAll).not.toHaveBeenCalled()
    } finally { sampling.close() }
    expect(instances[0].destroyAll).toHaveBeenCalledOnce()
  })

  it.each(['permission', 'history', 'workspace', 'account', 'model', 'configuration'] as const)('invalidates reuse after %s changes', async field => {
    const requests: HarnessModelRequest[] = []
    const { sampling, instances, factory } = reusableOwner({ async *stream(request) { requests.push(request); yield { type: 'text_delta', delta: '{"outcome":"allow"}' }; yield { type: 'done', finishReason: 'stop' } } })
    const first = scopedApproval('first')
    const second = scopedApproval('second')
    const scope = { ...second.reuseScope! }
    const prior = second.reviewerOwner
    const config = { ...prior.providerConfig }
    const route = { ...prior.executionRoute }
    if (field === 'permission') scope.permissionDigest = 'changed'
    if (field === 'history') scope.bindingDigest = 'new-history-version'
    if (field === 'workspace') scope.workspaceRoot = 'D:\\other'
    if (field === 'account') config.apiKey = 'different-account-key'
    if (field === 'model') { config.model = 'different-model'; route.modelId = config.model }
    if (field === 'configuration') config.maxTokens = 12_000
    try {
      await sampling.complete({ kind: 'approval-reviewer', request: first })
      await sampling.complete({ kind: 'approval-reviewer', request: { ...second, reuseScope: scope, reviewerOwner: { ...prior, providerConfig: config, executionRoute: route } } })
      expect(factory).toHaveBeenCalledTimes(2)
      expect(instances[0].destroyAll).toHaveBeenCalledOnce()
      expect(requests[1].messages).toHaveLength(1)
    } finally { sampling.close() }
  })

  it('never reuses invalid decisions and drops idle resources on parent or provider cancellation', async () => {
    const requests: HarnessModelRequest[] = []
    const { sampling, instances, factory } = reusableOwner({ async *stream(request) { requests.push(request); yield { type: 'text_delta', delta: 'invalid' }; yield { type: 'done', finishReason: 'stop' } } })
    try {
      await sampling.complete({ kind: 'approval-reviewer', request: scopedApproval('bad') })
      expect(instances[0].destroyAll).toHaveBeenCalledOnce()
      const next = scopedApproval('next')
      const preparation = { sessionId: next.sessionId, reviewerOwner: next.reviewerOwner, reuseScope: next.reuseScope! }
      sampling.prewarm(preparation)
      sampling.cancelSession(next.sessionId)
      expect(instances[1].destroyAll).toHaveBeenCalledOnce()
      sampling.prewarm(preparation)
      sampling.cancelProvider(next.reviewerOwner.executionRoute.providerId)
      expect(factory).toHaveBeenCalledTimes(3)
      expect(instances[2].destroyAll).toHaveBeenCalledOnce()
    } finally { sampling.close() }
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('busy approval isolation', () => {
  it.each(['openai-compatible', 'openai-responses'] as const)('does not wait for a busy %s reviewer and never clones its unfinished work', async protocol => {
    const entered = deferred<void>()
    const release = deferred<void>()
    const requests: HarnessModelRequest[] = []
    const { sampling, instances } = reusableOwner({ async *stream(request) {
      requests.push(request)
      if (request.turnId.startsWith('busy:')) {
        yield { type: 'text_delta', delta: 'UNCOMMITTED_INVESTIGATION' }
        entered.resolve()
        await release.promise
      }
      yield { type: 'text_delta', delta: '{"outcome":"allow"}' }
      yield { type: 'done', finishReason: 'stop' }
    } }, protocol)
    try {
      await sampling.complete({ kind: 'approval-reviewer', request: scopedApproval('seed', { userPrompt: 'COMMITTED_ACTION' }) })
      const busy = sampling.complete({ kind: 'approval-reviewer', request: scopedApproval('busy', { userPrompt: 'BUSY_ACTION' }) })
      await entered.promise
      const progress = vi.fn()
      await expect(sampling.complete({ kind: 'approval-reviewer', request: scopedApproval('sibling', { userPrompt: 'SIBLING_ACTION', onProgress: progress }) })).resolves.toBe('{"outcome":"allow"}')
      const sibling = requests.find(request => request.turnId.startsWith('sibling:'))!
      expect(sibling).toBeDefined()
      expect(sibling.sessionId).not.toBe(requests[1].sessionId)
      expect(sibling.signal).not.toBe(requests[1].signal)
      expect(JSON.stringify(sibling.messages)).not.toContain('UNCOMMITTED_INVESTIGATION')
      expect(JSON.stringify(sibling.messages)).not.toContain('BUSY_ACTION')
      if (protocol === 'openai-compatible') {
        expect(JSON.stringify(sibling.messages)).toContain('COMMITTED_ACTION')
        expect(progress).toHaveBeenCalledWith(expect.objectContaining({ sessionMode: 'fork', reusedTurns: 1 }))
      } else {
        expect(JSON.stringify(sibling.messages)).not.toContain('COMMITTED_ACTION')
        expect(progress).toHaveBeenCalledWith(expect.objectContaining({ sessionMode: 'isolated', reusedTurns: 0 }))
      }
      expect(instances[1].destroyAll).toHaveBeenCalledOnce()
      release.resolve()
      await busy
      expect(instances[0].destroyAll).not.toHaveBeenCalled()
    } finally { release.resolve(); sampling.close() }
  })

  it('cancels only the selected request and refuses its late allow while the sibling completes', async () => {
    const entered = deferred<void>()
    const release = deferred<void>()
    const controller = new AbortController()
    const { sampling, instances } = reusableOwner({ async *stream(request) {
      if (request.turnId.startsWith('slow:')) { entered.resolve(); await release.promise }
      yield { type: 'text_delta', delta: '{"outcome":"allow"}' }
      yield { type: 'done', finishReason: 'stop' }
    } }, 'openai-compatible')
    try {
      const slow = sampling.complete({ kind: 'approval-reviewer', request: scopedApproval('slow', { signal: controller.signal }) })
      const rejected = expect(slow).rejects.toThrow()
      await entered.promise
      const sibling = sampling.complete({ kind: 'approval-reviewer', request: scopedApproval('sibling') })
      controller.abort()
      release.resolve()
      await rejected
      await expect(sibling).resolves.toBe('{"outcome":"allow"}')
      expect(instances.every(instance => instance.destroyAll.mock.calls.length === 1)).toBe(true)
    } finally { release.resolve(); sampling.close() }
  })

  it('retires all active instances on a parent reset, then allows a fresh boundary', async () => {
    const entered = deferred<void>()
    const release = deferred<void>()
    const { sampling, instances } = reusableOwner({ async *stream(request) {
      if (request.turnId.startsWith('old:')) { entered.resolve(); await release.promise }
      yield { type: 'text_delta', delta: '{"outcome":"allow"}' }
      yield { type: 'done', finishReason: 'stop' }
    } })
    try {
      const pending = sampling.complete({ kind: 'approval-reviewer', request: scopedApproval('old') })
      const rejected = expect(pending).rejects.toThrow()
      await entered.promise
      sampling.cancelSession('parent-session')
      release.resolve()
      await rejected
      expect(instances[0].destroyAll).toHaveBeenCalledOnce()
      await expect(sampling.complete({ kind: 'approval-reviewer', request: scopedApproval('new', { reuseScope: { bindingDigest: 'new-history', permissionDigest: 'permission-a', workspaceRoot: 'D:\\workspace' } }) })).resolves.toBe('{"outcome":"allow"}')
    } finally { release.resolve(); sampling.close() }
  })
})

describe('approval SDK transport replay and usage attribution', () => {
  afterEach(clearMainContextCapabilitySnapshotForTest)

it('prewarms with zero HTTP requests and replays complete local context through the real SDK transport', async () => {
  const bodies: Record<string, unknown>[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      bodies.push(JSON.parse(body) as Record<string, unknown>)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const content = JSON.stringify({ outcome: 'allow', rationale: 'Measured fixture evidence. '.repeat(1_500) })
      const usage = { prompt_tokens: 100 * bodies.length, completion_tokens: 50, total_tokens: 100 * bodies.length + 50,
        prompt_tokens_details: { cached_tokens: 80 }, completion_tokens_details: { reasoning_tokens: 40 } }
      const usageChunk = `data: ${JSON.stringify({ id: 'local-review', choices: [], usage })}\n\n`
      response.end(`data: ${JSON.stringify({ id: 'local-review', object: 'chat.completion.chunk', created: 0, model: 'gpt-review-fixture', choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] })}\n\n${usageChunk}${usageChunk}data: [DONE]\n\n`)
    })
  })
  const address = await listenOnFetchLoopback(server)
  const base = owner('openai', 'gpt-review-fixture')
  const reviewerOwner = { ...base, providerConfig: { ...base.providerConfig, baseUrl: `http://127.0.0.1:${address.port}/v1`, maxTokens: 9_000 } }
  const instances: ReturnType<typeof managerHarness>[] = []
  const sampling = createProviderOwnedGuardianCompletionOwner({ managerFactory: () => {
    const client = new OpenAI({ apiKey: 'local-fixture-only', baseURL: reviewerOwner.providerConfig.baseUrl, maxRetries: 0 })
    const model = createOpenAICompatibleHarnessModel({ getClient: () => client, getConfig: () => reviewerOwner.providerConfig, registerAbortController: () => () => {} })
    const instance = managerHarness({ model, toolCallReferenceProtocol: 'openai-compatible' }); instances.push(instance); return instance.manager
  } })
  const first = scopedApproval('http-first', { reviewerOwner, userPrompt: 'CURRENT_AUTHORIZATION_ONE' })
  const progress = vi.fn()
  try {
    sampling.prewarm({ sessionId: first.sessionId, reviewerOwner, reuseScope: first.reuseScope! })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(bodies).toHaveLength(0)
    await sampling.complete({ kind: 'approval-reviewer', request: first })
    await sampling.complete({ kind: 'approval-reviewer', request: scopedApproval('http-second', { reviewerOwner, userPrompt: 'CURRENT_AUTHORIZATION_TWO', onProgress: progress }) })
    expect(bodies).toHaveLength(2)
    expect(bodies.every(body => body.model === 'gpt-review-fixture')).toBe(true)
    expect(instances).toHaveLength(1)
    expect(bodies.every(body => body.max_tokens === 9_000 && body.reasoning_effort === 'low')).toBe(true)
    expect(JSON.stringify(bodies[1].messages)).toContain('CURRENT_AUTHORIZATION_ONE')
    expect(JSON.stringify(bodies[1].messages)).toContain('CURRENT_AUTHORIZATION_TWO')
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ sessionMode: 'warm', reusedTurns: 1 }))
    const reports = progress.mock.calls.flatMap(([value]) => value.modelUsage ? [{ ...value.modelUsage, tokens: value.modelUsage.tokens ?? {}, final: value.modelUsage.final ?? false, attempt: 1, provider: 'openai' }] : [])
    expect(summarizeApprovalUsage(reports)).toMatchObject({ requestCount: 1, tokens: { inputTokens: 200, outputTokens: 50, cachedInputTokens: 80, reasoningOutputTokens: 40, totalTokens: 250 }, complete: { totalTokens: true } })
    expect(JSON.stringify(bodies)).not.toContain('modelUsage')
  } finally {
    sampling.close()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
  expect(instances[0].destroyAll).toHaveBeenCalledOnce()
})

async function captureUsage(request: HbsApprovalReviewerCompletionRequest, run: (request: HbsApprovalReviewerCompletionRequest) => Promise<unknown>) {
  const outcome = await withApprovalReviewDisplay({ sessionId: request.sessionId, turnId: 'parent-turn', invocationId: request.requestId,
    callId: request.requestId, modelTurn: 1, signal: request.signal }, async () => {
    reportApprovalReview(request.requestId, { requestId: request.requestId, state: 'judging', rationale: '' })
    const diagnostics = createApprovalReviewDiagnostics({ invocationId: request.requestId, provider: request.reviewerOwner.executionRoute.providerId, model: request.model ?? request.reviewerOwner.executionRoute.modelId, signal: request.signal })
    diagnostics.beginAttempt(request.attempt ?? 1)
    let error: unknown
    try { await run({ ...request, onProgress: diagnostics.forAttempt(request.attempt ?? 1) }) } catch (value) { error = value } finally { diagnostics.finish() }
    return { displayJson: undefined, error }
  })
  return { error: outcome.error, usage: readToolCallApprovalReview(outcome.displayJson)!.diagnostics!.modelUsage! }
}

it('attributes investigation and answer-only finalization to the same approval without extra samples', async () => {
  let calls = 0
  const { sampling } = reusableOwner({ capabilities: { toolCalls: true, reasoning: true }, async *stream(request) {
    calls++
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, final: true }
    if (calls === 1) {
      yield { type: 'tool_call', call: { id: 'read', name: 'exec_command', arguments: { cmd: 'Get-Location' }, argumentsJson: '{"cmd":"Get-Location"}' } }
      yield { type: 'done', finishReason: 'tool_calls' }
    } else { yield { type: 'text_delta', delta: request.tools.length ? 'Investigation complete.' : '{"outcome":"allow"}' }; yield { type: 'done', finishReason: 'stop' } }
  } })
  try {
    const result = await captureUsage(scopedApproval('investigation', { allowedTools: ['exec_command'] }), request => sampling.complete({ kind: 'approval-reviewer', request }))
    expect(result.error).toBeUndefined()
    expect(result.usage.map(request => request.phase)).toEqual(['sampling', 'sampling', 'finalizing'])
    expect(summarizeApprovalUsage(result.usage)).toMatchObject({ requestCount: 3, tokens: { totalTokens: 45 } })
    expect(calls).toBe(3)
  } finally { sampling.close() }
})

it.each(['partial', 'absent'] as const)('keeps %s usage on cancellation and separates a busy fork from its seed and sibling', async kind => {
  const entered = deferred<void>(), release = deferred<void>(), controller = new AbortController()
  let calls = 0
  const { sampling } = reusableOwner({ async *stream(request) {
    calls++
    if (request.turnId.startsWith('cancelled:')) {
      if (kind === 'partial') yield { type: 'usage', usage: { inputTokens: 23, cachedInputTokens: 5 } }
      entered.resolve(); await release.promise
    } else yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, final: true }
    yield { type: 'text_delta', delta: '{"outcome":"allow"}' }; yield { type: 'done', finishReason: 'stop' }
  } }, 'openai-compatible')
  try {
    await captureUsage(scopedApproval('seed'), request => sampling.complete({ kind: 'approval-reviewer', request }))
    const pending = captureUsage(scopedApproval('cancelled', { signal: controller.signal }), request => sampling.complete({ kind: 'approval-reviewer', request }))
    await entered.promise
    const sibling = await captureUsage(scopedApproval('sibling'), request => sampling.complete({ kind: 'approval-reviewer', request }))
    expect(summarizeApprovalUsage(sibling.usage)).toMatchObject({ requestCount: 1, tokens: { totalTokens: 110 } })
    controller.abort(); release.resolve()
    const cancelled = await pending
    expect(cancelled.error).toBeDefined()
    expect(cancelled.usage).toHaveLength(1)
    expect(cancelled.usage[0]).toMatchObject({ final: false, tokens: kind === 'partial' ? { inputTokens: 23, cachedInputTokens: 5 } : {} })
    expect(cancelled.usage[0].tokens.totalTokens).toBeUndefined()
    expect(calls).toBe(3)
  } finally { release.resolve(); sampling.close() }
})
})
