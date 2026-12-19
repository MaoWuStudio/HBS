// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock().electronMock
})

import type { HarnessModelMessage, HarnessModelRequest } from '@hongbaoshu/harness-core'
import {
  configuredGoogleServiceTierRoute,
  googleModelSpeedTiers,
  resolveGoogleServiceTierRoute,
} from '@shared/providers/googleServiceTier'
import { googleVertexBaseUrl, readGoogleVertexEndpoint } from '@shared/providers/googleVertex'
import type { ModelSpeedTier } from '@shared/providers/openaiServiceTier'
import { ProviderManager } from '../../ai/provider-manager'
import { googleServiceAccountFixture as serviceAccount } from '../auth/test-support/google-service-account'
import {
  collectModelEvents,
  createRawSseResponse,
  createSseResponse,
  createTestHarnessModelRequest,
  userTextMessage,
} from '../test-support'
import { createGoogleGenerateContentWireRequest } from './harness-model'
import { GoogleGenerateContentProvider } from './provider'
import { googleConfig, vertexConfig } from './test-support/generate-content-fixture'

describe('ProviderManager Google route selection', () => {
  it('routes official google and Vertex Google-publisher models to GoogleGenerateContentProvider while keeping relays and MaaS partner models on OpenAICompatibleProvider', () => {
    const manager = new ProviderManager()

    // Official Google AI Studio (default baseUrl) -> native google-generate-content
    expect(manager.configureForApiProvider(
      googleConfig({ apiKey: 'AIza-test', model: 'gemini-4-hydrogen' }),
      's-google-official',
    )).toBe(true)
    expect(manager.getSessionProviderName('s-google-official')).toBe('google-generate-content')

    // Official Google AI Studio (/v1beta) -> native google-generate-content (Gemini 4, 3, and 2.5)
    for (const [sessionId, model] of [
      ['s-google-v1beta', 'gemini-4-carbon'],
      ['s-google-gemini3', 'gemini-3.8-flash'],
      ['s-google-gemini25', 'gemini-2.5-pro'],
    ] as const) {
      expect(manager.configureForApiProvider(
        googleConfig({ apiKey: 'AIza-test', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model }),
        sessionId,
      )).toBe(true)
      expect(manager.getSessionProviderName(sessionId)).toBe('google-generate-content')
    }

    // Third-party relay for google -> stays on OpenAICompatibleProvider
    expect(manager.configureForApiProvider(
      googleConfig({ apiKey: 'sk-relay', baseUrl: 'https://relay.example.com/v1', model: 'gemini-4-hydrogen' }),
      's-google-relay',
    )).toBe(true)
    expect(manager.getSessionProviderName('s-google-relay')).toBe('openai-compatible-google')

    // Official Vertex Google publisher model -> native google-generate-content
    const vertexRoute = {
      kind: 'direct_model' as const,
      backendType: 'native_agent' as const,
      authOwner: 'host' as const,
      providerId: 'google-vertex',
      modelId: 'google/gemini-4-carbon',
    }
    manager.configureForExecutionRoute(vertexRoute, {
      sessionId: 's-vertex-google',
      providerConfig: vertexConfig('hbs-test', { apiKey: serviceAccount.json, model: 'google/gemini-4-carbon' }),
    })
    expect(manager.getSessionProviderName('s-vertex-google')).toBe('google-generate-content')

    // Official Vertex partner MaaS model -> stays on OpenAICompatibleProvider
    expect(manager.configureForApiProvider(
      vertexConfig('hbs-test', { apiKey: serviceAccount.json, model: 'deepseek-ai/deepseek-r1' }),
      's-vertex-partner',
    )).toBe(true)
    expect(manager.getSessionProviderName('s-vertex-partner')).toBe('openai-compatible-google-vertex')

    // Verify toolCallReferenceProtocol binding on HarnessCore session lease
    const lease = manager.acquireHarnessCoreSessionModelLease({
      sessionId: 's-vertex-google',
      executionRoute: vertexRoute,
      model: 'google/gemini-4-carbon',
    })
    expect(lease.toolCallReferenceProtocol).toBe('google-generate-content')
    lease.release()

    // Official Vertex Anthropic publisher models -> native anthropic-messages (rawPredict / streamRawPredict)
    const vertexClaudeRoute = {
      kind: 'direct_model' as const,
      backendType: 'native_agent' as const,
      authOwner: 'host' as const,
      providerId: 'google-vertex',
      modelId: 'anthropic/claude-sonnet-4-6@default',
    }
    manager.configureForExecutionRoute(vertexClaudeRoute, {
      sessionId: 's-vertex-claude',
      providerConfig: vertexConfig('hbs-test', { apiKey: serviceAccount.json, model: 'anthropic/claude-sonnet-4-6@default' }),
    })
    expect(manager.getSessionProviderName('s-vertex-claude')).toBe('anthropic-messages')

    const claudeLease = manager.acquireHarnessCoreSessionModelLease({
      sessionId: 's-vertex-claude',
      executionRoute: vertexClaudeRoute,
      model: 'anthropic/claude-sonnet-4-6@default',
    })
    expect(claudeLease.toolCallReferenceProtocol).toBe('anthropic-messages')
    claudeLease.release()

    expect(manager.configureForApiProvider(
      vertexConfig('hbs-test', { apiKey: serviceAccount.json, model: 'claude-opus-4-6@default' }),
      's-vertex-claude-bare',
    )).toBe(true)
    expect(manager.getSessionProviderName('s-vertex-claude-bare')).toBe('anthropic-messages')

    // Relay endpoint with Vertex Anthropic model ID -> fails closed before transmitting GCP credentials
    expect(() => manager.configureForApiProvider(
      vertexConfig('hbs-test', {
        apiKey: serviceAccount.json,
        baseUrl: 'https://relay.example.com/v1',
        model: 'anthropic/claude-sonnet-4-6@default',
      }),
      's-vertex-claude-relay',
    )).toThrow('google_vertex_endpoint_invalid')

    // Switching models within the same Vertex session swaps the underlying protocol owner cleanly
    expect(manager.configureForApiProvider(
      vertexConfig('hbs-test', { apiKey: serviceAccount.json, model: 'anthropic/claude-sonnet-4-6@default' }),
      's-vertex-google',
    )).toBe(true)
    expect(manager.getSessionProviderName('s-vertex-google')).toBe('anthropic-messages')

    expect(manager.configureForApiProvider(
      vertexConfig('hbs-test', { apiKey: serviceAccount.json, model: 'deepseek-ai/deepseek-r1' }),
      's-vertex-google',
    )).toBe(true)
    expect(manager.getSessionProviderName('s-vertex-google')).toBe('openai-compatible-google-vertex')

    manager.destroyAll()
  })
})

describe('Gemini service tiers across GenerateContent and Interactions API', () => {
  function buildGeminiPrompt(
    modelId: string,
    speedTier?: ModelSpeedTier,
    extra: Partial<HarnessModelRequest> = {},
  ): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'gemini-speed',
      modelId,
      speedTier,
      messages: [userTextMessage('Hello Gemini')],
      cacheHint: { key: 'gemini-speed', stablePrefixMessageCount: 0 },
      ...extra,
    })
  }

  function interactionSse(frames: readonly object[]): Response {
    const payload = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\r\n\r\n`).join('')}data: [DONE]\n\n`
    return createRawSseResponse([payload])
  }

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each([
    'gemini-helium',
    'models/gemini-helium',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-4-neon',
    'gemini-4-hydrogen',
    'models/gemini-4-carbon',
  ] as const)('projects standard, priority, and flex tiers for %s on official Google AI Studio', (model) => {
    const config = googleConfig({ apiKey: 'test-key', model })
    const route = resolveGoogleServiceTierRoute(config)
    expect(route).toBe('google_ai_studio')
    expect(googleModelSpeedTiers(model, route)).toEqual(['standard', 'fast', 'flex'])

    expect(createGoogleGenerateContentWireRequest(config, buildGeminiPrompt(model))).not.toHaveProperty('serviceTier')
    expect(createGoogleGenerateContentWireRequest(config, buildGeminiPrompt(model, 'standard'))).not.toHaveProperty('serviceTier')
    expect(createGoogleGenerateContentWireRequest(config, buildGeminiPrompt(model, 'fast')).serviceTier).toBe('priority')
    expect(createGoogleGenerateContentWireRequest(config, buildGeminiPrompt(model, 'flex')).serviceTier).toBe('flex')
    expect(() => createGoogleGenerateContentWireRequest(config, buildGeminiPrompt(model, 'ultrafast'))).toThrow('Service tier')
  })

  it.each([
    'gemini-4.0-flash-image-preview',
    'gemini-3.8-flash',
    'gemini-3.8-flash-tts',
    'gemini-3.5-transcribe',
    'gemini-3.8-live',
    'gemini-omni-1.2-flash',
    'gemini-4-argon-contributor',
    'gemma-4-31b-it',
    'gemini-2.5-pro',
    'gemini-2.0-flash',
  ] as const)('excludes modality-specialized, contributor, and pre-Gemini-4 model %s', (model) => {
    const config = googleConfig({ apiKey: 'test-key', model })
    const route = resolveGoogleServiceTierRoute(config)
    expect(googleModelSpeedTiers(model, route)).toEqual([])
    expect(() => createGoogleGenerateContentWireRequest(config, buildGeminiPrompt(model, 'flex'))).toThrow('Service tier')
  })

  it('routes Vertex AI global endpoints via PayGo headers while keeping regional Vertex, custom relays, and mixed pools excluded', async () => {
    const globalVertex = vertexConfig('hbs-project', { apiKey: 'cloud-key', model: 'google/gemini-4-hydrogen' }, 'global')
    const regionalVertex = vertexConfig('hbs-project', { apiKey: 'cloud-key', model: 'google/gemini-4-hydrogen' }, 'us-central1')
    expect(resolveGoogleServiceTierRoute(globalVertex)).toBe('google_vertex')
    expect(googleModelSpeedTiers('google/gemini-helium', 'google_vertex')).toEqual(['standard', 'fast'])
    expect(googleModelSpeedTiers('google/gemini-4-hydrogen', 'google_vertex')).toEqual(['standard', 'fast'])
    expect(googleModelSpeedTiers('google/gemini-4-carbon', 'google_vertex')).toEqual(['standard', 'fast'])
    expect(googleModelSpeedTiers('google/gemini-3.8-flash', 'google_vertex')).toEqual([])
    expect(resolveGoogleServiceTierRoute(regionalVertex)).toBeUndefined()

    expect(createGoogleGenerateContentWireRequest(globalVertex, buildGeminiPrompt('google/gemini-4-hydrogen', 'fast'))).not.toHaveProperty('serviceTier')
    expect(() => createGoogleGenerateContentWireRequest(globalVertex, buildGeminiPrompt('google/gemini-4-hydrogen', 'flex'))).toThrow('Service tier')
    expect(() => createGoogleGenerateContentWireRequest(globalVertex, buildGeminiPrompt('google/gemini-4-hydrogen', 'ultrafast'))).toThrow('Service tier')

    for (const config of [
      regionalVertex,
      googleConfig({ baseUrl: 'https://relay.example.test/v1beta', apiKey: 'relay-key' }),
      googleConfig({ protocolAdapterId: 'custom-adapter', apiKey: 'test-key' }),
    ]) {
      expect(resolveGoogleServiceTierRoute(config)).toBeUndefined()
      expect(createGoogleGenerateContentWireRequest(config, buildGeminiPrompt('gemini-4-carbon', 'flex'))).not.toHaveProperty('serviceTier')
    }

    const key = { name: 'Key', configured: true as const, enabled: true }
    const pool = {
      legacyContextWindowOverridesPresent: false,
      apiKeys: [
        { ...key, id: 'official' },
        { ...key, id: 'relay', baseUrl: 'https://relay.example.test/v1beta' },
      ],
    }
    expect(configuredGoogleServiceTierRoute('google', { ...pool, activeApiKeyId: 'official' })).toBe('google_ai_studio')
    expect(configuredGoogleServiceTierRoute('google', { ...pool, activeApiKeyId: 'relay' })).toBeUndefined()
    expect(configuredGoogleServiceTierRoute('google', { ...pool, keyRotationMode: 'round_robin' })).toBeUndefined()

    expect(configuredGoogleServiceTierRoute('google-vertex', {
      legacyContextWindowOverridesPresent: false,
      apiKeys: [{ ...key, id: 'sa', serviceAccountProjectId: 'hbs-project' }],
    })).toBe('google_vertex')
    expect(configuredGoogleServiceTierRoute('google-vertex', {
      legacyContextWindowOverridesPresent: false,
      baseUrl: googleVertexBaseUrl('hbs-project', 'us-central1'),
      apiKeys: [{ ...key, id: 'sa', serviceAccountProjectId: 'hbs-project' }],
    })).toBeUndefined()

    for (const protocol of ['interactions', 'generate-content'] as const) {
      const seen: Array<{ headers: Headers; body: Record<string, unknown> }> = []
      const fetchMock = vi.fn<typeof globalThis.fetch>(async (url, init) => {
        seen.push({
          headers: new Headers(init?.headers),
          body: await new Response(init?.body).json(),
        })
        return String(url).includes('/interactions')
          ? interactionSse([
              { event_type: 'interaction.created', interaction: { id: `v-${seen.length}` } },
              { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
              { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'ok' } },
              { event_type: 'step.stop', index: 0 },
              { event_type: 'interaction.completed', interaction: { id: `v-${seen.length}`, status: 'completed' } },
            ])
          : createSseResponse([
              { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ok' }] } }] },
            ])
      })
      const provider = new GoogleGenerateContentProvider({
        ...globalVertex,
        openaiProtocol: protocol === 'generate-content' ? 'google_generate_content' : 'google_interactions',
      }, fetchMock)

      await collectModelEvents(provider.harnessModel.stream(buildGeminiPrompt('google/gemini-4-hydrogen', 'standard', { turnId: 'v-std' })))
      await collectModelEvents(provider.harnessModel.stream(buildGeminiPrompt('google/gemini-4-hydrogen', 'fast', { turnId: 'v-fast', sessionId: 'v2' })))

      expect(seen[0]!.headers.get('x-vertex-ai-llm-request-type')).toBeNull()
      expect(seen[0]!.headers.get('x-vertex-ai-llm-shared-request-type')).toBeNull()
      for (const { body } of seen) expect(body).toHaveProperty(protocol === 'generate-content' ? 'contents' : 'input')

      expect(seen[1]!.headers.get('x-vertex-ai-llm-request-type')).toBe('shared')
      expect(seen[1]!.headers.get('x-vertex-ai-llm-shared-request-type')).toBe('priority')
      expect(seen[1]!.body).not.toHaveProperty('serviceTier')
      expect(seen[1]!.body).not.toHaveProperty('service_tier')

      provider.destroy()
    }
  })

  it('projects service_tier on Interactions API across continuation hops and preserves previous_interaction_id when switching tiers', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      bodies.push(await new Response(init?.body).json())
      const n = bodies.length
      if (n === 1) {
        return interactionSse([
          { event_type: 'interaction.created', interaction: { id: 'int-1' } },
          { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
          { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'part-1 ' } },
          { event_type: 'step.stop', index: 0 },
          { event_type: 'interaction.completed', interaction: { id: 'int-1', status: 'requires_continuation', continuation_token: 'cont-1' } },
        ])
      }
      return interactionSse([
        { event_type: 'interaction.created', interaction: { id: `int-${n}` } },
        { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
        { event_type: 'step.delta', index: 0, delta: { type: 'text', text: `reply-${n}` } },
        { event_type: 'step.stop', index: 0 },
        { event_type: 'interaction.completed', interaction: { id: `int-${n}`, status: 'completed' } },
      ])
    })

    const provider = new GoogleGenerateContentProvider(
      googleConfig({ apiKey: 'test-key', model: 'gemini-4-carbon' }),
      fetchMock,
    )

    const turn1 = buildGeminiPrompt('gemini-4-carbon', 'fast', { turnId: 't1' })
    const events1 = await collectModelEvents(provider.harnessModel.stream(turn1))
    provider.harnessModel.releaseTurn?.('gemini-speed', 't1')

    expect(bodies[0]).toMatchObject({ model: 'gemini-4-carbon', service_tier: 'priority' })
    expect(bodies[1]).toMatchObject({
      model: 'gemini-4-carbon',
      service_tier: 'priority',
      previous_interaction_id: 'int-1',
      continuation_token: 'cont-1',
    })

    const assistant1: HarnessModelMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'part-1 reply-2' }],
      providerContinuation: events1.find((event) => event.type === 'provider_continuation')?.continuation,
    }
    const turn2 = buildGeminiPrompt('gemini-4-carbon', 'flex', {
      turnId: 't2',
      messages: [
        ...turn1.messages,
        assistant1,
        userTextMessage('Run slow follow-up'),
      ],
    })
    const events2 = await collectModelEvents(provider.harnessModel.stream(turn2))
    provider.harnessModel.releaseTurn?.('gemini-speed', 't2')

    expect(bodies[2]).toMatchObject({
      previous_interaction_id: 'int-2',
      service_tier: 'flex',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'Run slow follow-up' }] }],
    })

    const assistant2: HarnessModelMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'reply-3' }],
      providerContinuation: events2.find((event) => event.type === 'provider_continuation')?.continuation,
    }
    const turn3 = buildGeminiPrompt('gemini-4-carbon', 'standard', {
      turnId: 't3',
      messages: [
        ...turn2.messages,
        assistant2,
        userTextMessage('Back to standard'),
      ],
    })
    await collectModelEvents(provider.harnessModel.stream(turn3))
    expect(bodies[3]).toMatchObject({
      previous_interaction_id: 'int-3',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'Back to standard' }] }],
    })
    expect(bodies[3]).not.toHaveProperty('service_tier')
    provider.destroy()
  })

  it.each(['interactions', 'generate-content'] as const)(
    'relaxes configured streamIdleTimeoutMs to 900s only when speedTier is flex (%s)',
    async (protocol) => {
      vi.useFakeTimers()

      const delayedFetch: typeof globalThis.fetch = (_url, init) => new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(protocol === 'interactions'
            ? interactionSse([
                { event_type: 'interaction.created', interaction: { id: 'int-flex' } },
                { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
                { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'flex completed' } },
                { event_type: 'step.stop', index: 0 },
                { event_type: 'interaction.completed', interaction: { id: 'int-flex', status: 'completed' } },
              ])
            : createSseResponse([
                { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'flex completed' }] } }] },
              ]))
        }, 600_000)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        }, { once: true })
      })

      const provider = new GoogleGenerateContentProvider(googleConfig({
        apiKey: 'test-key',
        model: 'gemini-4-hydrogen',
        streamIdleTimeoutMs: 30_000,
        ...(protocol === 'generate-content' ? { store: false } : {}),
      }), delayedFetch)

      const standardPromise = collectModelEvents(provider.harnessModel.stream(buildGeminiPrompt('gemini-4-hydrogen', 'standard', { turnId: 'std' })))
      const standardRejection = standardPromise.catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(30_001)
      const standardResult = await standardRejection
      if (Array.isArray(standardResult)) {
        expect(standardResult.some((event) => event.type === 'error')).toBe(true)
      } else {
        expect(standardResult).toBeInstanceOf(Error)
      }

      const flexPromise = collectModelEvents(provider.harnessModel.stream(buildGeminiPrompt('gemini-4-hydrogen', 'flex', { turnId: 'flx' })))
      await vi.advanceTimersByTimeAsync(600_001)
      const flexEvents = await flexPromise
      expect(flexEvents.filter((event) => event.type === 'text_delta').map((event) => event.delta).join('')).toBe('flex completed')

      provider.destroy()
    },
  )

  it('allows Vertex AI us/eu multi-region Priority PayGo while rejecting mismatched Vertex host/location pairs', () => {
    expect(resolveGoogleServiceTierRoute(vertexConfig('hbs-project', {}, 'us'))).toBe('google_vertex')
    expect(resolveGoogleServiceTierRoute(vertexConfig('hbs-project', {}, 'eu'))).toBe('google_vertex')
    expect(() => readGoogleVertexEndpoint(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/hbs-project/locations/global/endpoints/openapi',
    )).toThrow('google_vertex_endpoint_invalid')
    expect(() => readGoogleVertexEndpoint(
      'https://aiplatform.googleapis.com/v1/projects/hbs-project/locations/us-central1/endpoints/openapi',
    )).toThrow('google_vertex_endpoint_invalid')
  })
})
