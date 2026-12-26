// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessModel, HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import type { AIProvider, ChatChunk, ChatParams, DirectModelChatParams, ProviderSessionState } from './types'

interface FakeAgent extends AIProvider {
  state: ProviderSessionState | null
  stop: ReturnType<typeof vi.fn<AIProvider['stop']>>
  destroy: ReturnType<typeof vi.fn<NonNullable<AIProvider['destroy']>>>
  restoreSessionState: ReturnType<typeof vi.fn<NonNullable<AIProvider['restoreSessionState']>>>
}

const harness = vi.hoisted(() => ({
  mockBroker: false,
  persistent: [] as FakeAgent[],
  spawn: [] as FakeAgent[],
  requests: [] as Array<{ provider: FakeAgent; params: ChatParams }>,
  persistentStream: undefined as ((params: ChatParams) => AsyncGenerator<ChatChunk>) | undefined,
  spawnStream: undefined as ((params: ChatParams) => AsyncGenerator<ChatChunk>) | undefined,
  settlement: vi.fn(),
}))

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock().electronMock)
vi.mock('./capability-broker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./capability-broker')>()
  return {
    ...actual,
    getCapabilityBroker: () => (
      harness.mockBroker
        ? ({
          recordToolSurfaceRoutingTrace: vi.fn(),
          recordProviderTurnSettlementProjection: harness.settlement,
        } as unknown as ReturnType<typeof actual.getCapabilityBroker>)
        : actual.getCapabilityBroker()
    ),
  }
})
vi.mock('../providers/testing/provider-vcr-harness', () => ({
  runVcrAsyncIterable: async function* (options: { create(): AsyncIterable<ChatChunk> }) {
    yield* options.create()
  },
}))
vi.mock('../providers/cli/claude-code-persistent', () => ({
  ClaudeCodePersistentCliProvider: class {
    readonly name = 'claude-code-persistent-cli'
    readonly contextHistoryOwnership = 'provider_thread'
    state: ProviderSessionState | null = null
    readonly stop = vi.fn<AIProvider['stop']>()
    readonly destroy = vi.fn<NonNullable<AIProvider['destroy']>>()
    readonly restoreSessionState = vi.fn((state: ProviderSessionState | null) => { this.state = state })
    constructor() { harness.persistent.push(this) }
    getSessionState() { return this.state }
    async *sendMessage(params: ChatParams): AsyncGenerator<ChatChunk> {
      harness.requests.push({ provider: this, params })
      if (harness.persistentStream) yield* harness.persistentStream(params)
      else yield { type: 'error', content: 'Persistent transport could not start.' }
    }
  },
}))
vi.mock('../providers/cli/claude-code', () => ({
  ClaudeCodeCliProvider: class {
    readonly name = 'claude-code-cli'
    readonly contextHistoryOwnership = 'provider_thread'
    state: ProviderSessionState | null = null
    readonly stop = vi.fn<AIProvider['stop']>()
    readonly destroy = vi.fn<NonNullable<AIProvider['destroy']>>()
    readonly restoreSessionState = vi.fn((state: ProviderSessionState | null) => { this.state = state })
    constructor() { harness.spawn.push(this) }
    getSessionState() { return this.state }
    async *sendMessage(params: ChatParams): AsyncGenerator<ChatChunk> {
      harness.requests.push({ provider: this, params })
      if (harness.spawnStream) yield* harness.spawnStream(params)
      else {
        yield { type: 'text', content: 'continued from saved thread' }
        yield { type: 'done', content: '' }
      }
    }
  },
}))

import { resolveExternalAgentMainWorkspaceBinding } from '../providers/cli/external-agent-workspace-binding'
import { ProviderManager } from './provider-manager'
import { createCredentialRoutedHarnessLease } from './provider-manager-credential-routing'
import {
  admitHarnessCoreModelDispatch,
  admitHarnessCoreSessionModelLease,
  createHarnessCoreModelDispatchLease,
  type HarnessCoreSessionModelLeaseInput,
} from './provider-manager-harness-core-model'
import { projectProviderTurnSettlementFromChunks } from './provider-turn-settlement'
import {
  getProviderTurnToolFactPolicy,
  hasOnlyProviderTurnSettlementSummaryFields,
  hasRequiredProviderTurnEventFields,
  isProviderTurnEventAuthorityAllowed,
  isProviderTurnEventSourceAllowed,
} from './provider-turn-settlement-contract'
import { createTestHarnessModelRequest, createTestProviderConfig, userTextMessage } from '../providers/test-support'

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

describe('ProviderManager raw HarnessModel dispatch and session leases', () => {
  const ROUTE: DirectModelExecutionRoute = Object.freeze({
    kind: 'direct_model',
    backendType: 'native_agent',
    providerId: 'anthropic',
    modelId: 'claude-test',
    authOwner: 'host',
  })

  const directParams = (overrides: Partial<DirectModelChatParams> = {}): DirectModelChatParams => ({
    messages: [{ role: 'user', content: 'hello' }],
    sessionId: 'session-1',
    model: 'claude-test',
    hostExecutionRoute: ROUTE,
    allowedTools: [],
    capabilityEntries: [],
    mcpServerAssets: [],
    requiresStructuredTools: false,
    ...overrides,
  })

  const baseModelRequestOverrides = {
    sessionId: 'session-1',
    turnId: 'turn-1',
    modelId: undefined,
    messages: [userTextMessage('hello')],
    cacheHint: { key: 'core-prefix', stablePrefixMessageCount: 0 },
  } as const

  const sessionLeaseRequest = (overrides: Partial<HarnessCoreSessionModelLeaseInput> = {}): HarnessCoreSessionModelLeaseInput => ({
    sessionId: 'session-1',
    executionRoute: ROUTE,
    model: 'claude-test',
    ...overrides,
  })

  const rawProvider = (input: Readonly<{ model?: HarnessModel; ownership?: AIProvider['contextHistoryOwnership'] }> = {}): AIProvider => ({
    name: 'raw-provider',
    contextHistoryOwnership: input.ownership ?? 'host_full',
    ...(input.model === undefined ? {} : { harnessModel: input.model }),
    async *sendMessage() { throw new Error('legacy Provider dispatch must not be entered by a Core lease') },
    stop: vi.fn(),
  })

  const admissionFor = (provider: AIProvider, params = directParams()) => admitHarnessCoreModelDispatch({
    params, providers: new Map([['session-1', provider]]), executionRoutes: new Map([['session-1', ROUTE]]),
  })

  const sessionAdmissionFor = (
    provider: AIProvider,
    request = sessionLeaseRequest(),
    configuredRoute: DirectModelExecutionRoute = ROUTE,
  ) => admitHarnessCoreSessionModelLease({
    request, providers: new Map([['session-1', provider]]), executionRoutes: new Map([['session-1', configuredRoute]]),
  })

  it('admits only exact Host-owned direct-model boundaries with a raw model for both turn and session leases', () => {
    const model: HarnessModel = { async *stream() { yield { type: 'done', finishReason: 'stop' } } }

    expect(admissionFor(rawProvider({ model })).ok).toBe(true)
    expect(admissionFor(rawProvider()).ok).toBe(false)
    expect(admissionFor(rawProvider({ model, ownership: 'provider_thread' })).ok).toBe(false)
    expect(admissionFor(rawProvider({ model }), directParams({ allowedTools: ['file_read'] })).ok).toBe(false)
    expect(admissionFor(rawProvider({ model }), directParams({ sessionId: ' session-1 ' })).ok).toBe(false)
    expect(admitHarnessCoreModelDispatch({
      params: directParams(),
      providers: new Map([['session-1', rawProvider({ model })]]),
      executionRoutes: new Map([['session-1', { ...ROUTE, modelId: 'different-model' }]]),
    }).ok).toBe(false)

    expect(sessionAdmissionFor(rawProvider({ model })).ok).toBe(true)
    expect(sessionAdmissionFor(rawProvider({ model }), sessionLeaseRequest(), { ...ROUTE, providerId: 'openai' }))
      .toMatchObject({ ok: false, error: { code: 'provider_execution_route_mismatch' } })
    expect(sessionAdmissionFor(rawProvider({ model }), sessionLeaseRequest({ model: 'different-model' })))
      .toMatchObject({ ok: false, error: { code: 'provider_execution_route_mismatch' } })
    expect(sessionAdmissionFor(rawProvider())).toMatchObject({ ok: false, error: { code: 'harness_core_model_provider_unsupported' } })
    expect(sessionAdmissionFor(rawProvider({ ownership: 'provider_thread', model })))
      .toMatchObject({ ok: false, error: { code: 'harness_core_model_provider_unsupported' } })
  })

  it('captures one immutable raw owner, pins configured model identity, and returns admission errors without retaining', async () => {
    const requests: HarnessModelRequest[] = []
    const capabilities = Object.freeze({ toolCalls: true, reasoning: true, finalOutputJsonSchema: true })
    const rawModel: HarnessModel = {
      capabilities,
      async *stream(request) {
        requests.push(request)
        yield { type: 'text_delta', delta: 'answer' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const retainProvider = vi.fn()
    const releaseProvider = vi.fn()
    const lease = createHarnessCoreModelDispatchLease({
      admission: admissionFor(rawProvider({ model: rawModel })),
      retainProvider,
      releaseProvider,
      ownerIdentity: 'owner-v1',
      toolCallReferenceProtocol: 'anthropic-messages',
    })

    expect(lease.error).toBeUndefined()
    expect(lease.ownerIdentity).toBe('owner-v1')
    expect(lease.toolCallReferenceProtocol).toBe('anthropic-messages')
    expect(lease.model?.capabilities).toBe(capabilities)
    expect(retainProvider).toHaveBeenCalledOnce()
    await expect(collect(lease.model!.stream(createTestHarnessModelRequest(baseModelRequestOverrides)))).resolves.toEqual([
      { type: 'text_delta', delta: 'answer' },
      { type: 'done', finishReason: 'stop' },
    ])
    expect(requests[0]?.modelId).toBe('claude-test')
    lease.release()
    lease.release()
    expect(releaseProvider).toHaveBeenCalledOnce()

    // Non-turn session lease works without ChatParams.
    const sessionLease = createHarnessCoreModelDispatchLease({
      admission: sessionAdmissionFor(rawProvider({ model: rawModel })),
      retainProvider: vi.fn(),
      releaseProvider: vi.fn(),
    })
    await expect(collect(sessionLease.model!.stream(createTestHarnessModelRequest(baseModelRequestOverrides)))).resolves.toEqual([
      { type: 'text_delta', delta: 'answer' },
      { type: 'done', finishReason: 'stop' },
    ])
    sessionLease.release()

    // Admission error returns cleanly without retaining.
    const badRetain = vi.fn()
    const badRelease = vi.fn()
    const rejected = createHarnessCoreModelDispatchLease({
      admission: admissionFor(rawProvider()),
      retainProvider: badRetain,
      releaseProvider: badRelease,
    })
    expect(rejected.model).toBeUndefined()
    expect(rejected.error).toMatchObject({ type: 'error', code: 'harness_core_model_provider_unsupported' })
    expect(badRetain).not.toHaveBeenCalled()
    rejected.release()
    expect(badRelease).not.toHaveBeenCalled()
  })

  it('forwards releaseTurn only for sampled turns and cleans up every credential owner at turn end or disposal', async () => {
    const releaseTurn = vi.fn()
    const single = createHarnessCoreModelDispatchLease({
      admission: admissionFor(rawProvider({ model: { releaseTurn, async *stream() { yield { type: 'done', finishReason: 'stop' } } } })),
      retainProvider: vi.fn(),
      releaseProvider: vi.fn(),
    })
    await collect(single.model!.stream(createTestHarnessModelRequest(baseModelRequestOverrides)))
    single.release()
    single.model!.releaseTurn?.('other-session', 'turn-1')
    single.model!.releaseTurn?.('session-1', 'unused-turn')
    expect(releaseTurn).not.toHaveBeenCalled()
    single.model!.releaseTurn?.('session-1', 'turn-1')
    single.model!.releaseTurn?.('session-1', 'turn-1')
    expect(releaseTurn).toHaveBeenCalledExactlyOnceWith('session-1', 'turn-1')

    const releaseA = vi.fn()
    const releaseB = vi.fn()
    const providerA = rawProvider({ model: { releaseTurn: releaseA, async *stream() { yield { type: 'done' } } } })
    const providerB = rawProvider({ model: { releaseTurn: releaseB, async *stream() { yield { type: 'done' } } } })
    const leaseFor = (provider: AIProvider, ownerIdentity: string) => createHarnessCoreModelDispatchLease({
      admission: admissionFor(provider), ownerIdentity, retainProvider: vi.fn(), releaseProvider: vi.fn(),
    })
    let credentialId: 'a' | 'b' = 'a'
    const routed = createCredentialRoutedHarnessLease({
      provider: 'anthropic',
      initialLease: leaseFor(providerA, 'owner-a'),
      routing: { select: () => ({ credentialId, reason: 'sticky', config: createTestProviderConfig({ provider: 'anthropic', apiKey: credentialId }) }) },
      acceptsRequest: request => request.sessionId === 'session-1',
      acquire: config => config.apiKey === 'a' ? leaseFor(providerA, 'owner-a') : leaseFor(providerB, 'owner-b'),
    })
    await collect(routed.model!.stream(createTestHarnessModelRequest(baseModelRequestOverrides)))
    await collect(routed.model!.stream(createTestHarnessModelRequest(baseModelRequestOverrides)))
    credentialId = 'b'
    await collect(routed.model!.stream(createTestHarnessModelRequest(baseModelRequestOverrides)))
    expect(releaseA).not.toHaveBeenCalled()
    expect(releaseB).not.toHaveBeenCalled()
    routed.model!.releaseTurn?.('session-1', 'turn-1')
    expect(releaseA).toHaveBeenCalledExactlyOnceWith('session-1', 'turn-1')
    expect(releaseB).toHaveBeenCalledExactlyOnceWith('session-1', 'turn-1')
    await collect(routed.model!.stream(createTestHarnessModelRequest({ ...baseModelRequestOverrides, turnId: 'turn-2' })))
    routed.release()
    routed.release()
    expect(releaseA).toHaveBeenCalledOnce()
    expect(releaseB.mock.calls).toEqual([['session-1', 'turn-1'], ['session-1', 'turn-2']])
  })

  it('retains turn cleanup when a later same-owner sample fails before entering the raw model', async () => {
    const releaseA = vi.fn()
    const providerA = rawProvider({ model: { releaseTurn: releaseA, async *stream() { yield { type: 'done' } } } })
    let failBeforeRawStream = false
    const acquireWrapped = () => {
      const inner = createHarnessCoreModelDispatchLease({
        admission: admissionFor(providerA), ownerIdentity: 'owner-a', retainProvider: vi.fn(), releaseProvider: vi.fn(),
      })
      const innerModel = inner.model!
      return {
        ...inner,
        model: {
          ...innerModel,
          releaseTurn: (sessionId: string, turnId: string) => innerModel.releaseTurn!(sessionId, turnId),
          async *stream(request: Parameters<typeof innerModel.stream>[0]): AsyncGenerator<HarnessModelEvent> {
            if (failBeforeRawStream) {
              yield { type: 'error', code: 'provider_image_preparation_failed', message: 'Image preparation failed.', retryable: false }
              return
            }
            yield* innerModel.stream(request)
          },
        },
      }
    }
    const lease = createCredentialRoutedHarnessLease({
      provider: 'anthropic',
      initialLease: acquireWrapped(),
      routing: { select: () => ({ credentialId: 'a', reason: 'sticky', config: createTestProviderConfig({ provider: 'anthropic', apiKey: 'a' }) }) },
      acceptsRequest: request => request.sessionId === 'session-1',
      acquire: () => acquireWrapped(),
    })

    await collect(lease.model!.stream(createTestHarnessModelRequest(baseModelRequestOverrides)))
    failBeforeRawStream = true
    await collect(lease.model!.stream(createTestHarnessModelRequest(baseModelRequestOverrides)))
    lease.model!.releaseTurn?.('session-1', 'turn-1')
    expect(releaseA).toHaveBeenCalledExactlyOnceWith('session-1', 'turn-1')
  })

  it('rejects session/model drift and every sample after release without entering the provider', async () => {
    const stream = vi.fn(async function* (): AsyncGenerator<HarnessModelEvent> { yield { type: 'done', finishReason: 'stop' } })
    const lease = createHarnessCoreModelDispatchLease({
      admission: admissionFor(rawProvider({ model: { stream } })), retainProvider: vi.fn(), releaseProvider: vi.fn(),
    })
    await expect(collect(lease.model!.stream(createTestHarnessModelRequest({ ...baseModelRequestOverrides, sessionId: 'other-session' })))).resolves.toEqual([
      expect.objectContaining({ type: 'error', code: 'harness_core_model_boundary_rejected' }),
    ])
    await expect(collect(lease.model!.stream(createTestHarnessModelRequest({ ...baseModelRequestOverrides, modelId: 'other-model' })))).resolves.toEqual([
      expect.objectContaining({ type: 'error', code: 'harness_core_model_boundary_rejected' }),
    ])
    expect(stream).not.toHaveBeenCalled()
    lease.release()
    await expect(collect(lease.model!.stream(createTestHarnessModelRequest(baseModelRequestOverrides)))).resolves.toEqual([
      expect.objectContaining({ type: 'error', code: 'harness_core_model_lease_released' }),
    ])
    expect(stream).not.toHaveBeenCalled()
  })
})

describe('ProviderManager public external-agent dispatch ownership and fallback safety', () => {
  const route = {
    kind: 'external_agent', backendType: 'claude_code', runtimeId: 'claude_code',
    transport: 'claude_cli', modelId: 'claude-test', authOwner: 'runtime',
  } as const
  let manager: ProviderManager

  beforeEach(() => {
    vi.stubEnv('HBS_DISABLE_CLAUDE_PERSISTENT', '0')
    harness.mockBroker = true
    harness.persistent.length = 0
    harness.spawn.length = 0
    harness.requests.length = 0
    harness.persistentStream = undefined
    harness.spawnStream = undefined
    harness.settlement.mockClear()
    manager = new ProviderManager()
  })

  afterEach(() => {
    harness.mockBroker = false
    manager.destroyAll()
    vi.unstubAllEnvs()
  })

  const configure = (sessionId = 'external-a', persistedState?: ProviderSessionState) => {
    manager.configureForExecutionRoute(route, { sessionId, persistedState })
  }

  const dispatch = (sessionId = 'external-a', signal?: AbortSignal) => {
    const binding = resolveExternalAgentMainWorkspaceBinding({
      sessionId, selectors: [process.cwd()],
      registeredWorkspaces: [{ id: sessionId, path: process.cwd(), sessionId }],
    })
    if (binding.status !== 'ready') throw new Error(binding.reasonCode)
    return manager.sendRoutedMessage({
      sessionId, hostExecutionRoute: route,
      messages: [{ role: 'user', content: 'Continue the saved thread.' }],
      cwd: binding.binding.canonicalPath, hostWorkspacePath: binding.binding.canonicalPath,
      hostWorkspaceBinding: binding.binding, signal,
    })
  }

  it('restores history into fallback and retires the original only after its iterator closes', async () => {
    const saved: ProviderSessionState = {
      provider: 'claude-code-persistent-cli', backendType: 'claude_code', model: 'claude-test', resumeToken: 'saved-thread',
    }
    configure('external-a', saved)
    const original = harness.persistent[0]!
    let originalClosed = false
    harness.persistentStream = async function* () {
      try { yield { type: 'error', content: 'Persistent transport could not start.' } }
      finally { originalClosed = true }
    }
    harness.spawnStream = async function* () {
      expect(original.destroy).not.toHaveBeenCalled()
      expect(originalClosed).toBe(false)
      yield { type: 'text', content: 'continued' }
      yield { type: 'done', content: '' }
    }

    expect(await collect(dispatch())).toEqual([{ type: 'text', content: 'continued' }, { type: 'done', content: '' }])
    expect(originalClosed).toBe(true)
    expect(original.destroy).toHaveBeenCalledOnce()
    expect(harness.spawn[0]!.restoreSessionState).toHaveBeenCalledWith(saved)
    expect(manager.getSessionState('external-a')).toEqual(saved)
    expect(manager.getSessionContextHistoryOwnership('external-a')).toBe('provider_thread')
    expect(harness.settlement).toHaveBeenLastCalledWith('external-a', expect.objectContaining({
      events: expect.arrayContaining([expect.objectContaining({ sourceChunkType: 'done' })]),
    }))
  })

  it('cancels only the selected session and prevents fallback after stop', async () => {
    configure('external-a')
    configure('external-b')
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    harness.persistentStream = async function* (params) {
      started()
      await new Promise<void>((resolve) => { params.signal!.addEventListener('abort', () => resolve(), { once: true }) })
      yield { type: 'error', content: 'Transport closed after cancellation.' }
    }
    const completion = collect(dispatch('external-a'))
    await ready
    manager.stop('external-a')
    expect(await completion).toEqual([{ type: 'error', content: 'Transport closed after cancellation.' }])
    expect(harness.spawn).toHaveLength(0)
    expect(harness.persistent[0]!.stop).toHaveBeenCalled()
    expect(harness.persistent[1]!.stop).not.toHaveBeenCalled()
  })

  it('never replays a turn onto fallback single-shot CLI after persistent CLI has emitted tool side effects', async () => {
    configure('external-side-effect')
    harness.persistentStream = async function* () {
      yield { type: 'tool_call', content: '', callId: 'tc-1', toolName: 'Bash', arguments: { command: 'rm -rf ./build-cache' } }
      yield { type: 'tool_result', content: '', callId: 'tc-1', success: true, result: 'done' }
      yield { type: 'error', code: 'persistent_stream_broken', content: 'Persistent CLI disconnected after tool execution.' }
    }
    const chunks = await collect(dispatch('external-side-effect'))
    expect(harness.spawn).toHaveLength(0)
    expect(chunks.map((c) => c.type)).toEqual(['tool_call', 'tool_result', 'error'])
  })

  it('interrupts pending reads on consumer return and releases replaced providers', async () => {
    configure()
    let resumed!: () => void
    const pending = new Promise<void>((resolve) => { resumed = resolve })
    let providerClosed = false
    harness.spawnStream = async function* (params) {
      try {
        yield { type: 'text', content: 'partial' }
        resumed()
        await new Promise<void>((resolve) => { params.signal!.addEventListener('abort', () => resolve(), { once: true }) })
      } finally { providerClosed = true }
    }
    const stream = dispatch()
    expect((await stream.next()).value).toEqual({ type: 'text', content: 'partial' })
    const next = stream.next()
    await pending
    const returned = stream.return(undefined)
    await next
    await returned
    expect(providerClosed).toBe(true)
    expect(harness.spawn[0]!.stop).toHaveBeenCalled()
    manager.clearSession('external-a')
    expect(harness.persistent[0]!.destroy).toHaveBeenCalledOnce()
    expect(harness.spawn[0]!.destroy).toHaveBeenCalledOnce()
  })

  it('abandons unused reservations without invoking the provider and isolates replaced owners during fallback', async () => {
    configure('unused')
    const unused = dispatch('unused')
    await unused.return(undefined)
    manager.clearSession('unused')
    expect(harness.requests).toHaveLength(0)

    configure('rebound')
    let release!: () => void
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    harness.persistentStream = async function* () { started(); await gate; yield { type: 'error', content: 'Old transport failed.' } }
    const completion = collect(dispatch('rebound'))
    await ready
    manager.configureForExecutionRoute({ ...route, modelId: 'new-model' }, {
      sessionId: 'rebound',
      persistedState: { provider: 'claude-code-persistent-cli', backendType: 'claude_code', model: 'new-model', resumeToken: 'new-thread' },
    })
    release()
    await completion
    expect(manager.getSessionState('rebound')?.resumeToken).toBe('new-thread')
    expect(harness.persistent.at(-1)!.destroy).not.toHaveBeenCalled()
  })
})

describe('provider turn settlement contract', () => {
  it('projects partial tool argument deltas as diagnostic without creating tool facts', () => {
    const projected = projectProviderTurnSettlementFromChunks([
      { type: 'tool_call_delta', content: '', callId: 'draft', toolName: 'echo', argumentsDelta: '{' },
      { type: 'done', content: '', finishReason: 'cancelled' },
    ])
    expect(projected.settlement).toEqual({
      finishReason: 'cancelled', continuationState: 'cancelled', hasHbsToolFacts: false, hasExternalProviderClaims: false,
    })
    expect(projected.events[0]).toEqual({
      kind: 'diagnostic', sourceChunkType: 'tool_call_delta', toolFactAuthority: 'none', canCreateHbsToolFact: false,
    })
    expect(isProviderTurnEventSourceAllowed(projected.events[0].kind, projected.events[0].sourceChunkType)).toBe(true)
  })

  it('enforces event authority, field validation, and rejects unknown settlement summary fields', () => {
    expect(getProviderTurnToolFactPolicy('hbs-typed-runtime').canCreateHbsToolFact).toBe(true)
    expect(getProviderTurnToolFactPolicy('external-provider-claim').canCreateHbsToolFact).toBe(false)
    expect(isProviderTurnEventSourceAllowed('text', 'text')).toBe(true)
    expect(isProviderTurnEventSourceAllowed('text', 'metadata')).toBe(false)
    expect(isProviderTurnEventAuthorityAllowed('runtime-capability-execution', 'hbs-typed-runtime')).toBe(true)
    expect(hasRequiredProviderTurnEventFields({
      kind: 'text', sourceChunkType: 'text', toolFactAuthority: 'none', canCreateHbsToolFact: false,
      contentHash: 'sha256:content', textLength: 7,
    })).toBe(true)
    expect(hasOnlyProviderTurnSettlementSummaryFields({
      finishReason: 'stop', continuationState: 'complete', hasHbsToolFacts: false, hasExternalProviderClaims: false,
    })).toBe(true)
    expect(hasOnlyProviderTurnSettlementSummaryFields({
      finishReason: 'stop', continuationState: 'complete', hasHbsToolFacts: false, hasExternalProviderClaims: false, unexpected: true,
    } as never)).toBe(false)
  })
})
