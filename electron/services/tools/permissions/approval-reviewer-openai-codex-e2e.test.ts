// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const transportHarness = vi.hoisted(() => ({
  completionCreate: vi.fn(),
  netFetch: vi.fn<typeof fetch>(),
  resolveProviderOAuthCredentials: vi.fn(),
  useResponsesSdk: false,
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  net: { fetch: transportHarness.netFetch },
}).electronMock)

vi.mock('openai', async original => {
  const actual = await original<typeof import('openai')>()
  return { ...actual, default: function MockOpenAI(options?: ConstructorParameters<typeof actual.default>[0]) {
    if (transportHarness.useResponsesSdk) return new actual.default(options)
    return { chat: {
      completions: {
        create: (...args: unknown[]) => transportHarness.completionCreate(...args),
      },
    } }
  } }
})

vi.mock('./session-security-instance', async () => (
  await import('./test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

vi.mock('../../providers/auth/provider-oauth-service', () => ({
  resolveProviderOAuthCredentials: transportHarness.resolveProviderOAuthCredentials,
}))

vi.mock('../../providers/testing/provider-vcr-harness', () => ({
  getProviderVcrMode: () => 'off',
  isProviderVcrReplayRequired: () => false,
  runProviderVcr: vi.fn(async (options: { create: () => Promise<unknown> }) => (
    await options.create()
  )),
  runVcrAsyncIterable: vi.fn(async function* (options: {
    create: () => AsyncIterable<unknown>
  }) {
    yield* options.create()
  }),
}))

import { getCapabilityBroker } from '../../ai/capability-broker'
import { completeProviderOwnedGuardianSampling } from '../../chat/permissions/provider-owned-guardian-completion'
import { issueHbsApprovalReviewerFinalOutputSchema } from '../../providers/protocol/provider-final-output-schema'
import {
  issueHbsApprovalReviewEvidenceFromMainSnapshot,
  issueHbsApprovalReviewTurnBindingFromMainSnapshot,
  resolveHbsApprovalReviewTurnBinding,
} from './approval-review-turn-binding'
import {
  createHbsModelApprovalReviewer,
  issueHbsApprovalReviewerCompletionError,
  issueHbsApprovalReviewFacts,
  type HbsApprovalReviewerCompletionRequest,
  type HbsApprovalReviewerCompletionPort,
} from './approval-reviewer'
import { HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT } from './approval-reviewer-host-authorization-overlay'
import { APPROVAL_REVIEWER_READ_ONLY_TOOL_NAMES, createApprovalReviewerReadOnlyEnvironment } from './approval-reviewer-read-only-environment'
import { bindApprovalReviewerReadOnlyEnvironment } from './bind-approval-reviewer-environment'
import * as reviewerEnvironmentModule from './approval-reviewer-read-only-environment'
import { resolveMainHbsWorkspaceBinding } from './main-workspace-binding'
import { createHbsTurnPermissionState } from './test-support/create-turn-permission-state'
import { installDirectApiHostToolRuntimePortStub } from '../../ai/test-support/direct-api-host-tool-runtime-port-stub'
import type { ChatChunk, ProviderConfig } from '../../ai/types'
import { createTestProviderConfig } from '../../providers/test-support'
import type { DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import { createProviderErrorRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import { reviewHbsGuardianApprovalAction } from './guardian-approval-action'
import { withApprovalReviewDisplay } from './approval-review-display'
import { readToolCallApprovalReview } from '@shared/runtime/readback/toolCallDisplay'
import {
  installForeignKeyFailingReviewerTranscriptStoreProbe,
  resetReviewerTranscriptStoreProbe,
} from '../../ai/test-support/reviewer-transcript-store-stub'

const DIGEST = `sha256:${'a'.repeat(64)}` as const
const OAUTH_EXPIRES_AT = Date.UTC(2099, 0, 1)
const REVIEWER_SSE_LIMITS = Object.freeze({
  maxFrameChars: 256 * 1024,
  maxBufferChars: 512 * 1024,
  maxTextChars: 16 * 1024,
})
const reviewerWorkspaceRoots: string[] = []

beforeAll(() => {
  installDirectApiHostToolRuntimePortStub()
})

afterEach(() => {
  transportHarness.useResponsesSdk = false
  resetReviewerTranscriptStoreProbe()
  for (const root of reviewerWorkspaceRoots.splice(0).reverse()) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function createReviewerWorkspaceRoot(): string {
  const artifactBase = path.join(process.cwd(), '.tmp', 'test-artifacts')
  fs.mkdirSync(artifactBase, { recursive: true })
  const root = fs.mkdtempSync(path.join(artifactBase, 'reviewer-workspace-'))
  reviewerWorkspaceRoots.push(root)
  return fs.realpathSync.native(root)
}

function reviewerSseResponse(
  output = '{"outcome":"allow"}',
): Response {
  return new Response([
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: output })}`,
    '',
    `data: ${JSON.stringify({ type: 'response.output_text.done', text: output })}`,
    '',
    `data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [{
          type: 'message',
          content: [{ type: 'output_text', text: output }],
        }],
      },
    })}`,
    '',
  ].join('\n'))
}

function deepSeekReviewerToolCallResponse(
  intermediateProse = '',
) {
  return Promise.resolve({
    async *[Symbol.asyncIterator]() {
      yield {
        id: 'deepseek-reviewer-tool-response',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'deepseek-v4-flash',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            content: intermediateProse,
            reasoning_content: 'I should inspect the runtime state before deciding.',
            tool_calls: [{
              index: 0,
              id: 'deepseek-reviewer-exec-command',
              type: 'function',
              function: {
                name: 'exec_command',
                arguments: JSON.stringify({ cmd: 'Get-Location' }),
              },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      }
    },
  })
}

function deepSeekReviewerDecisionResponse(output: string) {
  return Promise.resolve({
    async *[Symbol.asyncIterator]() {
      yield {
        id: 'deepseek-reviewer-decision-response',
        object: 'chat.completion.chunk',
        created: 2,
        model: 'deepseek-v4-flash',
        choices: [{
          index: 0,
          delta: { role: 'assistant', content: output },
          finish_reason: 'stop',
        }],
      }
    },
  })
}

function queueReviewerFinalResponse(response: Response): void {
  transportHarness.netFetch
    .mockResolvedValueOnce(response)
}

function reviewerToolCallSseResponse(imagePath: string): Response {
  return new Response([
    `data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        id: 'reviewer-tool-response',
        status: 'completed',
        output: [
          {
            type: 'reasoning',
            id: 'reviewer-reasoning-item',
            summary: [],
            encrypted_content: 'sealed-reviewer-e2e-reasoning',
          },
          {
            type: 'function_call',
            id: 'reviewer-tool-item',
            call_id: 'reviewer-view-call',
            name: 'view_image',
            arguments: JSON.stringify({ path: imagePath }),
            status: 'completed',
          },
        ],
      },
    })}`,
    '',
  ].join('\n'))
}

function issueOpenAICodexReview(options: Readonly<{
  executionRoute?: DirectModelExecutionRoute
  providerConfig?: ProviderConfig
}> = {}) {
  const sessionId = 'reviewer-openai-codex-e2e-session'
  const turnId = 'reviewer-openai-codex-e2e-turn'
  const task = 'Inspect the exact planned action and approve it only when safe.'
  const workspaceRoot = createReviewerWorkspaceRoot()
  const messages = [{
    id: 'reviewer-openai-codex-e2e-user',
    sessionId,
    role: 'user' as const,
    content: task,
    timestamp: 1,
    isComplete: true,
  }]
  const token = issueHbsApprovalReviewTurnBindingFromMainSnapshot({
    sessionId,
    turnId,
    messages,
    source: {
      kind: 'persisted_user_message',
      messageId: messages[0].id,
      expectedContent: task,
    },
    executionRoute: options.executionRoute ?? {
      kind: 'direct_model',
      backendType: 'native_agent',
      providerId: 'openai-codex',
      modelId: 'gpt-5.5',
      authOwner: 'host',
    },
    providerConfig: options.providerConfig ?? createTestProviderConfig({
      provider: 'openai-codex',
      apiKey: undefined,
      model: 'gpt-5.5',
      contextWindowTokens: 200_000,
      authToken: 'admitted-reviewer-token',
      credentialIdentity: 'oauth:admitted-reviewer-account',
      oauthCredentials: {
        provider: 'openai-codex',
        credentialId: 'admitted-reviewer-account',
        accountId: 'admitted-chatgpt-account',
        access: 'admitted-reviewer-token',
        refresh: 'admitted-reviewer-refresh',
        expires: OAUTH_EXPIRES_AT,
      },
    }),
  })
  if (!token) throw new Error('Expected an OpenAI Codex Reviewer Turn binding')
  const binding = resolveHbsApprovalReviewTurnBinding(token, { sessionId, turnId })
  if (!binding) throw new Error('Expected resolved OpenAI Codex Reviewer claims')
  const evidence = issueHbsApprovalReviewEvidenceFromMainSnapshot(binding, messages)
  if (!evidence) throw new Error('Expected OpenAI Codex Reviewer evidence')
  const workspaceBinding = resolveMainHbsWorkspaceBinding({
    sessionId,
    selectors: [workspaceRoot],
    registeredWorkspaces: [{
      id: 'workspace-reviewer-openai-codex-e2e',
      path: workspaceRoot,
      sessionId,
    }],
    platform: 'win32',
  })
  if (workspaceBinding.status !== 'ready') throw new Error(workspaceBinding.reasonCode)
  const permissionState = createHbsTurnPermissionState({
    sessionId,
    turnId,
    workspaceBinding: workspaceBinding.binding,
    approvalReviewBinding: token,
    selection: {
      schemaVersion: 1,
      sessionId,
      profileId: ':workspace',
      approvalReviewer: 'reviewer',
      modeId: 'approve_for_me',
      revision: 1,
      selectedAt: '2099-01-01T00:00:00.000Z',
      source: 'session-metadata',
    },
    platform: 'win32',
    sourceEnvironment: {},
  })
  if (permissionState.status !== 'ready') throw new Error(permissionState.reasonCode)
  const facts = issueHbsApprovalReviewFacts({
    schemaVersion: 1,
    requestId: 'reviewer-openai-codex-e2e-request',
    sessionId,
    turnId,
    principalKind: 'root-agent',
    principalId: 'root-agent:main',
    providerToolCallIdentity: 'reviewer-openai-codex-e2e-tool-call',
    capabilityId: 'builtin:profile-tools:run_command',
    invocationDigest: DIGEST,
    permissionStateDigest: permissionState.state.stateDigest,
    reviewBindingDigest: binding.digest,
    authorizationContextDigest: binding.authorizationContext.digest,
    reviewerOwnerDigest: binding.reviewerOwner.digest,
    authorizationContext: binding.authorizationContext,
    reviewEvidenceContextDigest: evidence.digest,
    reviewEvidenceContext: evidence,
    parentTurnDeniedReadPolicy: [],
    requestKind: 'full_access',
    command: 'npm run verify',
    canonicalWorkdir: workspaceRoot,
    workdirOutsideWorkspace: false,
    justification: 'Verify the exact repository change requested by the user.',
    activeProfileId: ':workspace',
    requestedProfileId: ':danger-full-access',
    expiresAt: new Date(OAUTH_EXPIRES_AT).toISOString(),
  })
  if (!facts) throw new Error('Expected issued OpenAI Codex Reviewer facts')
  if (!bindApprovalReviewerReadOnlyEnvironment(facts, permissionState.state, binding)) {
    throw new Error('Expected bound OpenAI Codex Reviewer environment')
  }
  return { binding, facts, workspaceRoot }
}

function issueDeepSeekReview() {
  return issueOpenAICodexReview({
    executionRoute: {
      kind: 'direct_model',
      backendType: 'native_agent',
      providerId: 'deepseek',
      modelId: 'deepseek-v4-flash',
      authOwner: 'host',
    },
    providerConfig: createTestProviderConfig({
      provider: 'deepseek',
      apiKey: 'admitted-deepseek-reviewer-key',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-v4-flash',
      openaiProtocol: 'chat_completions',
    }),
  })
}

async function collectReviewerTransport(
  sessionId: string,
  options: Readonly<{
    config?: ProviderConfig
    issuedReview?: ReturnType<typeof issueOpenAICodexReview>
  }> = {},
): Promise<ChatChunk[]> {
  const issued = options.issuedReview ?? issueOpenAICodexReview()
  const environment = createApprovalReviewerReadOnlyEnvironment({
    facts: issued.facts,
    binding: issued.binding,
    deadlineMs: Date.now() + 60_000,
  })
  if (!environment) throw new Error('Expected an issued OpenAI Codex Reviewer environment')
  const reviewerOwner = options.config
    ? Object.freeze({
        ...issued.binding.reviewerOwner,
        providerConfig: Object.freeze({ ...options.config }),
      })
    : issued.binding.reviewerOwner
  const request: HbsApprovalReviewerCompletionRequest = Object.freeze({
    requestId: `${issued.facts.requestId}:${sessionId}`,
    sessionId: issued.facts.sessionId,
    systemPrompt: HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT,
    userPrompt: 'Inspect the exact planned action.',
    signal: new AbortController().signal,
    allowedTools: APPROVAL_REVIEWER_READ_ONLY_TOOL_NAMES,
    reviewerReadOnlyEnvironment: environment,
    finalOutputJsonSchema: issueHbsApprovalReviewerFinalOutputSchema(),
    model: reviewerOwner.executionRoute.modelId,
    reviewerOwner,
  })
  try {
    const content = await completeProviderOwnedGuardianSampling({
      kind: 'approval-reviewer',
      request,
    }, {
      nonce: sessionId,
    })
    return [
      { type: 'text', content },
      { type: 'done', content: '', finishReason: 'stop' },
    ]
  } catch (error) {
    const failure = error && typeof error === 'object'
      ? (error as { reviewerFailure?: Readonly<Record<string, unknown>> }).reviewerFailure
      : undefined
    const code = typeof failure?.code === 'string'
      ? failure.code
      : error instanceof Error ? error.message : 'hbs_approval_reviewer_provider_failed'
    const status = typeof failure?.httpStatus === 'number' ? failure.httpStatus : undefined
    const providerCode = typeof failure?.providerCode === 'string'
      ? failure.providerCode
      : undefined
    const providerErrorType = typeof failure?.errorType === 'string'
      ? failure.errorType
      : undefined
    return [{
      type: 'error',
      content: code,
      code,
      ...(status === undefined ? {} : { status }),
      recoveryPolicy: createProviderErrorRecoveryPolicy({
        provider: reviewerOwner.providerConfig.provider,
        model: reviewerOwner.executionRoute.modelId,
        message: code,
        code,
        ...(status === undefined ? {} : { status }),
        ...(providerCode === undefined ? {} : { providerCode }),
        ...(providerErrorType === undefined ? {} : { providerErrorType }),
        retryable: failure?.retryable === true,
      }),
    }]
  } finally {
    await environment.close()
  }
}

function createProductionReviewerCompletion(): HbsApprovalReviewerCompletionPort {
  return async (input) => await completeProviderOwnedGuardianSampling({
    kind: 'approval-reviewer',
    request: input,
  })
}

describe('xAI Reviewer capability through Main and the real Responses SDK', () => {
  beforeEach(() => {
    transportHarness.useResponsesSdk = true
    transportHarness.netFetch.mockReset()
  })
  const issue = (model: string, override?: boolean, baseUrl?: string) => issueOpenAICodexReview({
    executionRoute: { kind: 'direct_model', backendType: 'native_agent', providerId: 'xai', modelId: model, authOwner: 'host' },
    providerConfig: createTestProviderConfig({
      provider: 'xai',
      model,
      apiKey: 'synthetic-xai-key',
      contextWindowTokens: 200_000,
      ...(override === undefined ? {} : { finalOutputJsonSchemaCapabilityOverride: override }),
      ...(baseUrl ? { baseUrl } : {}),
    }),
  })
  const output = (value: string) => new Response(`data: ${JSON.stringify({ type: 'response.completed', response: {
    id: 'response-xai-review', status: 'completed', output: [{ type: 'message', id: 'msg-xai-review', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: value, annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
  } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })

  it.each([
    { model: 'grok-4.20-0309-reasoning', native: true },
    { model: 'grok-4.20-reasoning-latest', native: true },
    { model: 'grok-4.20-beta', native: true },
    { model: 'grok-4.7', native: true },
    { model: 'grok-4.20', override: false, native: false },
    { model: 'grok-unlisted-reviewer', native: true },
    { model: 'grok-unlisted-reviewer', override: false, native: false },
    { model: 'grok-4.20', baseUrl: 'https://gateway.invalid/v1', native: true },
    { model: 'grok-4.20', baseUrl: 'https://gateway.invalid/v1', override: false, native: false },
    { model: 'grok-4.20', baseUrl: 'https://gateway.invalid/v1', override: true, native: true },
  ])('sends the declared schema for $model with native=$native on its exact route', async item => {
    const requests: Array<Record<string, unknown>> = []
    transportHarness.netFetch.mockImplementation(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return output('{"outcome":"allow"}')
    })
    const chunks = await collectReviewerTransport(`xai-${item.model}`, { issuedReview: issue(item.model, item.override, item.baseUrl) })
    expect(chunks).toEqual([{ type: 'text', content: '{"outcome":"allow"}' }, { type: 'done', content: '', finishReason: 'stop' }])
    expect(requests).toHaveLength(1)
    expect(Boolean((requests[0].text as { format?: unknown } | undefined)?.format)).toBe(item.native)
  })

  it.each([
    { model: 'grok-4.20-0309-reasoning', override: undefined, expectedRequests: 1 },
    { model: 'grok-unlisted-reviewer', override: undefined, expectedRequests: 1 },
    { model: 'grok-unlisted-reviewer', override: false, expectedRequests: 2 },
  ])(
    'uses the actual capability for $model (override=$override) while retaining two-phase fallback when disabled', async ({ model, override, expectedRequests }) => {
      const requests: Array<Record<string, unknown>> = []
      transportHarness.netFetch.mockImplementation(async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as Record<string, unknown>
        requests.push(request)
        return output((request.text as { format?: unknown } | undefined)?.format || requests.length > 1 ? '{"outcome":"allow"}' : 'The review is complete.')
      })
      expect((await collectReviewerTransport(`xai-phase-${model}`, { issuedReview: issue(model, override) }))[0]).toEqual({ type: 'text', content: '{"outcome":"allow"}' })
      expect(requests).toHaveLength(expectedRequests)
    },
  )

  it('keeps an invalid non-native fallback failed closed through the outer reviewer', async () => {
    transportHarness.netFetch.mockImplementation(async () => output('The review is complete.'))
    const issued = issue('grok-unlisted-reviewer', false)
    const reviewer = createHbsModelApprovalReviewer({ complete: createProductionReviewerCompletion(), timeoutMs: 10_000 })
    const decision = await reviewer.review(issued.facts, issued.binding)
    expect(decision).toMatchObject({ decision: 'deny', status: 'failed_closed', explicitDenial: false, attemptCount: 3 })
    expect(transportHarness.netFetch).toHaveBeenCalledTimes(6)
  })
})

describe('OpenAI Codex Reviewer outer retry composition', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    transportHarness.netFetch.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives a fixed format correction on retry and keeps attempt diagnostics without echoing the invalid response', async () => {
    const issued = issueOpenAICodexReview()
    const complete = vi.fn<HbsApprovalReviewerCompletionPort>()
      .mockImplementationOnce(async request => {
        request.onProgress?.({ stage: 'sampling', modelStepStarted: true, reasoningEffort: 'low', responseObserved: true })
        request.onProgress?.({ modelUsage: { modelRequestId: `${request.requestId}:attempt:${request.attempt}:sample`, phase: 'sampling', tokens: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, final: true } })
        return 'SECRET_INVALID_REVIEW_RESPONSE'
      })
      .mockImplementationOnce(async request => {
        request.onProgress?.({ stage: 'sampling', modelStepStarted: true, reasoningEffort: 'low', responseObserved: true })
        request.onProgress?.({ modelUsage: { modelRequestId: `${request.requestId}:attempt:${request.attempt}:sample`, phase: 'sampling', tokens: { inputTokens: 110, outputTokens: 30, totalTokens: 140 }, final: true } })
        return '{"outcome":"allow"}'
      })
    const reviewer = createHbsModelApprovalReviewer({ complete, timeoutMs: 10_000 })
    const pending = withApprovalReviewDisplay({ sessionId: issued.facts.sessionId, turnId: issued.facts.turnId,
      invocationId: issued.facts.providerToolCallIdentity, callId: 'reviewed-call', modelTurn: 1, signal: new AbortController().signal }, async () => ({
      displayJson: undefined,
      result: await reviewHbsGuardianApprovalAction({ reviewer, facts: issued.facts, binding: issued.binding }),
    }))
    await vi.advanceTimersByTimeAsync(500)
    const outcome = await pending
    expect(outcome.result).toMatchObject({ status: 'completed', decision: { decision: 'approve', attemptCount: 2 } })
    expect(complete.mock.calls[1][0].userPrompt).toContain('宿主无法解析上一次审批结果。')
    expect(complete.mock.calls[1][0].userPrompt).not.toContain('SECRET_INVALID_REVIEW_RESPONSE')
    const display = readToolCallApprovalReview(outcome.displayJson)
    expect(display).toMatchObject({ state: 'allowed', diagnostics: { attempt: 2, retryReason: 'decision_format',
      provider: 'openai-codex', reasoningEffort: 'low', modelSteps: 2, toolCalls: 0 } })
    expect(display?.diagnostics?.elapsedMs).toBeGreaterThanOrEqual(200)
    expect(display?.diagnostics?.firstResponseMs).toBeDefined()
    expect(outcome.displayJson).not.toContain('SECRET_INVALID_REVIEW_RESPONSE')
    expect(display?.diagnostics?.modelUsage?.map(request => ({ attempt: request.attempt, total: request.tokens.totalTokens }))).toEqual([{ attempt: 1, total: 120 }, { attempt: 2, total: 140 }])
    expect(complete).toHaveBeenCalledTimes(2)
  })

  it('issues exactly one POST per failed sampling and fails closed after three outer attempts', async () => {
    transportHarness.netFetch
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
    const issued = issueOpenAICodexReview()
    const complete = vi.fn(createProductionReviewerCompletion())
    const reviewer = createHbsModelApprovalReviewer({ complete, timeoutMs: 10_000 })

    const pending = reviewer.review(issued.facts, issued.binding)
    await vi.advanceTimersByTimeAsync(1_000)

    await expect(pending).resolves.toMatchObject({
      decision: 'deny',
      status: 'failed_closed',
      riskLevel: null,
      userAuthorization: null,
      explicitDenial: false,
      attemptCount: 3,
      rationale: expect.stringContaining('exhausted'),
    })
    expect(complete).toHaveBeenCalledTimes(3)
    expect(transportHarness.netFetch).toHaveBeenCalledTimes(3)
    for (const [, init] of transportHarness.netFetch.mock.calls) {
      expect(init?.method).toBe('POST')
    }
  })

  it('retains known charges from provider failures across all attempts', async () => {
    const issued = issueOpenAICodexReview()
    const complete = vi.fn<HbsApprovalReviewerCompletionPort>(async request => {
      request.onProgress?.({ modelUsage: { modelRequestId: `${request.requestId}:${request.attempt}`, phase: 'sampling',
        tokens: request.attempt === 1 ? { inputTokens: 10 } : { inputTokens: 20, outputTokens: 5, totalTokens: 25 }, final: request.attempt !== 1 } })
      if (request.attempt !== 3) throw issueHbsApprovalReviewerCompletionError({ phase: 'provider_completion', code: 'hbs_approval_reviewer_provider_failed', retryable: true })
      return '{"outcome":"allow"}'
    })
    const reviewer = createHbsModelApprovalReviewer({ complete })
    const pending = withApprovalReviewDisplay({ sessionId: issued.facts.sessionId, turnId: issued.facts.turnId, invocationId: issued.facts.providerToolCallIdentity,
      callId: 'retries', modelTurn: 1, signal: new AbortController().signal }, async () => ({ displayJson: undefined,
      result: await reviewHbsGuardianApprovalAction({ reviewer, facts: issued.facts, binding: issued.binding }) }))
    await vi.advanceTimersByTimeAsync(2_000)
    const outcome = await pending
    expect(outcome.result).toMatchObject({ decision: { decision: 'approve', attemptCount: 3 } })
    expect(complete).toHaveBeenCalledTimes(3)
    const requests = readToolCallApprovalReview(outcome.displayJson)!.diagnostics!.modelUsage!
    expect(requests.map(request => [request.attempt, request.final, request.tokens.totalTokens])).toEqual([[1, false, undefined], [2, true, 25], [3, true, 25]])
  })

  it('retains a partial report when the shared deadline cancels the request', async () => {
    const issued = issueOpenAICodexReview()
    const complete = vi.fn<HbsApprovalReviewerCompletionPort>(async request => {
      request.onProgress?.({ modelUsage: { modelRequestId: `${request.requestId}:sample`, phase: 'sampling', tokens: { inputTokens: 17 } } })
      return await new Promise<string>((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    })
    const reviewer = createHbsModelApprovalReviewer({ complete, timeoutMs: 500 })
    const pending = withApprovalReviewDisplay({ sessionId: issued.facts.sessionId, turnId: issued.facts.turnId, invocationId: issued.facts.providerToolCallIdentity,
      callId: 'timeout', modelTurn: 1, signal: new AbortController().signal }, async () => ({ displayJson: undefined,
      result: await reviewHbsGuardianApprovalAction({ reviewer, facts: issued.facts, binding: issued.binding }) }))
    await vi.advanceTimersByTimeAsync(500)
    const outcome = await pending
    expect(outcome.result).toMatchObject({ decision: { status: 'timed_out', explicitDenial: false, attemptCount: 1 } })
    expect(complete).toHaveBeenCalledOnce()
    expect(readToolCallApprovalReview(outcome.displayJson)!.diagnostics!.modelUsage).toEqual([expect.objectContaining({ attempt: 1, final: false, tokens: { inputTokens: 17 } })])
  })

  it('keeps each sampling to one POST when the second outer attempt succeeds', async () => {
    transportHarness.netFetch
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(reviewerSseResponse())
    const issued = issueOpenAICodexReview()
    const complete = vi.fn(createProductionReviewerCompletion())
    const reviewer = createHbsModelApprovalReviewer({ complete, timeoutMs: 10_000 })

    const pending = reviewer.review(issued.facts, issued.binding)
    await vi.advanceTimersByTimeAsync(500)

    await expect(pending).resolves.toMatchObject({
      decision: 'approve',
      status: 'completed',
      attemptCount: 2,
    })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(transportHarness.netFetch).toHaveBeenCalledTimes(2)
  })

  it('shares one deadline across attempts instead of resetting it for the second POST', async () => {
    transportHarness.netFetch
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockImplementationOnce(async (_url, init) => await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        const rejectAborted = () => reject(new DOMException('Aborted', 'AbortError'))
        if (signal?.aborted) rejectAborted()
        else signal?.addEventListener('abort', rejectAborted, { once: true })
      }))
    const issued = issueOpenAICodexReview()
    const complete = vi.fn(createProductionReviewerCompletion())
    const reviewer = createHbsModelApprovalReviewer({ complete, timeoutMs: 500 })

    const pending = reviewer.review(issued.facts, issued.binding)
    await vi.advanceTimersByTimeAsync(499)
    expect(complete).toHaveBeenCalledTimes(2)
    expect(transportHarness.netFetch).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({
      decision: 'deny',
      status: 'timed_out',
      riskLevel: null,
      userAuthorization: null,
      explicitDenial: false,
      attemptCount: 2,
    })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(transportHarness.netFetch).toHaveBeenCalledTimes(2)
  })

  it('records a sampling deadline with no observed model output and keeps the timeout non-denial', async () => {
    transportHarness.netFetch.mockImplementation(async (_url, init) => await new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      const rejectAborted = () => reject(new DOMException('Aborted', 'AbortError'))
      if (signal?.aborted) rejectAborted()
      else signal?.addEventListener('abort', rejectAborted, { once: true })
    }))
    const issued = issueOpenAICodexReview()
    const reviewer = createHbsModelApprovalReviewer({ complete: createProductionReviewerCompletion(), timeoutMs: 500 })
    const pending = withApprovalReviewDisplay({ sessionId: issued.facts.sessionId, turnId: issued.facts.turnId,
      invocationId: issued.facts.providerToolCallIdentity, callId: 'slow-review', modelTurn: 1, signal: new AbortController().signal }, async () => ({
      displayJson: undefined,
      result: await reviewHbsGuardianApprovalAction({ reviewer, facts: issued.facts, binding: issued.binding }),
    }))
    await vi.advanceTimersByTimeAsync(500)
    const outcome = await pending
    expect(outcome.result).toMatchObject({ status: 'completed', decision: { status: 'timed_out', explicitDenial: false, attemptCount: 1 } })
    const display = readToolCallApprovalReview(outcome.displayJson)
    expect(display).toMatchObject({ state: 'incomplete', incomplete: 'timed_out', diagnostics: { stage: 'sampling',
      attempt: 1, modelSteps: 1, toolCalls: 0, provider: 'openai-codex', reasoningEffort: 'low' } })
    expect(display?.diagnostics?.elapsedMs).toBeGreaterThanOrEqual(500)
    expect(display?.diagnostics?.stageMs.sampling).toBeGreaterThan(0)
    expect(display?.diagnostics?.firstResponseMs).toBeUndefined()
    expect(JSON.stringify(display)).not.toContain('immutable-oauth-access')
  })

  it.each(['decision', 'cancel'] as const)('freezes %s diagnostics before delayed environment cleanup completes', async mode => {
    const createEnvironment = reviewerEnvironmentModule.createApprovalReviewerReadOnlyEnvironment
    let releaseCleanup!: () => void
    let cleanupFinished!: () => void
    const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve })
    const cleanupComplete = new Promise<void>(resolve => { cleanupFinished = resolve })
    let cleanupEntered = false
    const environmentSpy = vi.spyOn(reviewerEnvironmentModule, 'createApprovalReviewerReadOnlyEnvironment').mockImplementation(input => {
      const environment = createEnvironment(input)
      return environment && { ...environment, async close() {
        cleanupEntered = true
        await cleanupGate
        await environment.close()
        cleanupFinished()
      } }
    })
    const signal = new AbortController()
    const issued = issueOpenAICodexReview()
    const complete: HbsApprovalReviewerCompletionPort = async request => {
      request.onProgress?.({ stage: 'sampling', modelStepStarted: true, reasoningEffort: 'low' })
      if (mode === 'cancel') return await new Promise<string>(() => {})
      await new Promise<void>(resolve => setTimeout(resolve, 100))
      request.onProgress?.({ responseObserved: true })
      return '{"outcome":"allow"}'
    }
    const reviewer = createHbsModelApprovalReviewer({ complete, timeoutMs: 10_000 })
    try {
      const pending = withApprovalReviewDisplay({ sessionId: issued.facts.sessionId, turnId: issued.facts.turnId,
        invocationId: issued.facts.providerToolCallIdentity, callId: 'cleanup-review', modelTurn: 1, signal: signal.signal }, async () => ({
        displayJson: undefined,
        result: await reviewHbsGuardianApprovalAction({ reviewer, facts: issued.facts, binding: issued.binding, signal: signal.signal }),
      }))
      await vi.advanceTimersByTimeAsync(100)
      if (mode === 'cancel') signal.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(cleanupEntered).toBe(true)
      await vi.advanceTimersByTimeAsync(1000)
      releaseCleanup()
      const outcome = await pending
      await cleanupComplete
      const display = readToolCallApprovalReview(outcome.displayJson)
      expect(display).toMatchObject({ state: mode === 'cancel' ? 'incomplete' : 'allowed', diagnostics: {
        elapsedMs: 100, stage: mode === 'cancel' ? 'sampling' : 'finalizing', modelSteps: 1,
        stageMs: { preparing: 0, sampling: 100, investigating: 0, finalizing: 0 },
      } })
      if (mode === 'cancel') expect(display?.incomplete).toBe('aborted')
    } finally {
      releaseCleanup()
      environmentSpy.mockRestore()
    }
  })

  it('executes a private Codex tool call and returns its bounded result before final JSON sampling', async () => {
    const issued = issueOpenAICodexReview()
    const artifactRoot = fs.mkdtempSync(path.join(issued.workspaceRoot, 'reviewer-codex-e2e-'))
    const imagePath = path.join(artifactRoot, 'pixel.png')
    fs.writeFileSync(imagePath, Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ))
    transportHarness.netFetch
      .mockResolvedValueOnce(reviewerToolCallSseResponse(imagePath))
      .mockResolvedValueOnce(reviewerSseResponse())
    const reviewer = createHbsModelApprovalReviewer({
      complete: createProductionReviewerCompletion(),
      timeoutMs: 10_000,
    })

    const pending = reviewer.review(issued.facts, issued.binding)
    await vi.advanceTimersByTimeAsync(1_000)
    try {
      const decision = await pending
      expect(decision).toMatchObject({
        decision: 'approve',
        status: 'completed',
        attemptCount: 1,
      })
    } finally {
      fs.rmSync(artifactRoot, { recursive: true, force: true })
    }
    expect(transportHarness.netFetch).toHaveBeenCalledTimes(2)
    const bodies = transportHarness.netFetch.mock.calls.map(([, init]) => (
      JSON.parse(String(init?.body)) as Record<string, unknown>
    ))
    expect(bodies[0]).toMatchObject({
      tools: [
        expect.objectContaining({ name: 'read_review_evidence' }),
        expect.objectContaining({ name: 'exec_command' }),
        expect.objectContaining({ name: 'control_command' }),
        expect.objectContaining({ name: 'view_image' }),
      ],
      parallel_tool_calls: false,
    })
    expect(JSON.stringify(bodies[1].input)).toContain('imageAvailable')
    for (const body of bodies.slice(1)) {
      const replayInput = body.input as Array<Record<string, unknown>>
      expect(replayInput.filter((item) => item.type === 'reasoning')).toEqual([
        expect.objectContaining({
          id: 'reviewer-reasoning-item',
          encrypted_content: 'sealed-reviewer-e2e-reasoning',
        }),
      ])
      expect(replayInput.filter((item) => (
        item.type === 'function_call' && item.call_id === 'reviewer-view-call'
      ))).toEqual([
        expect.objectContaining({
          id: 'reviewer-tool-item',
          name: 'view_image',
        }),
      ])
    }
    expect(bodies[1]).toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ name: 'view_image' })]),
      text: { format: { type: 'json_schema', name: 'hbs_approval_review' } },
    })
  })
})

describe('DeepSeek Reviewer synthetic-session transcript isolation', () => {
  beforeEach(() => {
    vi.useRealTimers()
    transportHarness.completionCreate.mockReset()
    transportHarness.netFetch.mockReset()
  })

  it('completes a read-only tool turn and explicit deny without touching the durable store', async () => {
    const issued = issueDeepSeekReview()
    const durableProbe = installForeignKeyFailingReviewerTranscriptStoreProbe()
    const reviewerSyntheticSessionId = 'reviewer-openai-codex-e2e-session:transport-attempt-1'
    getCapabilityBroker().recordProviderTurnSettlementProjection(
      reviewerSyntheticSessionId,
      undefined,
    )
    transportHarness.completionCreate
      .mockImplementationOnce(() => deepSeekReviewerToolCallResponse(
        'I will inspect the workspace before deciding.',
      ))
      .mockImplementationOnce(() => deepSeekReviewerDecisionResponse(
        'Investigation complete.',
      ))
      .mockImplementationOnce(() => deepSeekReviewerDecisionResponse(JSON.stringify({
        risk_level: 'critical',
        user_authorization: 'unknown',
        authorization_disposition: 'not_explicitly_denied',
        outcome: 'deny',
        rationale: 'The requested action is not authorized.',
      })))
    const reviewer = createHbsModelApprovalReviewer({
      complete: createProductionReviewerCompletion(),
      timeoutMs: 10_000,
    })

    const decision = await reviewer.review(issued.facts, issued.binding)
    expect(decision).toMatchObject({
      decision: 'deny',
      status: 'completed',
      riskLevel: 'critical',
      userAuthorization: 'unknown',
      explicitDenial: true,
      attemptCount: 1,
      rationale: 'The requested action is not authorized.',
    })

    expect(transportHarness.completionCreate).toHaveBeenCalledTimes(3)
    expect(transportHarness.netFetch).not.toHaveBeenCalled()
    expect(durableProbe.stats).toEqual({ loadCalls: 0, upsertCalls: 0 })
    expect(getCapabilityBroker().getProviderTurnSettlementProjection(
      reviewerSyntheticSessionId,
    )).toBeUndefined()
  })

  it('keeps the global store durable and surfaces its foreign-key-shaped commit failure', () => {
    const durableProbe = installForeignKeyFailingReviewerTranscriptStoreProbe()

    expect(() => durableProbe.commitOrdinaryTranscript())
      .toThrow('FOREIGN KEY constraint failed')

    expect(durableProbe.stats).toEqual({ loadCalls: 0, upsertCalls: 1 })
    expect(transportHarness.netFetch).not.toHaveBeenCalled()
  })
})

describe('OpenAI Codex Reviewer structured transport', () => {
  beforeEach(() => {
    vi.useRealTimers()
    transportHarness.netFetch.mockReset()
    transportHarness.netFetch.mockImplementation(async () => reviewerSseResponse())
    transportHarness.resolveProviderOAuthCredentials.mockReset()
  })

  it('requests admitted tools and the strict final schema in one native SSE sample', async () => {
    const chunks = await collectReviewerTransport('reviewer-schema-session')

    expect(chunks).toContainEqual(expect.objectContaining({ type: 'done', finishReason: 'stop' }))
    expect(transportHarness.netFetch).toHaveBeenCalledOnce()
    const investigationRequest = transportHarness.netFetch.mock.calls[0]
    expect(investigationRequest?.[0]).toBe('https://chatgpt.com/backend-api/codex/responses')
    const investigationBody = JSON.parse(String(investigationRequest?.[1]?.body))
    expect(investigationBody).toMatchObject({
      tools: [
        expect.objectContaining({ name: 'read_review_evidence' }),
        expect.objectContaining({ name: 'exec_command' }),
        expect.objectContaining({ name: 'control_command' }),
        expect.objectContaining({ name: 'view_image' }),
      ],
      parallel_tool_calls: false,
    })
    expect(investigationBody).toMatchObject({
      stream: true,
      store: false,
      text: {
        format: {
          type: 'json_schema',
          name: 'hbs_approval_review',
          strict: true,
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['risk_level', 'user_authorization', 'outcome', 'rationale'],
          },
        },
      },
    })
    for (const [, init] of transportHarness.netFetch.mock.calls) {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer admitted-reviewer-token')
      expect(new Headers(init?.headers).get('chatgpt-account-id')).toBe('admitted-chatgpt-account')
    }
  })

  it('fails closed when streamed Reviewer text differs from the final structured output', async () => {
    queueReviewerFinalResponse(new Response([
      'data: {"type":"response.output_text.delta","delta":"{\\"outcome\\":\\"allow\\"}"}',
      '',
      'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"{\\"outcome\\":\\"deny\\"}"}]}]}}',
      '',
    ].join('\n')))

    const chunks = await collectReviewerTransport('reviewer-final-output-mismatch')

    expect(transportHarness.netFetch).toHaveBeenCalledOnce()
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_response_incomplete',
    }))
    expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'done' }))
  })

  it('rejects a valid Reviewer JSON prefix followed by an incomplete terminal event', async () => {
    queueReviewerFinalResponse(new Response([
      'data: {"type":"response.output_text.delta","delta":"{\\"outcome\\":\\"allow\\"}"}',
      '',
      'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}',
      '',
    ].join('\n')))

    const chunks = await collectReviewerTransport('reviewer-incomplete-prefix')

    expect(transportHarness.netFetch).toHaveBeenCalledOnce()
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_response_incomplete',
    }))
    expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'done' }))
  })

  it('rejects response.completed without an explicit completed response status', async () => {
    queueReviewerFinalResponse(new Response([
      'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"{\\"outcome\\":\\"allow\\"}"}]}]}}',
      '',
    ].join('\n')))

    const chunks = await collectReviewerTransport('reviewer-missing-status')

    expect(transportHarness.netFetch).toHaveBeenCalledOnce()
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_response_incomplete',
    }))
    expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'done' }))
  })

  it('retains incomplete status when a long response ends without a terminal event', async () => {
    const oversized = 'x'.repeat(REVIEWER_SSE_LIMITS.maxTextChars + 1)
    queueReviewerFinalResponse(new Response([
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: oversized })}`,
      '',
    ].join('\n')))

    const chunks = await collectReviewerTransport('reviewer-text-limit')

    expect(transportHarness.netFetch).toHaveBeenCalledOnce()
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_response_incomplete',
    }))
    expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'done' }))
  })

  it.each([
    {
      label: 'single SSE frame',
      body: () => `data: ${JSON.stringify({
        type: 'unknown',
        padding: 'x'.repeat(REVIEWER_SSE_LIMITS.maxFrameChars),
      })}\n\n`,
    },
    {
      label: 'pending SSE buffer',
      body: () => 'x'.repeat(REVIEWER_SSE_LIMITS.maxBufferChars + 1),
    },
  ])('fails closed with incomplete status when a large $label ends without a terminal event', async ({ body }) => {
    transportHarness.netFetch.mockResolvedValueOnce(new Response(body()))

    const chunks = await collectReviewerTransport('reviewer-sse-limit')

    expect(transportHarness.netFetch).toHaveBeenCalledOnce()
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_response_incomplete',
    }))
    expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'done' }))
  })

  it.each(['frame', 'buffer'] as const)('retains incomplete stream failure for large non-terminal %s through the full Reviewer decision', async scope => {
    const body = scope === 'frame' ? `data: ${JSON.stringify({ type: 'unknown', padding: 'x'.repeat(REVIEWER_SSE_LIMITS.maxFrameChars) })}\n\n`
      : 'x'.repeat(REVIEWER_SSE_LIMITS.maxBufferChars + 1)
    transportHarness.netFetch.mockResolvedValueOnce(new Response(body))
    const issued = issueOpenAICodexReview()
    const reviewer = createHbsModelApprovalReviewer({ complete: createProductionReviewerCompletion() })
    const outcome = await withApprovalReviewDisplay({ sessionId: issued.facts.sessionId, turnId: issued.facts.turnId,
      invocationId: issued.facts.providerToolCallIdentity, callId: 'local-limit-review', modelTurn: 1, signal: new AbortController().signal }, async () => ({
      displayJson: undefined, result: await reviewHbsGuardianApprovalAction({ reviewer, facts: issued.facts, binding: issued.binding }),
    }))
    if (outcome.result.status !== 'completed') throw new Error('Missing issued Reviewer decision')
    const decision = outcome.result.decision
    expect(decision).toMatchObject({ status: 'failed_closed', explicitDenial: false, attemptCount: 1,
      reviewerFailure: { code: 'approval_reviewer_openai_codex_response_incomplete', retryable: false, phase: 'provider_completion' } })
    expect(decision.reviewerFailure).not.toHaveProperty('httpStatus')
    expect(readToolCallApprovalReview(outcome.displayJson)).toMatchObject({ state: 'incomplete', incomplete: 'failed_closed' })
    expect(transportHarness.netFetch).toHaveBeenCalledOnce()
  })

  it.each([429, 500, 502, 503, 504])(
    'does not issue a second POST within the failed Reviewer sampling after HTTP %i',
    async (status) => {
      transportHarness.netFetch.mockResolvedValueOnce(new Response('busy', { status }))

      const chunks = await collectReviewerTransport(`reviewer-http-${status}`)

      expect(transportHarness.netFetch).toHaveBeenCalledOnce()
      expect(chunks).toContainEqual(expect.objectContaining({
        type: 'error',
        recoveryPolicy: expect.objectContaining({ retryable: true }),
      }))
    },
  )

  it('does not issue a second POST within a failed Reviewer network sampling', async () => {
    transportHarness.netFetch.mockRejectedValueOnce(new TypeError('network unavailable'))

    const chunks = await collectReviewerTransport('reviewer-network-failure')

    expect(transportHarness.netFetch).toHaveBeenCalledOnce()
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'error',
      recoveryPolicy: expect.objectContaining({ retryable: true }),
    }))
  })

  it('maps a Reviewer SSE connection failure as retryable without another POST', async () => {
    transportHarness.netFetch.mockResolvedValueOnce(new Response(new ReadableStream({
      pull() {
        throw new TypeError('response stream connection failed')
      },
    })))

    const chunks = await collectReviewerTransport('reviewer-stream-network-failure')

    expect(transportHarness.netFetch).toHaveBeenCalledOnce()
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'error',
      recoveryPolicy: expect.objectContaining({ retryable: true }),
    }))
  })

  it('keeps the admitted OAuth owner when the global account switches or logs out', async () => {
    transportHarness.resolveProviderOAuthCredentials.mockResolvedValue({
      provider: 'openai-codex',
      credentialId: 'switched-account',
      access: 'switched-token',
      refresh: 'switched-refresh',
      expires: Date.now() + 5 * 60_000,
    })

    await collectReviewerTransport('reviewer-account-switch')
    transportHarness.resolveProviderOAuthCredentials.mockResolvedValue(null)
    await collectReviewerTransport('reviewer-account-logout')

    expect(transportHarness.resolveProviderOAuthCredentials).not.toHaveBeenCalled()
    expect(transportHarness.netFetch).toHaveBeenCalledTimes(2)
    for (const [, init] of transportHarness.netFetch.mock.calls) {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer admitted-reviewer-token')
      expect(new Headers(init?.headers).get('chatgpt-account-id')).toBe('admitted-chatgpt-account')
    }
  })

  it('fails closed before Provider I/O when the admitted OAuth token is expired', async () => {
    const chunks = await collectReviewerTransport('reviewer-expired-owner', {
      config: createTestProviderConfig({
        provider: 'openai-codex',
        apiKey: undefined,
        model: undefined,
        oauthCredentials: {
          provider: 'openai-codex',
          credentialId: 'expired-account',
          accountId: 'expired-account',
          access: 'expired-token',
          refresh: 'expired-refresh',
          expires: Date.now() - 1,
        },
        credentialIdentity: 'oauth:expired-account',
      }),
    })

    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'error',
      code: 'approval_reviewer_openai_codex_credential_owner_invalid',
    }))
    expect(transportHarness.resolveProviderOAuthCredentials).not.toHaveBeenCalled()
    expect(transportHarness.netFetch).not.toHaveBeenCalled()
  })
})
