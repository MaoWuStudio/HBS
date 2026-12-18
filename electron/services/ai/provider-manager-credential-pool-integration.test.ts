// SPDX-License-Identifier: MPL-2.0
import { providerRequestEndpointKey } from '@shared/providers/providerRequestMode'
import { UNREADABLE_PROVIDER_ROUTE_ENDPOINT } from '@shared/providers/providerDefaults'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelEvent } from '@hongbaoshu/harness-core'
import type { AppConfig } from '../config/config-store'
import type { ProviderQuotaChannel } from '@shared/providers/providerQuota'
import { encodeFixture, fixtureMetadata } from '../providers/assets/test-support/image-fixtures.mts'
import { normalizeRendererChatUserTurnDraft } from '../chat/dispatch/chat-user-turn-admission'
import { createTestHarnessModelRequest, createTestProviderConfig, textPart, userTextMessage } from '../providers/test-support'

const fixture = vi.hoisted(() => ({ directory: '', config: null as AppConfig | null, fetch: vi.fn<typeof fetch>() }))
vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock({
  app: { getVersion: () => 'test', getPath: () => fixture.directory },
  net: { fetch: fixture.fetch },
}).electronMock)
vi.mock('../tools/permissions/session-security-instance', async () => (
  await import('../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('../persistence/app-storage-paths', async (importOriginal) => ({
  ...await importOriginal<typeof import('../persistence/app-storage-paths')>(),
  resolveAppStorageBaseDir: () => fixture.directory,
}))
vi.mock('../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config/config-store')>(),
  loadConfig: () => fixture.config,
}))

// Only disk/config/transport boundaries are fixtures. The singleton pool owner,
// its persisted bindings and health, shared policy, resolver and raw leases are real.
let pool: typeof import('../providers/auth/provider-credential-pool-service')
let providers: typeof import('./provider-manager')
let resolveApiProviderConfig: typeof import('../chat/providers/api-provider-config').resolveApiProviderConfig
const managers: InstanceType<typeof import('./provider-manager').ProviderManager>[] = []
let unregisterQuota: (() => void) | undefined
const artifactRoot = path.resolve(process.cwd(), '.tmp', 'test-artifacts')

beforeAll(async () => {
  fs.mkdirSync(artifactRoot, { recursive: true })
  fixture.directory = fs.mkdtempSync(path.join(artifactRoot, 'provider-pool-routing-'))
  // Import after the isolated storage root exists; no application storage is used.
  pool = await import('../providers/auth/provider-credential-pool-service')
  providers = await import('./provider-manager')
  ;({ resolveApiProviderConfig } = await import('../chat/providers/api-provider-config'))
})

afterAll(async () => {
  for (const manager of managers) manager.destroyAll()
  unregisterQuota?.()
  const { closeDatabase } = await import('../persistence/database/app-database')
  await closeDatabase()
  if (!fixture.directory) return
  const target = path.resolve(fixture.directory)
  if (path.dirname(target) !== artifactRoot) throw new Error('Refusing cleanup outside this test artifact root')
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const route = { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: 'deepseek', modelId: 'deepseek-chat' } as const

function completion(delta: Record<string, unknown>, finishReason = 'stop'): Response {
  return new Response(`data: ${JSON.stringify({ id: 'completion', object: 'chat.completion.chunk', created: 1, model: route.modelId,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}

async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = []
  for await (const event of events) result.push(event)
  return result
}

function routing(events: readonly HarnessModelEvent[]) {
  return events.flatMap(event => event.type === 'metadata' && event.metadata.providerCredentialRouting ? [event.metadata.providerCredentialRouting] : [])
}

it('admits an explicitly routed sibling through the real pool and keeps fresh material off a superseded route', () => {
  const id = 'independent-key-routes', original = 'https://original.example/v1', independent = 'https://explicit.example/v1'
  const inherited = { id: 'shared', name: 'Shared', apiKey: 'fixture-inherited', enabled: true }
  const separate = { id: 'explicit', name: 'Explicit', apiKey: 'fixture-explicit', baseUrl: independent, enabled: true }
  fixture.config = { activeMode: 'api', providers: { [id]: { activeApiKeyId: inherited.id, apiKeys: [inherited, separate], keyRotationMode: 'failover', baseUrl: original } } }
  const admitted = resolveApiProviderConfig(id, 'model', fixture.config, 'original-session')!.credentialRouting!
  expect(admitted.select([])?.config).toMatchObject({ apiKey: inherited.apiKey, baseUrl: original })
  fixture.config.providers[id] = { ...fixture.config.providers[id], baseUrl: 'https://changed.example/v1', apiKeys: [{ ...inherited, apiKey: 'fixture-replacement' }, separate] }
  expect(admitted.select([])?.config).toMatchObject({ apiKey: separate.apiKey, baseUrl: independent })
  fixture.config.providers[id].baseUrl = UNREADABLE_PROVIDER_ROUTE_ENDPOINT
  const cold = resolveApiProviderConfig(id, 'model', fixture.config, 'new-session')!
  expect(cold).toMatchObject({ apiKey: separate.apiKey, baseUrl: independent })
  expect(cold.credentialRouting!.select([])?.config).toMatchObject({ apiKey: separate.apiKey, baseUrl: independent })
  expect(cold.credentialRouting!.select([separate.id])).toBeNull()
})

it.each(['failover', 'round_robin'] as const)('previews a funded reviewer credential in %s without allocating a session', async keyRotationMode => {
  const { resolveApprovalReviewerProvider } = await import('../chat/providers/api-provider-config')
  const google = {
    activeApiKeyId: 'primary', keyRotationMode,
    apiKeys: [
      { id: 'primary', name: 'Primary', apiKey: 'review-primary' },
      { id: 'sibling', name: 'Sibling', apiKey: 'review-sibling' },
    ],
  }
  fixture.config = { activeMode: 'api', providers: { google } }
  const now = Date.now()
  const channels: ProviderQuotaChannel[] = google.apiKeys.map(({ id, name }) => ({
    id: `google:key:${id}`, provider: 'google', name, source: 'google_web', status: 'ready', checkedAt: now, nextRefreshAt: now + 60_000,
    reading: { windows: [], balances: [{ id: 'USD', currency: 'USD', amount: id === 'primary' ? '0' : '10' }] },
  }))
  const snapshot = { generatedAt: now, channels }
  const releaseQuota = pool.registerCredentialPoolQuotaReader({ peek: () => snapshot, read: async () => snapshot })
  const bindingsPath = path.join(fixture.directory, '.config', 'provider-credential-pools.json')
  const bindings = () => fs.existsSync(bindingsPath) ? fs.readFileSync(bindingsPath, 'utf8') : null
  const previous = bindings()
  const review = () => resolveApprovalReviewerProvider({
    selection: { providerId: 'google', modelId: 'gemini-review' }, executionRoute: route,
    providerConfig: createTestProviderConfig({ provider: 'deepseek', model: route.modelId }), config: fixture.config!,
  })
  try {
    expect(review().providerConfig.apiKeyEntryId).toBe('sibling')
    expect(review().providerConfig.apiKeyEntryId).toBe('sibling')
    fixture.config.providers.google = { ...google, keyRotationMode: 'manual' }
    expect(review).toThrow('approval_reviewer_model_unavailable')
    expect(bindings()).toBe(previous)
  } finally {
    releaseQuota()
  }
})

it('adapts an explicitly rejected image across real credential leases and keeps the native compatible payload minimal', async () => {
  const providerId = 'adaptive-vision'
  const modelId = 'vision-test'
  const imageRoute = { ...route, providerId, modelId }
  fixture.config = { activeMode: 'api', providers: { [providerId]: { baseUrl: 'https://vision.example/v1', defaultModel: modelId,
    apiKeys: [{ id: 'image-a', name: 'A', apiKey: 'fixture-a', enabled: true }, { id: 'image-b', name: 'B', apiKey: 'fixture-b', enabled: true }], keyRotationMode: 'round_robin',
  } } } as unknown as AppConfig
  const data = (await encodeFixture({ create: { width: 320, height: 160, channels: 3, background: 'blue' } })).toString('base64')
  const wire: Array<{ messages: Array<{ content: string | Array<{ type: string; image_url?: { url: string; detail?: string } }> }> }> = []
  fixture.fetch.mockImplementation(async (url, init) => {
    const req = new Request(url, init)
    wire.push(await req.json() as typeof wire[number])
    if (wire.length === 1) return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Image dimensions exceed max allowed size of 64 pixels' } }), { status: 400, headers: { 'content-type': 'application/json' } })
    return new Response(`data: ${JSON.stringify({ id: 'image-answer', object: 'chat.completion.chunk', created: 1, model: modelId,
      choices: [{ index: 0, delta: { content: 'Seen.' }, finish_reason: 'stop' }],
    })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  })
  const manager = new providers.ProviderManager()
  managers.push(manager)
  const sessionId = 'adaptive-image'
  const config = resolveApiProviderConfig(providerId, modelId, fixture.config!, sessionId)!
  manager.configureForExecutionRoute(imageRoute, { sessionId, providerConfig: config })
  const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute: imageRoute, model: modelId })
  try {
    const core = createHarnessCore({ model: lease.model!, config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } } })
    const events = await collect(core.runTurn({ sessionId, message: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data } }] }))
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
    expect(wire).toHaveLength(2)
    const parts = wire[1]!.messages.flatMap(message => typeof message.content === 'string' ? [] : message.content)
    const sent = parts.find(part => part.type === 'image_url')?.image_url
    expect(sent).not.toHaveProperty('detail')
    expect(await fixtureMetadata(Buffer.from(sent!.url.split(',')[1]!, 'base64'))).toMatchObject({ width: 64, height: 32 })
    expect((await core.getSession(sessionId))?.messages[0]?.content).toEqual([{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data } }])
    // Later requests to this endpoint/model reuse its accepted image in the prefix.
    const longAnswer = 'x'.repeat(4 * 1024 * 1024 + 1)
    fixture.fetch.mockImplementation(async (url, init) => {
      wire.push(await new Request(url, init).json() as typeof wire[number])
      return new Response(`data: ${JSON.stringify({ id: 'long-answer', object: 'chat.completion.chunk', created: 1, model: modelId,
        choices: [{ index: 0, delta: { content: longAnswer }, finish_reason: 'stop' }],
      })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const longUserText = '😀'.repeat(1_048_576)
    const admitted = normalizeRendererChatUserTurnDraft({ version: 1, messageId: 'long-user', displayContent: longUserText })
    expect(admitted.ok).toBe(true)
    if (!admitted.ok) throw new Error(admitted.reasonCode)
    expect((await collect(core.runTurn({ sessionId, message: [textPart(admitted.admission.displayContent)], inputCapacityTokens: 10_000_000, automaticTokenCompaction: false }))).at(-1)?.type).toBe('turn_completed')
    expect(wire[2]!.messages.at(-1)?.content).toBe(longUserText)
    const settled = await core.getSession(sessionId)
    expect(settled?.messages.at(-1)?.content).toEqual([textPart(longAnswer)])
    expect(settled?.messages[0]?.content).toEqual([{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data } }])
    const laterParts = wire[2]!.messages.flatMap(message => typeof message.content === 'string' ? [] : message.content)
    expect(laterParts.find(part => part.type === 'image_url')?.image_url?.url).toBe(sent!.url)
  } finally { lease.release() }
})

it('runs an unkeyed local session outside the credential pool and uses an enabled local key when present', async () => {
  const providerId = 'local-1234'
  const modelId = 'llama3.2'
  const localRoute = { ...route, providerId, modelId }
  fixture.config = { activeMode: 'api', providers: { [providerId]: {
    baseUrl: 'http://127.0.0.1:1234/v1', defaultModel: modelId, apiKeys: [], keyRotationMode: 'round_robin',
  } } } as unknown as AppConfig
  const wire: Array<{ url: string; authorization: string | null }> = []
  fixture.fetch.mockImplementation(async (url, init) => {
    const req = new Request(url, init)
    wire.push({ url: req.url, authorization: req.headers.get('authorization') })
    return completion({ content: 'local answer' })
  })
  const manager = new providers.ProviderManager()
  managers.push(manager)
  const bindingsPath = path.join(fixture.directory, '.config', 'provider-credential-pools.json')
  const readBindings = () => fs.existsSync(bindingsPath) ? fs.readFileSync(bindingsPath, 'utf8') : null
  const run = async (sessionId: string) => {
    const config = resolveApiProviderConfig(providerId, modelId, fixture.config!, sessionId)!
    manager.configureForExecutionRoute(localRoute, { sessionId, providerConfig: config })
    const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute: localRoute, model: modelId })
    try {
      const events = await collect(lease.model!.stream(createTestHarnessModelRequest({
        sessionId,
        turnId: `${sessionId}-turn`,
        modelId,
        messages: [userTextMessage('sample')],
        cacheHint: { key: `${sessionId}-prefix`, stablePrefixMessageCount: 0 },
      })))
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      return { config, events }
    } finally {
      lease.release()
    }
  }
  vi.stubEnv('OPENAI_API_KEY', 'environment-key-must-not-leak')
  try {
    const bindingsBefore = readBindings()
    const unkeyed = await run('local-unkeyed')
    expect(unkeyed.config).toMatchObject({ keyless: true, baseUrl: fixture.config.providers[providerId].baseUrl })
    expect(unkeyed.config).not.toHaveProperty('credentialRouting')
    expect(routing(unkeyed.events)).toEqual([])
    expect(readBindings()).toBe(bindingsBefore)

    fixture.config.providers[providerId].apiKeys = [{ id: 'local-key', name: 'Local', apiKey: 'local-server-token', enabled: true }]
    const keyed = await run('local-keyed')
    expect(keyed.config).not.toHaveProperty('keyless')
    expect(routing(keyed.events)).toContainEqual(expect.objectContaining({ credentialId: 'local-key' }))

    fixture.config.providers[providerId].apiKeys![0].enabled = false
    const bindingsAfterKeyed = readBindings()
    const paused = await run('local-paused-key')
    expect(paused.config).toMatchObject({ keyless: true })
    expect(routing(paused.events)).toEqual([])
    expect(readBindings()).toBe(bindingsAfterKeyed)
    expect(wire).toEqual([null, 'Bearer local-server-token', null].map(authorization => ({
      url: 'http://127.0.0.1:1234/v1/chat/completions', authorization,
    })))
  } finally {
    vi.unstubAllEnvs()
  }
})

it('composes real persistent RR/sticky/quota policy with request-scoped failover and never replays completed tools on 429', async () => {
  fixture.config = { activeMode: 'api', providers: { deepseek: {
    baseUrl: 'https://deepseek.example/v1', defaultModel: route.modelId, maxTokens: 1024,
    keyRotationMode: 'round_robin', activeApiKeyId: 'a', credentialPool: { balanceThresholds: { CNY: 5 } },
    apiKeys: [{ id: 'a', name: 'A', apiKey: 'integration-secret-a', enabled: true }, { id: 'b', name: 'B', apiKey: 'integration-secret-b', enabled: true }],
  } } } as AppConfig
  const now = Date.now()
  const quota = (id: string, amount: string): ProviderQuotaChannel => ({ id: `deepseek:key:${id}`, provider: 'deepseek', name: id,
    source: 'deepseek_balance', status: 'ready', checkedAt: now, nextRefreshAt: now + 60_000,
    reading: { windows: [], balances: [{ id: 'CNY', currency: 'CNY', amount }] },
  })
  let readings = [quota('a', '10'), quota('b', '20')]
  unregisterQuota = pool.registerCredentialPoolQuotaReader({
    peek: () => ({ generatedAt: now, channels: readings }),
    read: async () => ({ generatedAt: now, channels: readings }),
  })
  const wire: { authorization: string | null; body: Record<string, unknown> }[] = []
  let hold: Promise<void> | undefined
  let release: (() => void) | undefined
  let toolSampling = 0
  let phase: 'text' | 'tools' = 'text'
  fixture.fetch.mockImplementation(async (url, init) => {
    const req = new Request(url, init)
    wire.push({ authorization: req.headers.get('authorization'), body: await req.json() as Record<string, unknown> })
    if (hold) await hold
    if (phase === 'tools') {
      toolSampling++
      if (toolSampling === 1) return completion({ reasoning_content: 'account-b-private-state', tool_calls: [{ index: 0, id: 'read-once', type: 'function', function: { name: 'read', arguments: '{}' } }] }, 'tool_calls')
      if (toolSampling === 2) return new Response(JSON.stringify({ error: { message: 'Upstream rate limited', type: 'rate_limit_error' } }), {
        status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' },
      })
    }
    return completion({ content: 'finished' })
  })

  const manager = new providers.ProviderManager()
  managers.push(manager)
  const bind = (sessionId: string) => {
    manager.configureForExecutionRoute(route, { sessionId, providerConfig: resolveApiProviderConfig('deepseek', route.modelId, fixture.config!, sessionId) })
    return manager.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute: route, model: route.modelId })
  }
  const bindingsPath = path.join(fixture.directory, '.config', 'provider-credential-pools.json')
  const bindingsBeforeAdmission = fs.existsSync(bindingsPath) ? fs.readFileSync(bindingsPath, 'utf8') : null
  const first = bind('first-session')
  const second = bind('second-session')
  // Admission must not allocate RR slots, including when another provider already has bindings.
  expect(fs.existsSync(bindingsPath) ? fs.readFileSync(bindingsPath, 'utf8') : null).toBe(bindingsBeforeAdmission)
  expect(routing(await collect(first.model!.stream(createTestHarnessModelRequest({ sessionId: 'first-session', turnId: 'first-session-turn', modelId: route.modelId, messages: [userTextMessage('sample')], cacheHint: { key: 'first-session-prefix', stablePrefixMessageCount: 0 } }))))).toContainEqual(expect.objectContaining({ credentialId: 'a', reason: 'round_robin' }))
  expect(routing(await collect(second.model!.stream(createTestHarnessModelRequest({ sessionId: 'second-session', turnId: 'second-session-turn', modelId: route.modelId, messages: [userTextMessage('sample')], cacheHint: { key: 'second-session-prefix', stablePrefixMessageCount: 0 } }))))).toContainEqual(expect.objectContaining({ credentialId: 'b', reason: 'round_robin' }))

  hold = new Promise<void>(resolve => { release = resolve })
  const pending = collect(first.model!.stream(createTestHarnessModelRequest({ sessionId: 'first-session', turnId: 'first-session-turn', modelId: route.modelId, messages: [userTextMessage('sample')], cacheHint: { key: 'first-session-prefix', stablePrefixMessageCount: 0 } })))
  await vi.waitFor(() => expect(wire).toHaveLength(3))
  readings = [quota('a', '4'), quota('b', '20')]
  expect(wire.map(entry => entry.authorization)).toEqual(['Bearer integration-secret-a', 'Bearer integration-secret-b', 'Bearer integration-secret-a'])
  release!()
  hold = undefined
  expect(routing(await pending)).toContainEqual(expect.objectContaining({ credentialId: 'a', reason: 'sticky' }))
  expect(routing(await collect(first.model!.stream(createTestHarnessModelRequest({ sessionId: 'first-session', turnId: 'first-session-turn', modelId: route.modelId, messages: [userTextMessage('sample')], cacheHint: { key: 'first-session-prefix', stablePrefixMessageCount: 0 } }))))).toContainEqual(expect.objectContaining({ credentialId: 'b', reason: 'low_quota' }))
  expect(wire.at(-1)?.authorization).toBe('Bearer integration-secret-b')
  expect(new pool.ProviderCredentialPoolService(bindingsPath).select('deepseek', fixture.config.providers.deepseek, 'first-session')).toMatchObject({ credentialId: 'b', reason: 'sticky' })
  expect(fs.readFileSync(bindingsPath, 'utf8')).not.toContain('integration-secret-')

  readings = [quota('a', '10'), quota('b', '20')]
  phase = 'tools'
  const priorRequests = wire.length
  const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('completed-tool-result')] }))
  const core = createHarnessCore({ model: first.model!, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
  const events = await collect(core.runTurn({ sessionId: 'first-session', modelId: route.modelId, message: [textPart('read exactly once')] }))
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
  expect(execute).toHaveBeenCalledOnce()
  const attempts = wire.slice(priorRequests)
  expect(attempts.map(entry => entry.authorization)).toEqual(['Bearer integration-secret-b', 'Bearer integration-secret-b', 'Bearer integration-secret-a'])
  expect(attempts[2].body.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'user', content: 'read exactly once' }),
    expect.objectContaining({ role: 'assistant', tool_calls: expect.arrayContaining([expect.objectContaining({ id: 'read-once' })]) }),
    expect.objectContaining({ role: 'tool', tool_call_id: 'read-once', content: 'completed-tool-result' }),
  ]))
  expect(JSON.stringify(attempts[1].body)).toContain('account-b-private-state')
  expect(JSON.stringify(attempts[2].body)).not.toContain('account-b-private-state')
  expect(events).toContainEqual(expect.objectContaining({ type: 'model_metadata', metadata: expect.objectContaining({ providerCredentialRouting: expect.objectContaining({ credentialId: 'a', reason: 'failover' }) }) }))
  expect((await core.getSession('first-session'))?.messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])

  // Retry exclusions belong to the failed request. Another session keeps its
  // valid sticky assignment instead of inheriting an implicit health lockout.
  phase = 'text'
  expect((await collect(second.model!.stream(createTestHarnessModelRequest({ sessionId: 'second-session', turnId: 'second-session-turn', modelId: route.modelId, messages: [userTextMessage('sample')], cacheHint: { key: 'second-session-prefix', stablePrefixMessageCount: 0 } })))).at(-1)).toMatchObject({ type: 'done' })
  expect(wire.at(-1)?.authorization).toBe('Bearer integration-secret-b')
  expect(fs.readFileSync(bindingsPath, 'utf8')).not.toContain('integration-secret-')
  first.release()
  second.release()
})

it('uses the saved OpenAI cache lifetime on the next request in the same session', async () => {
  const modelId = 'gpt-5.6', sessionId = 'openai-cache-ttl'
  const executionRoute = { ...route, providerId: 'openai', modelId }
  const baseUrl = 'https://eu.api.openai.com/v1'
  fixture.config = { activeMode: 'api', providers: { openai: {
    baseUrl, apiKeys: [{ id: 'primary', name: 'OpenAI', apiKey: 'fixture-openai', enabled: true }],
  } } } as AppConfig
  const manager = new providers.ProviderManager()
  managers.push(manager)
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  fixture.fetch.mockImplementation(async (url, init) => {
    const req = new Request(url, init)
    const body = await req.json()
    requests.push({ url: req.url, body })
    if (req.url.endsWith('/chat/completions')) return completion({ content: 'Answer' })
    const response = { id: 'r1', status: 'completed', output: [{
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Answer', annotations: [] }],
    }] }
    return Response.json(response)
  })
  const channel = fixture.config.providers.openai
  for (const [ttl, protocol] of [[undefined, 'auto'], ['12h', 'auto'], ['30m', 'auto'], ['12h', 'chat_completions']] as const) {
    channel.openaiPromptCacheTtl = ttl
    channel.openaiProtocol = protocol
    const chat = protocol === 'chat_completions'
    channel.requestModesByEndpoint = { [providerRequestEndpointKey('openai', baseUrl)]: chat ? 'streaming' : 'non_streaming' }
    const providerConfig = resolveApiProviderConfig('openai', modelId, fixture.config, sessionId)!
    manager.configureForExecutionRoute(executionRoute, { sessionId, providerConfig })
    const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute, model: modelId })
    try {
      const events = await collect(lease.model!.stream(createTestHarnessModelRequest({
        sessionId,
        turnId: `${sessionId}-turn`,
        modelId,
        messages: [userTextMessage('sample')],
        cacheHint: { key: `${sessionId}-prefix`, stablePrefixMessageCount: 0 },
        systemPrompt: 'Stable instructions.',
      })))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
      const sent = requests.at(-1)!
      expect(sent.url).toBe(baseUrl + (chat ? '/chat/completions' : '/responses'))
      expect(sent.body).not.toHaveProperty('prompt_cache_retention')
      if (ttl === '12h' && !chat) expect(sent.body.prompt_cache_options).toEqual({ ttl: '12h' })
      else expect(sent.body).not.toHaveProperty('prompt_cache_options')
    } finally { lease.release() }
  }
  expect(requests).toHaveLength(4)
})

it.each([false, true])('sends the selected gateway protocol on the configured endpoint (keyless %s)', async keyless => {
  const providerId = 'private-gateway'
  const modelId = 'custom-model'
  const baseUrl = keyless ? 'http://127.0.0.1:8087/v1' : 'https://gateway.example/v1'
  const gatewayRoute = { ...route, providerId, modelId }
  fixture.config = { activeMode: 'api', providers: { [providerId]: {
    baseUrl, defaultModel: modelId,
    apiKeys: keyless ? [] : [{ id: 'gateway-key', name: 'Gateway', apiKey: 'fixture-gateway-key', enabled: true }],
  } } } as unknown as AppConfig
  const manager = new providers.ProviderManager()
  managers.push(manager)
  const endpointKey = providerRequestEndpointKey(providerId, baseUrl)
  const sessionId = `gateway-${keyless}`
  vi.stubEnv('OPENAI_ORG_ID', 'fixture-org')
  vi.stubEnv('OPENAI_PROJECT_ID', 'fixture-project')
  try {
    for (const [preference, requestMode] of [[undefined, 'streaming'], ['responses', 'streaming'], ['responses', 'non_streaming'], ['chat_completions', 'streaming'], ['auto', 'streaming']] as const) {
      fixture.config.providers[providerId].openaiProtocol = preference
      fixture.config.providers[providerId].requestModesByEndpoint = { [endpointKey]: requestMode }
      const responses = preference === 'responses'
      let received = false
      fixture.fetch.mockImplementation(async (url, init) => {
        const req = new Request(url, init)
        expect(req.url).toBe(baseUrl + (responses ? '/responses' : '/chat/completions'))
        expect(req.headers.get('authorization')).toBe(keyless ? null : 'Bearer fixture-gateway-key')
        expect(req.headers.has('openai-organization') || req.headers.has('openai-project')).toBe(false)
        const body = await req.json()
        expect(body).toMatchObject({ model: modelId, stream: requestMode === 'streaming' })
        expect(body[responses ? 'input' : 'messages']).toBeInstanceOf(Array)
        received = true
        if (!responses) return completion({ content: 'gateway answer' })
        const frame = { type: 'response.completed', response: { id: 'response-1', status: 'completed', output: [{
          type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'gateway answer', annotations: [] }],
        }] } }
        if (requestMode === 'non_streaming') return Response.json(frame.response)
        return new Response(`data: ${JSON.stringify(frame)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      })
      const config = resolveApiProviderConfig(providerId, modelId, fixture.config, sessionId)!
      manager.configureForExecutionRoute(gatewayRoute, { sessionId, providerConfig: config })
      const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute: gatewayRoute, model: modelId })
      try {
        const events = await collect(lease.model!.stream(createTestHarnessModelRequest({
        sessionId,
        turnId: `${sessionId}-turn`,
        modelId,
        messages: [userTextMessage('sample')],
        cacheHint: { key: `${sessionId}-prefix`, stablePrefixMessageCount: 0 },
      })))
        expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
        expect(received).toBe(true)
      } finally { lease.release() }
    }
  } finally { vi.unstubAllEnvs() }
})

it('replays tool results through a saved custom Responses gateway', async () => {
  const providerId = 'gateway-tools', modelId = 'tools-model', sessionId = 'gateway-tool-turn'
  const baseUrl = 'https://gateway.example/v1'
  fixture.config = { activeMode: 'api', providers: { [providerId]: {
    baseUrl, openaiProtocol: 'responses', apiKeys: [{ id: 'one', apiKey: 'fixture', enabled: true }],
  } } } as unknown as AppConfig
  const inputs: unknown[][] = []
  fixture.fetch.mockImplementation(async (url, init) => {
    const req = new Request(url, init)
    expect(req.url).toBe(baseUrl + '/responses')
    inputs.push((await req.json()).input)
    const output = inputs.length === 1
      ? [{ type: 'function_call', id: 'item1', call_id: 'call1', name: 'read', arguments: '{}', status: 'completed' }]
      : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Finished.', annotations: [] }] }]
    const frame = { type: 'response.completed', response: { id: `r${inputs.length}`, status: 'completed', output } }
    return new Response(`data: ${JSON.stringify(frame)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  })
  const manager = new providers.ProviderManager()
  managers.push(manager)
  const executionRoute = { ...route, providerId, modelId }
  manager.configureForExecutionRoute(executionRoute, { sessionId, providerConfig: resolveApiProviderConfig(providerId, modelId, fixture.config, sessionId)! })
  const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute, model: modelId })
  const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('tool result')] }))
  try {
    const core = createHarnessCore({ model: lease.model!, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    const events = await collect(core.runTurn({ sessionId, modelId, message: [textPart('Read.')] }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(execute).toHaveBeenCalledOnce()
    expect(inputs).toHaveLength(2)
    expect(inputs[1]).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call1', output: [{ type: 'input_text', text: 'tool result' }] }))
  } finally { lease.release() }
})
