// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessEvent, type HarnessModelRequest, type HarnessProviderContinuation } from '@hongbaoshu/harness-core'
import type { AppConfig } from '../config/config-store'
import type { ProviderOAuthCredentials } from '../providers/auth/provider-oauth'

const harness = vi.hoisted(() => ({
  config: null as AppConfig | null,
  selectedId: 'a',
  fetch: vi.fn<typeof fetch>(),
  select: vi.fn(),

  resolveOAuth: vi.fn(),
  oauth: new Map<string, ProviderOAuthCredentials>(),
}))
vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock({
  app: { getVersion: () => '0.1.0-test' },
  net: { fetch: harness.fetch },
}).electronMock)
vi.mock('../tools/permissions/session-security-instance', async () => (
  await import('../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config/config-store')>(),
  loadConfig: () => harness.config,
  updateConfig: vi.fn(),
}))
vi.mock('../providers/auth/provider-auth-store', () => ({
  loadProviderOAuthCredentials: (_provider: string, id = 'a') => harness.oauth.get(id) ?? null,
  listProviderOAuthCredentials: () => [...harness.oauth.values()],
}))
vi.mock('../providers/auth/provider-oauth-service', () => ({
  resolveProviderOAuthCredentials: harness.resolveOAuth,
}))
vi.mock('../providers/auth/provider-credential-pool-service', () => ({
  selectProviderCredential: harness.select,

}))

import { resolveApiProviderConfig } from '../routing/api-provider-config'
import { ProviderManager } from './provider-manager'
import { encodeFixture } from '../providers/assets/test-support/image-fixtures.mts'
import { paddedPng } from '../providers/assets/test-support/padded-png'
import { hasProviderRequestManifestObserver, observeProviderRequestManifests } from '../providers/protocol/provider-request-manifest-observer'
import { createHbsHarnessCoreCompactionModel } from '../harness/compaction/compaction-model'
import { fingerprintProviderContinuationEndpoint } from '../providers/protocol/provider-continuation'
import { createResponsesHarnessModelRequest } from '../providers/openai-responses/harness-model'
import { createCredentialRoutedHarnessLease } from './provider-manager-credential-routing'
import { createProviderStreamAttempt } from '../providers/protocol/provider-stream-attempt'
import { readProviderRequestFailure, withProviderRequestFailure } from '../providers/protocol/provider-request-failure'
import { ANTHROPIC_HOSTED_WEB_SEARCH_PROFILE_ID } from '@shared/providers/providerHostedTools'
import { createTestHarnessModelRequest, createTestProviderConfig, textPart, userTextMessage } from '../providers/test-support'

const route = { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: 'custom', modelId: 'test-model' } as const
const managers: ProviderManager[] = []
const baseRequestOverrides = {
  sessionId: 'session',
  turnId: 'turn',
  modelId: 'test-model',
  messages: [userTextMessage('Read the file')],
  cacheHint: { key: 'prefix', stablePrefixMessageCount: 0 },
} as const

function configured(providerId: string = route.providerId, modelId: string = route.modelId) {
  const manager = new ProviderManager()
  managers.push(manager)
  const executionRoute = { ...route, providerId, modelId }
  manager.configureForExecutionRoute(executionRoute, {
    sessionId: 'session', providerConfig: resolveApiProviderConfig(providerId, modelId, harness.config!, 'session'),
  })
  const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session', executionRoute, model: modelId })
  if (!lease.model) throw new Error('Expected admitted raw model')
  return { manager, lease, model: lease.model }
}

function sse(delta: Record<string, unknown>, finishReason = 'stop'): Response {
  return new Response(`data: ${JSON.stringify({ id: 'response', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function rejected(status: number): Response {
  return new Response(JSON.stringify({ error: { message: 'upstream unavailable', type: 'rate_limit_error' } }), {
    status, headers: { 'content-type': 'application/json', 'retry-after': '12' },
  })
}

async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = []
  for await (const event of events) result.push(event)
  return result
}

beforeEach(() => {
  vi.clearAllMocks()
  harness.selectedId = 'a'
  harness.oauth.clear()
  harness.config = { activeMode: 'api', providers: { custom: { baseUrl: 'https://provider.example/v1', defaultModel: 'test-model',
    apiKeys: [{ id: 'a', name: 'A', apiKey: 'secret-a', enabled: true }, { id: 'b', name: 'B', apiKey: 'secret-b', enabled: true }],
    keyRotationMode: 'failover', activeApiKeyId: 'a',
  } } } as AppConfig
  harness.select.mockImplementation((_provider: string, _config: unknown, _session: string, options?: { exclude?: readonly string[] }) => {
    const id = [harness.selectedId, 'a', 'b'].find(candidate => !options?.exclude?.includes(candidate))
    return { credentialId: id, credentialFingerprint: id ? `fingerprint-${id}` : undefined, reason: 'sticky' }
  })
})
afterEach(() => { for (const manager of managers.splice(0)) manager.destroyAll(); vi.restoreAllMocks() })

describe('request-boundary credential routing through ProviderManager and Core', () => {
  it('projects a planner handoff with an empty native final answer onto the executor route', async () => {
    const config = createTestProviderConfig({ provider: 'openai-codex', model: 'gpt-6-luna' })
    const plan = { id: 'plan-call', name: 'exit_plan_mode', arguments: { plan: 'Write the file' }, argumentsJson: '{"plan":"Write the file"}' }
    const sample = createTestHarnessModelRequest({ ...baseRequestOverrides, modelId: config.model, messages: [
      { role: 'user', content: [textPart('Please write')] },
      { role: 'assistant', content: [], toolCalls: [plan] },
      { role: 'tool', content: [textPart('Plan accepted')], toolResult: { callId: plan.id, toolName: plan.name, status: 'completed', isError: false } },
      { role: 'assistant', content: [], providerContinuation: {
        schemaVersion: 1, provider: 'openai-codex', modelId: 'gpt-6.2-sol', protocol: 'openai-responses',
        data: { hbsCredentialScope: 'planner-scope', outputItems: [{ type: 'message', role: 'assistant', id: 'planner-native-id',
          phase: 'final_answer', content: [{ type: 'output_text', text: '' }] }] },
      } },
      { role: 'user', content: [textPart('Execute plan')] },
    ], turnStartMessageIndex: 4, cacheHint: { key: 'same-session', stablePrefixMessageCount: 5 },
    messageTimeline: { sourceMessageCount: 6, project: count => Math.max(0, count - 1) },
    context: [
      { id: 'fork', content: [textPart('Fork context')], metadata: { placement: 'fork_prefix', forkMessageIndex: 4 } },
      { id: 'step', content: [textPart('Step context')], metadata: { placement: 'model_step', projectedMessageIndex: 4 } },
    ] })
    const observed: HarnessModelRequest[] = []
    const detach = observeProviderRequestManifests(sample.cacheHint, vi.fn())
    const lease = createCredentialRoutedHarnessLease({
      provider: config.provider, initialLease: { release: vi.fn() },
      acceptsRequest: () => true, routing: { select: () => ({ credentialId: 'executor', reason: 'fixed', config }) },
      acquire: () => ({ release: vi.fn(), model: { async *stream(projected) {
        observed.push(projected)
        expect(hasProviderRequestManifestObserver(projected.cacheHint)).toBe(true)
        const wire = createResponsesHarnessModelRequest(config, projected)
        expect(JSON.stringify(wire.input)).toContain('Plan accepted')
        expect(JSON.stringify(wire.input)).not.toContain('planner-native-id')
        yield { type: 'done' }
      } } }),
    })
    try {
      expect((await collect(lease.model!.stream(sample))).at(-1)).toMatchObject({ type: 'done' })
      const [projected] = observed
      expect(projected!.messages).toEqual([...sample.messages.slice(0, 3), sample.messages[4]])
      expect(projected!.turnStartMessageIndex).toBe(3)
      expect(hasProviderRequestManifestObserver(projected!.cacheHint)).toBe(false)
      expect(hasProviderRequestManifestObserver(sample.cacheHint)).toBe(true)
      expect(projected!.cacheHint).toEqual({ key: 'same-session', stablePrefixMessageCount: 4 })
      expect([3, 4, 5, 6].map(count => projected!.messageTimeline!.project(count))).toEqual([2, 3, 3, 4])
      expect(projected!.context.map(entry => entry.metadata)).toEqual([
        { placement: 'fork_prefix', forkMessageIndex: 3 }, { placement: 'model_step', projectedMessageIndex: 3 },
      ])
      expect(sample.messages[3]?.providerContinuation?.modelId).toBe('gpt-6.2-sol')
    } finally { detach(); lease.release() }
  })

  it.each([
    [429, 'insufficient_quota', 'c'],
    [429, 'rate_limit_exceeded', 'b'],
    [402, 'billing_error', 'b'],
    [401, 'invalid_api_key', 'b'],
  ] as const)('skips a Token Plan sibling only on exhausted credits (%i %s)', async (status, code, next) => {
    harness.config!.providers.custom = {
      ...harness.config!.providers.custom,
      baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      apiKeys: ['a', 'b', 'c'].map(id => ({ id, name: id, apiKey: 'secret-' + id, quotaGroup: id === 'c' ? 'other' : 'seat' })),
    }
    harness.select.mockImplementation((_provider, _config, _session, { exclude }) => ({
      credentialId: ['a', 'b', 'c'].find(id => !exclude.includes(id)), reason: 'preferred',
    }))
    harness.fetch.mockResolvedValueOnce(Response.json({ error: { code, message: 'Rejected' } }, { status }))
      .mockResolvedValueOnce(sse({ content: 'Recovered' }))
    const { model, lease } = configured()
    try {
      const events = await collect(model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
      expect(events.at(-1)?.type).toBe('done')
      expect(harness.fetch.mock.calls.map(([url, init]) => new Request(url, init).headers.get('authorization')))
        .toEqual(['Bearer secret-a', 'Bearer secret-' + next])
    } finally { lease.release() }
  })

  it.each(['invalid_api_key', 'insufficient_quota'])('recovers from a pre-output stream %s on the next credential', async code => {
    const sent: (string | null)[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      sent.push(new Request(url, init).headers.get('authorization'))
      if (sent.length === 1) return new Response('data: ' + JSON.stringify({ error: { code, message: 'Rejected' } }) + '\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
      return sse({ content: 'Recovered' })
    })
    const { model, lease } = configured()
    try {
      const core = createHarnessCore({ model, config: { retry: { maxAttempts: 1 } } })
      const events = await collect(core.runTurn({ sessionId: 'session', message: [textPart('Continue')] }))
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(sent).toEqual(['Bearer secret-a', 'Bearer secret-b'])
    } finally { lease.release() }
  })

  it.each([
    ['HTTP', '410001', undefined],
    ['SSE', 410001, undefined],
    ['HTTP', 410001, 'billing_error'],
    ['SSE', '410001', 'insufficient_quota'],
  ] as const)('does not replay expired TokenHub Chat session over %s (code=%s, type=%s)', async (transport, code, type) => {
    harness.config!.providers.tencent_hunyuan = { ...harness.config!.providers.custom,
      baseUrl: 'https://tokenhub.tencentmaas.com/v1', defaultModel: 'hy4', openaiProtocol: 'chat_completions' }
    const error = { code, type, message: 'The upstream provider is offline (ECONNRESET).' }
    harness.fetch.mockImplementation(async () => transport === 'HTTP'
      ? Response.json({ error }, { status: 410 })
      : new Response(`event: error\ndata: ${JSON.stringify({ error })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }))
    const { model, lease } = configured('tencent_hunyuan', 'hy4')
    try {
      const core = createHarnessCore({ model, config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } } })
      const message = [textPart('Continue')]
      const events = await collect(core.runTurn({ sessionId: 'session', message }))
      expect(harness.fetch).toHaveBeenCalledOnce()
      expect(harness.select.mock.calls.some(call => call[3]?.exclude?.length)).toBe(false)
      expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'provider_session_expired_http_410',
        message: expect.stringContaining(error.message), retryable: false })
      expect((await core.getSession('session'))?.messages[0]?.content).toEqual(message)
    } finally { lease.release() }
  })

  it('forwards authenticated per-project Vertex history through the real credential lease after rotation', async () => {
    const endpoint = (id: string) => 'https://aiplatform.googleapis.com/v1/projects/' + id + '/locations/global/endpoints/openapi'
    const modelId = 'gemini-4-hydrogen'
    const providerId = 'google-vertex'
    harness.config = { activeMode: 'api', providers: { [providerId]: {
      baseUrl: endpoint('va'), defaultModel: modelId, keyRotationMode: 'round_robin',
      apiKeys: ['a', 'b'].map(id => ({ id, name: id, apiKey: 'key-' + id, baseUrl: endpoint('v' + id), enabled: true })),
    } } } as AppConfig
    harness.selectedId = 'b'
    const seen: unknown[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      expect(String(url)).toContain('/projects/vb/')
      if (String(url).endsWith('/interactions')) return new Response('not found', { status: 404 })
      seen.push(JSON.parse(String(init?.body)).contents[1].parts)
      return new Response('data: {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"ok"}]}}]}\n\n')
    })
    const manager = new ProviderManager()
    managers.push(manager)
    const executionRoute = { ...route, providerId, modelId }
    manager.configureForExecutionRoute(executionRoute, {
      sessionId: 'session', providerConfig: resolveApiProviderConfig(providerId, modelId, harness.config, 'session'),
    })
    const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session', executionRoute, model: modelId })
    const parts = [{ text: 'old thought', thought: true, thoughtSignature: 'private-signature' }, { text: 'answer' }] as const
    try {
      const events = await collect(lease.model!.stream(createTestHarnessModelRequest({ ...baseRequestOverrides, modelId, messages: [
        { role: 'user', content: [textPart('question')] }, { role: 'assistant', content: [textPart('answer')], providerContinuation: {
          provider: providerId, protocol: 'google-generate-content', modelId, schemaVersion: 1,
          data: { endpointScope: fingerprintProviderContinuationEndpoint(endpoint('va')), hbsCredentialScope: 'old-credential', parts },
        } }, { role: 'user', content: [textPart('continue')] },
      ] })))
      expect(events.at(-1)?.type).toBe('done')
      expect(seen).toEqual([parts])
    } finally { lease.release() }
  })

  it.each([
    ['xai', 'slow_down', true, 1],
    ['xai', 'rate_limit_exceeded', true, 2],
    ['openai', 'slow_down', true, 2],
    ['openai', 'rate_limit_exceeded', false, 1],
    ['anthropic', 'rate_limit_error', false, 1],
  ] as const)('respects %s %s retry scope (retryable=%s) before switching credentials', async (provider, code, retryable, count) => {
    const config = createTestProviderConfig({ provider })
    const headers = { 'retry-after': '12', ...(!retryable ? { 'x-should-retry': 'false' } : {}) }
    const error = withProviderRequestFailure({ type: 'error', message: 'busy', retryable: true },
      { status: 429, error: { code }, headers }, config)
    const acquire = vi.fn(() => ({ model: { async *stream() { yield error } }, release() {} }))
    const lease = createCredentialRoutedHarnessLease({
      provider, initialLease: { release() {} }, acceptsRequest: () => true, acquire,
      routing: { select: excluded => excluded.length > 1 ? null : {
        credentialId: excluded.length ? 'b' : 'a', reason: 'sticky', config,
      } },
    })
    try {
      const events = await collect(lease.model!.stream(createTestHarnessModelRequest(baseRequestOverrides)))
      expect(acquire).toHaveBeenCalledTimes(count)
      expect(events.at(-1)).toMatchObject({ type: 'error', retryable, retryAfterMs: 12000 })
    } finally { lease.release() }
  })

  describe.each([
    ['openai', 'responses', 'gpt-5', 'https://api.openai.com/v1', '/v1/responses'],
    ['openai', 'chat_completions', 'gpt-5', 'https://api.openai.com/v1', '/v1/chat/completions'],
    ['anthropic', 'anthropic_messages', 'claude-sonnet-4-6', 'https://api.anthropic.com', '/v1/messages'],
  ] as const)('%s %s image correction', (provider, openaiProtocol, modelId, baseUrl, path) => {
    it.each([
      [400, true], [413, true], [400, false], [413, false],
    ] as const)('respects retry advice on HTTP %i (veto=%s) without rotating credentials', async (status, veto) => {
      harness.config!.providers[provider] = { ...harness.config!.providers.custom, openaiProtocol, baseUrl, defaultModel: modelId, maxTokens: 1024 }
      const bytes = status === 400
        ? await encodeFixture({ create: { width: 320, height: 160, channels: 4, background: 'blue' } })
        : paddedPng(10_000)
      const original = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: bytes.toString('base64') } } as const
      const message = status === 400 ? 'Image dimensions exceed max allowed size of 64 pixels' : 'Request body exceeds 8000 bytes maximum'
      const requests: Request[] = []
      harness.fetch.mockImplementation(async (url, init) => {
        requests.push(new Request(url, init))
        return Response.json({ error: { message, type: 'invalid_request_error' } }, {
          status, headers: veto ? { 'x-should-retry': 'false' } : {},
        })
      })
      const { model, lease } = configured(provider, modelId)
      try {
        const core = createHarnessCore({ model, config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } } })
        const events = await collect(core.runTurn({ sessionId: 'session', message: [original] }))
        expect(requests).toHaveLength(veto ? 1 : 2)
        expect(new URL(requests[0]!.url).pathname).toBe(path)
        expect(await requests[0]!.text()).toContain(original.source.data)
        if (!veto) expect(await requests[1]!.text()).not.toContain(original.source.data)
        expect(events.filter(event => event.type === 'retry_scheduled')).toHaveLength(veto ? 0 : 1)
        const rejection = provider === 'anthropic' && status === 413 ? 'HTTP 413' : message
        expect(events.at(-1)).toMatchObject({ type: 'turn_failed', retryable: false, message: expect.stringContaining(rejection) })
        expect(harness.select.mock.calls.some(call => call[3]?.exclude?.length)).toBe(false)
        expect((await core.getSession('session'))?.messages[0]?.content).toEqual([original])
      } finally { lease.release() }
    })
  })

  it.each([401, 429])('does not switch keys on a %i after remote work even without visible output', async status => {
    const sample = createTestHarnessModelRequest(baseRequestOverrides)
    const attempt = createProviderStreamAttempt(sample, () => () => {}, undefined)
    const error = withProviderRequestFailure({ type: 'error', code: 'upstream', message: 'rejected', retryable: true },
      { status, headers: { 'retry-after': '12' } })
    const acquire = vi.fn(() => ({
      model: { async *stream() { yield attempt.failure(error, true) } }, release() {},
    }))
    const routeLease = createCredentialRoutedHarnessLease({
      provider: 'deepseek', initialLease: { release() {} }, acceptsRequest: () => true, acquire,
      routing: { select: excluded => excluded.length > 1 ? null : {
        credentialId: excluded.length ? 'b' : 'a', reason: 'round_robin', config: createTestProviderConfig({ provider: 'deepseek' }),
      } },
    })
    try {
      const events = await collect(routeLease.model!.stream(sample))
      expect(acquire).toHaveBeenCalledTimes(1)
      expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false, retryAfterMs: 12_000 })
      expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({ status, activityObserved: true })
    } finally { routeLease.release(); attempt.dispose() }
  })

  it('moves to the next key after a usage-only role frame followed by a rate-limit frame', async () => {
    const sent: Array<string | null> = []
    harness.fetch.mockImplementation(async (_url, init) => {
      sent.push(new Headers(init?.headers).get('Authorization'))
      if (sent.length > 1) return sse({ content: 'Recovered' })
      const frames = [
        { id: 'sample', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }], usage: { prompt_tokens: 10 } },
        { error: { code: 'rate_limit_exceeded', message: 'Busy' } },
      ]
      return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const { lease, model } = configured()
    try {
      const events = await collect(model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
      expect(sent).toEqual(['Bearer secret-a', 'Bearer secret-b'])
      expect(events.at(-1)).toMatchObject({ type: 'done' })
    } finally { lease.release() }
  })

  it('waits through repeated single-key 429s after a tool, preserving its result and executing it once', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const actual = await vi.importActual<typeof import('../providers/auth/provider-credential-pool-service')>('../providers/auth/provider-credential-pool-service')
    const pool = new actual.ProviderCredentialPoolService()
    harness.config!.providers.custom.keyRotationMode = 'manual'
    harness.select.mockImplementation((provider, config, session, options) => pool.select(provider, config, session, options))
    const tool = vi.fn(async () => ({ content: [textPart('Saved tool result')], status: 'completed' as const }))
    const wires: Record<string, unknown>[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      const wire = new Request(url, init)
      expect(wire.headers.get('authorization')).toBe('Bearer secret-a')
      wires.push(await wire.json() as Record<string, unknown>)
      if (wires.length === 1) return sse({ tool_calls: [{ index: 0, id: 'read-once', type: 'function', function: { name: 'read', arguments: '{}' } }] }, 'tool_calls')
      if (wires.length < 6) return rejected(429)
      return sse({ content: 'Recovered after waiting' })
    })
    const { model, lease } = configured()
    const delays: number[] = []
    const core = createHarnessCore({ model, tools: [{ name: 'read', description: 'Read once', inputSchema: { type: 'object', properties: {} }, execute: tool }],
      config: { retry: { maxAttempts: null } }, runtimeServices: { sleep: async delay => { delays.push(delay); now += delay } },
    })
    const events = await collect(core.runTurn({ sessionId: 'session', message: [textPart('Read then summarize')] }))
    expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'turn_completed' })
    expect(tool).toHaveBeenCalledOnce()
    expect(delays).toEqual([12_000, 12_000, 12_000, 12_000])
    expect(events.filter(event => event.type === 'retry_scheduled')).toHaveLength(4)
    for (const wire of wires.slice(1)) expect(JSON.stringify(wire.messages)).toContain('Saved tool result')
    expect(wires.slice(2).map(wire => wire.messages)).toEqual(Array(4).fill(wires[1].messages))
    // Failure state is local to the sampling; another model/session retains this key.
    expect(pool.select('custom', harness.config!.providers.custom, 'another-session')).toMatchObject({ credentialId: 'a' })
    lease.release()
  })

  it('retries the eligible key after unequal upstream deadlines even when the pool is sticky to the later key', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const actual = await vi.importActual<typeof import('../providers/auth/provider-credential-pool-service')>('../providers/auth/provider-credential-pool-service')
    const pool = new actual.ProviderCredentialPoolService()
    // Keep test allocations in memory by emulating the same sticky policy.
    let sticky = 'a'
    harness.select.mockImplementation((_provider, _config, _session, options) => {
      const credentialId = [sticky, 'a', 'b'].find(id => !options?.exclude?.includes(id))
      if (credentialId) sticky = credentialId
      return { credentialId, reason: 'sticky' }
    })
    const sent: string[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      const key = new Request(url, init).headers.get('authorization')!
      sent.push(key)
      if (sent.length <= 2) return new Response('{"error":{"message":"throttled"}}', { status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': key.endsWith('a') ? '1' : '60' },
      })
      return sse({ content: 'Recovered with the available key' })
    })
    const { model, lease } = configured()
    const delays: number[] = []
    const core = createHarnessCore({ model, runtimeServices: { sleep: async delay => { delays.push(delay); now += delay } } })
    expect((await collect(core.runTurn({ sessionId: 'session', message: [textPart('Wait for the first available key')] }))).at(-1)?.type).toBe('turn_completed')
    expect(sent).toEqual(['Bearer secret-a', 'Bearer secret-b', 'Bearer secret-a'])
    expect(delays).toEqual([1_000])
    expect(pool.select('custom', { ...harness.config!.providers.custom, keyRotationMode: 'manual' }, 'other-session').credentialId).toBe('a')
    lease.release()
  })

  it('cancels a scheduled 429 wait without another network request', async () => {
    harness.select.mockImplementation((_provider, _config, _session, options) => ({ credentialId: options?.exclude?.includes('a') ? undefined : 'a', reason: 'fixed' }))
    harness.fetch.mockImplementation(async () => rejected(429))
    const { model, lease } = configured()
    const core = createHarnessCore({ model, config: { retry: { maxAttempts: null } } })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'session', message: [textPart('Wait until stopped')] })) {
      events.push(event)
      if (event.type === 'retry_scheduled') core.cancelTurn('session')
    }
    expect(events.at(-1)?.type).toBe('turn_cancelled')
    expect(harness.fetch).toHaveBeenCalledOnce()
    lease.release()
  })

  it.each([401, 402, 429])('leaves explicit authentication/billing %i actionable and allows a later manual attempt', async status => {
    harness.select.mockImplementation((_provider, _config, _session, options) => ({ credentialId: options?.exclude?.includes('a') ? undefined : 'a', reason: 'fixed' }))
    harness.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: status === 429 ? 'insufficient_quota' : 'account_unavailable', message: 'Account requires attention' } }), { status, headers: { 'content-type': 'application/json' } }))
      .mockImplementation(async () => sse({ content: 'Ready after account correction' }))
    const { model, lease } = configured()
    const core = createHarnessCore({ model, config: { retry: { maxAttempts: null } } })
    expect((await collect(core.runTurn({ sessionId: 'session', message: [textPart('Try')] }))).at(-1)).toMatchObject({ type: 'turn_failed', retryable: false })
    expect(harness.fetch).toHaveBeenCalledOnce()
    expect((await collect(core.runTurn({ sessionId: 'session', message: [textPart('Continue after correcting account')] }))).at(-1)?.type).toBe('turn_completed')
    lease.release()
  })

  it('waits for an upstream quota reset without sending an exhausted credential', async () => {
    let ready = false
    const retryAt = Date.now() + 20_000
    harness.select.mockImplementation(() => ready ? { credentialId: 'a', reason: 'fixed' } : { reason: 'unavailable', retryAt })
    harness.fetch.mockImplementation(async () => sse({ content: 'Quota recovered' }))
    const { model, lease } = configured()
    const core = createHarnessCore({ model, runtimeServices: { sleep: async delay => {
      expect(delay).toBeGreaterThan(19_000)
      expect(harness.fetch).not.toHaveBeenCalled()
      ready = true
    } } })
    expect((await collect(core.runTurn({ sessionId: 'session', message: [textPart('Resume at reset')] }))).at(-1)?.type).toBe('turn_completed')
    expect(harness.fetch).toHaveBeenCalledOnce()
    lease.release()
  })
  it.each([
    { mode: undefined, single: false },
    { mode: 'manual' as const, single: false },
    { mode: 'failover' as const, single: true },
    { mode: 'round_robin' as const, single: true },
  ])('preserves untagged pre-pool fixed/single history and pending continuation: %j', async ({ mode, single }) => {
    const source = harness.config!.providers.custom
    harness.config!.providers.anthropic = { ...source, baseUrl: 'https://api.anthropic.com', defaultModel: 'claude-test', maxTokens: 1024, keyRotationMode: mode, apiKeys: single ? source.apiKeys!.slice(0, 1) : source.apiKeys }
    harness.select.mockImplementation((_provider, cfg: typeof source, _session, options?: { exclude?: readonly string[] }) => ({
      credentialId: options?.exclude?.includes('a') ? undefined : cfg.activeApiKeyId,
      credentialFingerprint: 'fingerprint-a', reason: mode ? 'sticky' : 'fixed',
    }))
    const wires: Record<string, unknown>[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      const wire = new Request(url, init)
      expect(wire.headers.get('authorization')).toBe('Bearer secret-a')
      wires.push(await wire.json() as Record<string, unknown>)
      const frames = [
        { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'continued' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ]
      return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
    })
    const manager = new ProviderManager()
    managers.push(manager)
    const legacyRoute = { ...route, providerId: 'anthropic', modelId: 'claude-test' }
    manager.configureForExecutionRoute(legacyRoute, { sessionId: 'session', providerConfig: resolveApiProviderConfig('anthropic', 'claude-test', harness.config!, 'session') })
    const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session', executionRoute: legacyRoute, model: 'claude-test' })
    const hostedTools = [{ capability: 'web.search' as const, profileId: ANTHROPIC_HOSTED_WEB_SEARCH_PROFILE_ID }]
    const continuation: HarnessProviderContinuation = {
      schemaVersion: 1 as const, provider: 'anthropic', protocol: 'anthropic-messages', modelId: 'claude-test',
      data: { endpointScope: fingerprintProviderContinuationEndpoint('https://api.anthropic.com'),
        content: [{ type: 'thinking', thinking: 'pre-pool native state', signature: 'pre-pool-signature' }, { type: 'text', text: 'checking' }],
        stopReason: 'pause_turn', requestToolContract: { hostedTools, hostTools: [] },
      },
    }
    const before = JSON.stringify(continuation)
    const pending = createTestHarnessModelRequest({ ...baseRequestOverrides, modelId: 'claude-test', hostedTools, messages: [{ role: 'user', content: [textPart('original question')] }, { role: 'assistant', content: [textPart('checking')], providerContinuation: continuation }] })
    const pendingEvents = await collect(lease.model!.stream(pending))
    expect(pendingEvents.at(-1), JSON.stringify(pendingEvents)).toMatchObject({ type: 'done' })
    const ordinary = createTestHarnessModelRequest({ ...pending, messages: [...pending.messages, { role: 'user', content: [textPart('continue')] }] })
    expect((await collect(lease.model!.stream(ordinary))).at(-1)).toMatchObject({ type: 'done' })
    for (const wire of wires) expect(JSON.stringify(wire.messages)).toContain('pre-pool-signature')
    expect(wires).toHaveLength(2)
    expect(JSON.stringify(continuation)).toBe(before)
    expect(continuation.data).not.toHaveProperty('hbsCredentialScope')
    expect(continuation.data).not.toHaveProperty('hbsProviderOwnerIdentity')
    lease.release()
  })

  it('pins an untagged pending action to its legacy route, waits on failure, and resumes without moving opaque state', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const wires: { key: string | null; body: Record<string, unknown> }[] = []
    let unavailableA = false
    harness.select.mockImplementation((_provider, cfg: AppConfig['providers'][string], session, options?: { exclude?: readonly string[] }) => {
      const fixed = !session || cfg.keyRotationMode === 'manual'
      const id = fixed ? cfg.activeApiKeyId : 'b'
      return { credentialId: id === 'a' && unavailableA || options?.exclude?.includes(id!) ? undefined : id, credentialFingerprint: `fingerprint-${id}`, reason: fixed ? 'fixed' : 'round_robin' }
    })
    harness.fetch.mockImplementation(async (url, init) => {
      const wire = new Request(url, init)
      wires.push({ key: wire.headers.get('authorization'), body: await wire.json() as Record<string, unknown> })
      if (wires.length === 1) { unavailableA = true; return rejected(429) }
      return sse({ content: 'resumed' })
    })
    const { model, lease } = configured()
    const legacy = { schemaVersion: 1 as const, provider: 'custom', protocol: 'openai-compatible-chat-completions', modelId: 'test-model',
      data: { endpointScope: fingerprintProviderContinuationEndpoint('https://provider.example/v1'), reasoning_content: 'legacy opaque', stopReason: 'pause_turn' },
    }
    const sample = createTestHarnessModelRequest({ ...baseRequestOverrides, messages: [{ role: 'assistant', content: [textPart('visible')], providerContinuation: legacy }] })
    expect((await collect(model.stream(sample))).at(-1)).toMatchObject({ type: 'error', retryable: true })
    expect(wires.map(wire => wire.key)).toEqual(['Bearer secret-a'])
    unavailableA = false
    now += 12_000
    expect((await collect(model.stream(sample))).at(-1)).toMatchObject({ type: 'done' })
    expect(wires.map(wire => wire.key)).toEqual(['Bearer secret-a', 'Bearer secret-a'])
    expect(JSON.stringify(wires[1].body)).toContain('legacy opaque')
    // Once the pending action is no longer being resumed, ordinary automatic
    // selection can choose B, but it receives only portable legacy history.
    await collect(model.stream(createTestHarnessModelRequest({ ...baseRequestOverrides, messages: [...sample.messages, { role: 'user', content: [textPart('a new question')] }] })))
    expect(wires[2].key).toBe('Bearer secret-b')
    expect(JSON.stringify(wires[2].body)).not.toContain('legacy opaque')
    expect(JSON.stringify(wires[2].body)).toContain('visible')
    expect(legacy.data).not.toHaveProperty('hbsCredentialScope')
    lease.release()
  })

  it('preserves owner-proven non-pool continuation on the same account, and drops it after a real account change', async () => {
    const wires: Record<string, unknown>[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      wires.push(await new Request(url, init).json() as Record<string, unknown>)
      return sse({ reasoning_content: 'legacy-account-a-state', content: 'visible' })
    })
    const manager = new ProviderManager()
    managers.push(manager)
    manager.configureForExecutionRoute(route, { sessionId: 'session', providerConfig: resolveApiProviderConfig('custom', route.modelId, harness.config!) })
    const fixedLease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session', executionRoute: route, model: route.modelId })
    const legacy = (await collect(fixedLease.model!.stream(createTestHarnessModelRequest(baseRequestOverrides)))).find(event => event.type === 'provider_continuation')!
    expect(legacy.type).toBe('provider_continuation')
    if (legacy.type !== 'provider_continuation') throw new Error('Expected native state')
    expect(legacy.continuation.data).not.toHaveProperty('hbsCredentialScope')
    expect(legacy.continuation.data.hbsProviderOwnerIdentity).toBe(fixedLease.ownerIdentity)
    fixedLease.release()
    // JSON round-trip reproduces persisted history, with no object identity shortcut.
    const historical = JSON.parse(JSON.stringify(legacy.continuation)) as typeof legacy.continuation
    const sample = createTestHarnessModelRequest({ ...baseRequestOverrides, messages: [{ role: 'assistant', content: [textPart('visible')], providerContinuation: historical }, { role: 'user', content: [textPart('continue')] }] })
    manager.configureForExecutionRoute(route, { sessionId: 'session', providerConfig: resolveApiProviderConfig('custom', route.modelId, harness.config!, 'session') })
    const routed = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session', executionRoute: route, model: route.modelId })
    await collect(routed.model!.stream(sample))
    expect(JSON.stringify(wires[1])).toContain('legacy-account-a-state')
    harness.selectedId = 'b'
    await collect(routed.model!.stream(sample))
    expect(JSON.stringify(wires[2])).not.toContain('legacy-account-a-state')
    expect(JSON.stringify(wires[2])).toContain('visible')
    expect(historical).toEqual(legacy.continuation)
    // A pending native action is retained as an actionable failure. Switching
    // back to the proven owner allows the exact same original history to resume.
    const pending = createTestHarnessModelRequest({ ...baseRequestOverrides, messages: [{ role: 'assistant', content: [textPart('visible')], providerContinuation: { ...historical, data: { ...historical.data, stopReason: 'pause_turn' } } }] })
    expect((await collect(routed.model!.stream(pending))).at(-1)).toMatchObject({ type: 'error', code: 'provider_credential_continuation_unavailable', retryable: false })
    expect(wires).toHaveLength(3)
    harness.selectedId = 'a'
    expect((await collect(routed.model!.stream(pending))).at(-1)).toMatchObject({ type: 'done' })
    expect(JSON.stringify(wires[3])).toContain('legacy-account-a-state')
    routed.release()
  })

  it('uses channel credential routing for an explicit summary model under an independent invocation binding', async () => {
    const authorizations: string[] = []
    harness.select.mockImplementation((_provider: string, _config: unknown, session?: string) => ({
      credentialId: session?.includes(':summary:') ? 'b' : 'a', reason: session ? 'sticky' : 'fixed',
    }))
    harness.fetch.mockImplementation(async (url, init) => {
      authorizations.push(new Request(url, init).headers.get('authorization')!)
      return sse({ content: 'summary' })
    })
    const answer = configured()
    await collect(answer.model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
    const summary = createHbsHarnessCoreCompactionModel({ sessionId: 'session', summaryModel: { backendType: 'native_agent', apiProvider: 'custom', model: route.modelId } })
    await collect(summary.model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
    await collect(summary.model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
    await collect(answer.model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
    expect(authorizations).toEqual(['Bearer secret-a', 'Bearer secret-b', 'Bearer secret-b', 'Bearer secret-a'])
    const summaryBindings = harness.select.mock.calls.map(call => call[2]).filter((session): session is string => typeof session === 'string' && session.includes(':summary:'))
    expect(summaryBindings).toHaveLength(2)
    expect(new Set(summaryBindings).size).toBe(1)
    summary.release()
    answer.lease.release()
  })

  it('retries only the failed sampling, retaining completed tools and separating native continuation accounts', async () => {
    const wires: { authorization: string | null; body: Record<string, unknown> }[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      const wire = new Request(url, init)
      wires.push({ authorization: wire.headers.get('authorization'), body: await wire.json() as Record<string, unknown> })
      if (wires.length === 1) return sse({ reasoning_content: 'opaque-account-a', tool_calls: [{ index: 0, id: 'read-1', type: 'function', function: { name: 'read', arguments: '{}' } }] }, 'tool_calls')
      if (wires.length === 2) return rejected(429)
      return sse({ content: 'The file says hello.' })
    })
    const { model, lease } = configured()
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('hello from completed tool')] }))
    const core = createHarnessCore({ model, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute }] })
    const events = await collect(core.runTurn({ sessionId: 'session', modelId: 'test-model', message: [textPart('Read the file')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(execute).toHaveBeenCalledOnce()
    expect(wires.map(wire => wire.authorization)).toEqual(['Bearer secret-a', 'Bearer secret-a', 'Bearer secret-b'])
    expect(JSON.stringify(wires[1].body)).toContain('opaque-account-a')
    expect(JSON.stringify(wires[2].body)).not.toContain('opaque-account-a')
    expect(wires[2].body.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: 'Read the file' }),
      expect.objectContaining({ role: 'assistant', tool_calls: expect.arrayContaining([expect.objectContaining({ id: 'read-1' })]) }),
      expect.objectContaining({ role: 'tool', tool_call_id: 'read-1', content: 'hello from completed tool' }),
    ]))
    const saved = await core.getSession('session')
    expect(saved?.messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(saved?.messages[1].providerContinuation?.data).toMatchObject({ reasoning_content: 'opaque-account-a', hbsCredentialScope: expect.any(String) })
    expect(events).toContainEqual(expect.objectContaining({ type: 'model_metadata', metadata: expect.objectContaining({ providerCredentialRouting: expect.objectContaining({ credentialId: 'b', reason: 'failover', ownerIdentity: expect.any(String) }) }) }))
    expect(lease.ownerIdentity).toBeUndefined()
    lease.release()
  })

  it('keeps an in-flight stream on its owner and selects again at the next request', async () => {
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    const credentials: string[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      credentials.push(new Request(url, init).headers.get('authorization')!)
      if (credentials.length === 1) await wait
      return sse({ content: 'finished' })
    })
    const { model, lease, manager } = configured()
    const pending = collect(model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
    await vi.waitFor(() => expect(credentials).toHaveLength(1))
    const firstOwner = manager.getSessionHarnessCoreModelOwnerIdentity('session')
    harness.selectedId = 'b'
    finish()
    expect((await pending).at(-1)?.type).toBe('done')
    expect(credentials).toEqual(['Bearer secret-a'])
    expect(manager.getSessionHarnessCoreModelOwnerIdentity('session')).toBe(firstOwner)
    await collect(model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
    expect(credentials).toEqual(['Bearer secret-a', 'Bearer secret-b'])
    expect(manager.getSessionHarnessCoreModelOwnerIdentity('session')).not.toBe(firstOwner)
    lease.release()
  })

  it.each([401, 402, 429])('exhausts %i once per identity and leaves a recoverable Core checkpoint', async (status) => {
    harness.fetch.mockImplementation(async () => rejected(status))
    const { model, lease } = configured()
    const core = createHarnessCore({ model, config: { retry: { maxAttempts: 1 } } })
    const events = await collect(core.runTurn({ sessionId: 'session', modelId: 'test-model', message: [textPart('Keep this request')] }))
    expect(harness.fetch).toHaveBeenCalledTimes(2)
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', retryable: status === 429 })
    expect(events).toContainEqual(expect.objectContaining({ type: 'model_metadata', metadata: {
      providerCredentialRouting: { provider: 'custom', credentialId: 'b', reason: 'unavailable' },
      providerStats: { source: 'provider_credential_routing', provider: 'custom', phase: 'request', status: 'unavailable', reasonCode: 'unavailable' },
    } }))
    expect((await core.getSession('session'))?.messages[0].content).toEqual([textPart('Keep this request')])
    lease.release()
  })

  it('preserves the request manifest and rejects an unrelated session before selection', async () => {
    harness.fetch.mockResolvedValue(sse({ content: 'ready' }))
    const { model, lease } = configured()
    expect(harness.select.mock.calls.every(call => call[2] === undefined)).toBe(true)
    harness.select.mockClear()
    const mismatch = await collect(model.stream(createTestHarnessModelRequest({ ...baseRequestOverrides, sessionId: 'other-session' })))
    expect(mismatch).toMatchObject([{ type: 'error', code: 'harness_core_model_boundary_rejected' }])
    expect(harness.select).not.toHaveBeenCalled()
    const sample = createTestHarnessModelRequest(baseRequestOverrides)
    const manifest = vi.fn()
    const release = observeProviderRequestManifests(sample.cacheHint, manifest)
    await collect(model.stream(sample))
    expect(harness.select).toHaveBeenLastCalledWith('custom', expect.any(Object), 'session', { exclude: [] })
    expect(manifest).toHaveBeenCalledOnce()
    release()
    lease.release()
  })

  it.each([
    { content: 'already visible' },
    { reasoning_content: 'already thinking' },
    { tool_calls: [{ index: 0, id: 'call-started', type: 'function', function: { name: 'read', arguments: '{' } }] },
  ])('does not change credentials after sampling output: %j', async (delta) => {
    const partial = new TextEncoder().encode(`data: ${JSON.stringify({ id: 'response', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
    let reads = 0
    harness.fetch.mockImplementation(async () => new Response(new ReadableStream({
      pull(controller) {
        if (reads++ === 0) controller.enqueue(partial)
        else controller.error(Object.assign(new Error('rate limited after output'), { status: 429 }))
      },
    }), { headers: { 'content-type': 'text/event-stream' } }))
    const { model, lease } = configured()
    const events = await collect(model.stream(createTestHarnessModelRequest({ ...baseRequestOverrides, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }] })))
    expect(events.at(-1)).toMatchObject({ type: 'error' })
    expect(harness.fetch).toHaveBeenCalledOnce()
    lease.release()
  })

  it('applies a new selection after a running tool finishes without repeating that tool', async () => {
    const credentials: string[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      credentials.push(new Request(url, init).headers.get('authorization')!)
      return credentials.length === 1
        ? sse({ tool_calls: [{ index: 0, id: 'read-1', type: 'function', function: { name: 'read', arguments: '{}' } }] }, 'tool_calls')
        : sse({ content: 'done' })
    })
    const { model, lease } = configured()
    const execute = vi.fn(async () => {
      harness.selectedId = 'b'
      expect(credentials).toEqual(['Bearer secret-a'])
      return { status: 'completed' as const, content: [textPart('retained')] }
    })
    const core = createHarnessCore({ model, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    const events = await collect(core.runTurn({ sessionId: 'session', message: [textPart('Read')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(execute).toHaveBeenCalledOnce()
    expect(credentials).toEqual(['Bearer secret-a', 'Bearer secret-b'])
    lease.release()
  })

  it('requires user action for an incompatible pending continuation without an endless retry', async () => {
    const { model, lease } = configured()
    const pending = createTestHarnessModelRequest({ ...baseRequestOverrides, messages: [{ role: 'assistant', content: [textPart('searching')], providerContinuation: {
      schemaVersion: 1, provider: 'custom', protocol: 'native', modelId: 'test-model', data: { stopReason: 'pause_turn', hbsCredentialScope: 'different-account' },
    } }] })
    const sleep = vi.fn(async () => { throw new Error('Must not wait for an action requiring user input') })
    const core = createHarnessCore({ model: { stream: current => model.stream({ ...current, messages: pending.messages }) },
      config: { retry: { maxAttempts: null } }, runtimeServices: { sleep },
    })
    const events = await collect(core.runTurn({ sessionId: 'session', message: [textPart('Resume pending work')] }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'provider_credential_continuation_unavailable', retryable: false })
    expect(sleep).not.toHaveBeenCalled()
    expect(harness.fetch).not.toHaveBeenCalled()
    lease.release()
  })

  it('does not resurrect a cleared session at the next sampling boundary', async () => {
    const { manager, model, lease } = configured()
    manager.clearSession('session')
    expect((await collect(model.stream(createTestHarnessModelRequest(baseRequestOverrides)))).at(-1)).toMatchObject({ type: 'error', code: 'provider_credentials_unavailable', retryable: false })
    expect(harness.fetch).not.toHaveBeenCalled()
    lease.release()
  })

  it('preserves normal Core retry for a transient pre-output transport error', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    harness.fetch.mockImplementationOnce(async () => rejected(503)).mockImplementation(async () => sse({ content: 'retried' }))
    const { model, lease } = configured()
    const core = createHarnessCore({ model, config: { retry: { baseDelayMs: 1, maxDelayMs: 1 } }, runtimeServices: { sleep: async delay => { expect(delay).toBe(12_000); now += delay } } })
    const events = await collect(core.runTurn({ sessionId: 'session', message: [textPart('Keep retries')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(harness.fetch).toHaveBeenCalledTimes(2)
    lease.release()
  })

  it('admits configured-but-exhausted credentials and preserves a recoverable Core user turn', async () => {
    harness.select.mockReturnValue({ reason: 'unavailable' })
    const { model, lease } = configured()
    const core = createHarnessCore({ model })
    const events = await collect(core.runTurn({ sessionId: 'session', message: [textPart('Try when available')] }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'provider_credentials_unavailable', retryable: false })
    expect(events).toContainEqual(expect.objectContaining({ type: 'model_metadata', metadata: {
      providerCredentialRouting: { provider: 'custom', reason: 'unavailable' },
      providerStats: { source: 'provider_credential_routing', provider: 'custom', phase: 'request', status: 'unavailable', reasonCode: 'unavailable' },
    } }))
    expect((await core.getSession('session'))?.messages[0].content).toEqual([textPart('Try when available')])
    expect(harness.fetch).not.toHaveBeenCalled()
    lease.release()
  })

  it.each(['xai', 'grok_subscription'])('finishes same-account OAuth refresh before trying another account on %s after 401', async providerId => {
    for (const id of ['a', 'b']) harness.oauth.set(id, {
      provider: 'xai', credentialId: id, access: `oauth-${id}`, refresh: `refresh-${id}`, expires: Date.now() + 3600000,
    })
    harness.config = { activeMode: 'api', providers: { [providerId]: { authType: 'oauth', activeOAuthCredentialId: 'a', defaultModel: 'grok-test', keyRotationMode: 'failover' } } } as AppConfig
    harness.resolveOAuth.mockImplementation(async (_provider: string, options: { credentialId: string; forceRefresh?: boolean }) => ({
      ...harness.oauth.get(options.credentialId)!, ...(options.forceRefresh ? { access: 'oauth-a-refreshed' } : {}),
    }))
    const authorizations: string[] = []
    harness.fetch.mockImplementation(async (url, init) => {
      authorizations.push(new Request(url, init).headers.get('authorization')!)
      if (authorizations.length <= 2) {
        return rejected(401)
      }
      return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: {
        id: 'resp-b', status: 'completed', output: [{ type: 'message', id: 'msg-b', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'from account b', annotations: [] }] }],
      } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const manager = new ProviderManager()
    managers.push(manager)
    const oauthRoute = { ...route, providerId, modelId: 'grok-test' }
    manager.configureForExecutionRoute(oauthRoute, { sessionId: 'session', providerConfig: resolveApiProviderConfig(providerId, 'grok-test', harness.config, 'session') })
    const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session', executionRoute: oauthRoute, model: 'grok-test' })
    const events = await collect(lease.model!.stream(createTestHarnessModelRequest({ ...baseRequestOverrides, modelId: 'grok-test' })))
    expect(events.at(-1), JSON.stringify({ events, authorizations })).toMatchObject({ type: 'done' })
    expect(authorizations).toEqual(['Bearer oauth-a', 'Bearer oauth-a-refreshed', 'Bearer oauth-b'])
    expect(harness.resolveOAuth).toHaveBeenCalledWith('xai', expect.objectContaining({ credentialId: 'a', forceRefresh: true, expectedAccess: 'oauth-a' }))
    lease.release()
  })

  it('fails over across per-credential endpoints on pre-output 403 while keeping manual mode non-switching', async () => {
    harness.config = {
      activeMode: 'api',
      providers: {
        custom: {
          baseUrl: 'https://channel-default.example/v1',
          defaultModel: 'test-model',
          keyRotationMode: 'failover',
          activeApiKeyId: 'a',
          apiKeys: [
            { id: 'a', name: 'Project A', apiKey: 'secret-a', baseUrl: 'https://project-a.example/v1', enabled: true },
            { id: 'b', name: 'Project B', apiKey: 'secret-b', baseUrl: 'https://project-b.example/v1', enabled: true },
          ],
        },
      },
    } as AppConfig
    const requests: Array<{ url: string; auth: string | null }> = []
    harness.fetch.mockImplementation(async (url, init) => {
      const wire = new Request(url, init)
      requests.push({ url: wire.url, auth: wire.headers.get('authorization') })
      if (wire.url.startsWith('https://project-a.example/v1/')) {
        return new Response(
          JSON.stringify({ error: { message: "Permission 'aiplatform.endpoints.predict' denied on resource", status: 'PERMISSION_DENIED' } }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        )
      }
      return sse({ content: 'Recovered on Project B' })
    })

    const { model, lease } = configured()
    const core = createHarnessCore({ model })
    const events = await collect(core.runTurn({ sessionId: 'session', message: [textPart('Route per credential')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests).toEqual([
      { url: 'https://project-a.example/v1/chat/completions', auth: 'Bearer secret-a' },
      { url: 'https://project-b.example/v1/chat/completions', auth: 'Bearer secret-b' },
    ])
    lease.release()

    requests.length = 0
    harness.config.providers.custom.keyRotationMode = 'manual'
    harness.select.mockImplementation((_provider: string, _config: unknown, _session: string, options?: { exclude?: readonly string[] }) => (
      options?.exclude?.includes('a')
        ? { reason: 'unavailable' }
        : { credentialId: 'a', credentialFingerprint: 'fingerprint-a', reason: 'fixed' }
    ))
    const manual = configured()
    const manualEvents = await collect(manual.model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
    expect(manualEvents.at(-1)).toMatchObject({ type: 'error' })
    expect(requests).toEqual([
      { url: 'https://project-a.example/v1/chat/completions', auth: 'Bearer secret-a' },
    ])
    manual.lease.release()
  })

  it('fails over to the next key on HTTP 400 billing and credit-balance errors', async () => {
    for (const body of [
      { type: 'error', error: { type: 'billing_error', message: 'Billing disabled.' } },
      { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } },
    ]) {
      const sent: Array<string | null> = []
      harness.fetch.mockImplementation(async (_url, init) => {
        sent.push(new Headers(init?.headers).get('Authorization'))
        if (sent.length === 1) {
          return new Response(JSON.stringify(body), { status: 400, headers: { 'content-type': 'application/json' } })
        }
        return sse({ content: 'Recovered on backup key' })
      })
      const { model, lease } = configured()
      try {
        const events = await collect(model.stream(createTestHarnessModelRequest(baseRequestOverrides)))
        expect(sent).toEqual(['Bearer secret-a', 'Bearer secret-b'])
        expect(events.at(-1)).toMatchObject({ type: 'done' })
      } finally {
        lease.release()
      }
    }
  })
})

describe('effective input restrictions at every credential submission', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  const imageRequestOverrides = {
    ...baseRequestOverrides,
    messages: [{ role: 'user' as const, content: [{ type: 'image' as const, source: {
      type: 'base64' as const, data: png.toString('base64'), mediaType: 'image/png' as const,
    } }] }],
  }
  it('does not send the original PNG to the JPEG-only failover, or after live revocation', async () => {
    const { fingerprintProviderEndpoint } = await import('@shared/providers/modelCapabilities')
    const channel = harness.config!.providers.custom
    const fallback = 'https://other.example/v1'
    channel.apiKeys![1].baseUrl = fallback
    channel.visionOverridesByEndpoint = {
      [fingerprintProviderEndpoint(fallback)]: { 'test-model': { capability: 'supported', mediaTypes: ['image/jpeg'] } },
    }
    const { model, lease } = configured()
    harness.fetch.mockResolvedValueOnce(rejected(401)).mockResolvedValueOnce(sse({ content: 'unexpected' }))
    expect(await collect(model.stream(createTestHarnessModelRequest(imageRequestOverrides)))).toContainEqual(expect.objectContaining({ type: 'error', code: 'image_format_disabled' }))
    expect(harness.fetch).toHaveBeenCalledTimes(1)
    channel.visionOverridesByEndpoint[fingerprintProviderEndpoint(channel.baseUrl)] = { 'test-model': { capability: 'unsupported' } }
    expect(await collect(model.stream(createTestHarnessModelRequest(imageRequestOverrides)))).toContainEqual(expect.objectContaining({ type: 'error', code: 'image_disabled' }))
    expect(harness.fetch).toHaveBeenCalledTimes(1)
    lease.release()
  })

  it('counts a credential rejection and a successful replacement as two samples', async () => {
    const Database = (await import('better-sqlite3')).default
    const { ensureWorkbenchSchema } = await import('../persistence/database/workbench-schema')
    const { ensureAgentUsageLedger } = await import('../persistence/agent-usage-ledger')
    const { meterModel } = await import('../persistence/agent-usage-observer')
    const database = new Database(':memory:')
    const { model, lease } = configured()
    try {
      ensureWorkbenchSchema(database)
      ensureAgentUsageLedger(database)
      harness.fetch.mockReset().mockResolvedValueOnce(rejected(401)).mockResolvedValueOnce(sse({ content: 'reply' }))
      const metered = meterModel(model, { database, rootRunId: 'root', runId: 'run', origin: 'chat', executor: 'chat',
        trigger: 'manual', mode: 'foreground' }, { kind: 'answer', provider: 'custom', model: 'test-model' })
      await collect(metered.stream(createTestHarnessModelRequest({ ...baseRequestOverrides, requestId: 'sample' })))
      expect(harness.fetch).toHaveBeenCalledTimes(2)
      expect(database.prepare('SELECT retry, status FROM agent_usage_facts ORDER BY rowid').all()).toEqual([
        { retry: 0, status: 'failed' }, { retry: 1, status: 'completed' },
      ])
    } finally { database.close(); lease.release() }
  })
})
