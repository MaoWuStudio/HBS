// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import type { PlanUpdatePayload } from '@shared/chat/workbenchProtocol'
import type { BackendInfo, ModelOption } from '@/store'
import { resolveSelectedModelOption } from '@/store'
import { workbenchStorePersistence } from '@/store/workbenchStorePersistence'
import {
  buildUpdatedModelCatalog,
  buildWelcomeModelCatalog,
  resolveCatalogSelectedModel,
  type WorkbenchModelsUpdatePayload,
} from './workbenchBridgeModelCatalog'
import { hydrateWorkbenchBridgeSessionIndexForLifecycle } from './workbenchBridgeSessionRuntime'
import {
  __useWorkbenchBridgeStreamPatchTestHooks,
  createStreamPatchFlushScheduler,
  mergeSessionHistoryCommitMessages,
  normalizeProviderVisibleToolResultJson,
  snapStreamTextSliceEnd,
  takePacedStreamPatchSlice,
} from './workbenchBridgeSupport'

describe('workbench bridge model catalog projection', () => {
  it('never promotes a retained TokenHub 3D target to chat when cached capabilities are missing', () => {
    const scene = 'hy-3d-3.6-flash'
    const providers = [{ name: 'tencent_hunyuan', configured: true, defaultModel: scene, modelAllowlist: ['hy4', scene] }]
    expect(buildWelcomeModelCatalog({ providers }).modelCatalog).toEqual([])
    for (const rows of [[{ id: 'hy4', displayName: 'Hy4' }], [{ id: 'hy4', displayName: 'Hy4' }, { id: scene, displayName: 'Mesh' }]]) {
      const updated = buildUpdatedModelCatalog({ providers, models: { 'api:tencent_hunyuan': rows } }, [])
      expect(updated.modelCatalog.map(item => item.modelId)).toEqual(['hy4'])
    }
  })

  it('groups plan keys with subscriptions in the model menu without merging their metered channels', () => {
    const providers = [
      { name: 'kimi_code', displayName: 'Kimi Code', configured: true, authType: 'api_key' as const, models: [{ id: 'k3.2-flash', displayName: 'Flash' }] },
      { name: 'moonshotai', configured: true, authType: 'api_key' as const, models: [{ id: 'kimi-k3.2-flash', displayName: 'Flash' }] },
    ]
    const projection = buildWelcomeModelCatalog({ providers, backends: [] })
    expect(projection.availableModels).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'kimi_code', sourceKind: 'subscription', modelId: 'k3.2-flash' }),
      expect.objectContaining({ providerId: 'moonshotai', sourceKind: 'api', modelId: 'kimi-k3.2-flash' }),
    ]))
  })

  it('keeps Grok Build discovery and allowlists separate from xAI API models', () => {
    const backend = { id: 'grok_build', name: 'Grok Build', installed: true, available: true, modelAllowlist: ['grok-cli'] }
    const cli = [{ id: 'grok-cli', displayName: 'Grok CLI' }, { id: 'grok-cli-hidden', displayName: 'Hidden CLI model' }]
    const api = [{ id: 'grok-api', displayName: 'Grok API' }]
    const providers = [{ name: 'xai', configured: true, models: api }]
    const welcome = buildWelcomeModelCatalog({ backends: [{ ...backend, models: cli }], providers })
    const updated = buildUpdatedModelCatalog({ models: { 'cli:grok_build': cli, 'api:xai': api, xai: api }, providers }, [backend])
    for (const projection of [welcome, updated]) {
      expect(projection.availableModels.map(model => model.id)).toEqual(['grok_build::grok-cli', 'api_xai::grok-api'])
      expect(projection.modelCatalog.filter(model => model.channelType === 'cli').map(model => model.modelId)).toEqual(['grok-cli', 'grok-cli-hidden'])
      expect(projection.availableModels[0]).toMatchObject({ backendType: 'grok_build', providerId: 'xai', provider: 'xAI' })
      expect(resolveCatalogSelectedModel(projection.availableModels, '', 'native_agent')).toBeNull()
    }
    const emptyCliCatalogs: WorkbenchModelsUpdatePayload['models'][] = [
      { 'api:xai': api, xai: api }, { 'api:xai': api, xai: api, 'cli:grok_build': [] },
    ]
    for (const models of emptyCliCatalogs) {
      expect(buildUpdatedModelCatalog({ models, providers }, [backend]).modelCatalog.map(model => model.id)).toEqual(['api_xai::grok-api'])
    }
  })

  it('carries the provider default, maximum, selected mode and compaction point into the selector', () => {
    const contextWindowOptions = { defaultTokens: 272_000, defaultEffectiveTokens: 258_400, maximumTokens: 872_000, selection: { mode: 'maximum' as const } }
    const projection = buildWelcomeModelCatalog({ providers: [{ name: 'openai-codex', configured: true, authType: 'oauth', endpoint: 'https://chatgpt.com/backend-api',
      modelAllowlist: ['gpt-6-luna'], models: [{ id: 'gpt-6-luna', displayName: 'Luna', contextWindow: 828_400, advertisedContextWindow: 872_000, autoCompactTriggerTokens: 784_800, contextWindowOptions }],
    }] })
    expect(projection.availableModels[0]).toMatchObject({ sourceKind: 'subscription', contextWindow: 828_400, autoCompactTriggerTokens: 784_800, contextWindowOptions })
  })

  it('projects welcome CLI and API models while keeping disallowed models catalog-only', () => {
    const projection = buildWelcomeModelCatalog({
      backends: [{
        id: 'claude_code',
        name: 'Claude Code',
        installed: true,
        available: true,
        subscriptionType: 'Max',
        modelAllowlist: ['claude-allowed'],
        models: [
          {
            id: 'claude-allowed',
            displayName: 'Claude Allowed',
            supportsThinking: true,
            contextWindow: 200_000,
          },
          { id: 'claude-hidden', displayName: 'Claude Hidden' },
        ],
      }],
      providers: [
        {
          name: 'custom_api',
          displayName: 'Custom',
          configured: true,
          endpoint: 'https://models.example.test/v1',
          modelAllowlist: ['api-allowed'],
          models: [
            { id: 'api-allowed', displayName: 'API Allowed' },
            { id: 'api-hidden', displayName: 'API Hidden' },
          ],
        },
        {
          name: 'fallback_api',
          configured: true,
          defaultModel: 'fallback-model',
        },
        {
          name: 'disabled_api',
          configured: false,
          defaultModel: 'must-not-appear',
        },
      ],
    })

    expect(projection.modelCatalog.map((model) => model.id)).toEqual([
      'claude_code::claude-allowed',
      'claude_code::claude-hidden',
      'api_custom_api::api-allowed',
      'api_custom_api::api-hidden',
      'api_fallback_api::fallback-model',
    ])
    expect(projection.availableModels.map((model) => model.id)).toEqual([
      'claude_code::claude-allowed',
      'api_custom_api::api-allowed',
      'api_fallback_api::fallback-model',
    ])
    expect(projection.modelCatalog[0]).toMatchObject({
      backendType: 'claude_code',
      channelName: 'Claude Code (Max)',
      provider: 'Anthropic',
      supportsThinking: true,
      contextWindow: 200_000,
    })
    expect(projection.modelCatalog[2]).toMatchObject({
      backendType: 'native_agent',
      channelName: 'Custom API',
      provider: 'Custom',
      productRoute: 'custom_api',
    })
    expect(projection.modelCatalog[4]).not.toHaveProperty('productRoute')
    expect(projection.modelCatalog[4]).not.toHaveProperty('supportsThinking')
  })

  it('uses current backend state and namespaced update model sources', () => {
    const backends: BackendInfo[] = [{
      id: 'codex',
      name: 'Codex',
      installed: true,
      available: false,
      modelAllowlist: ['codex-current'],
    }]
    const projection = buildUpdatedModelCatalog({
      models: {
        'cli:codex': [
          { id: 'codex-current', displayName: 'Codex Current' },
          { id: 'codex-hidden', displayName: 'Codex Hidden' },
        ],
        openai: [{ id: 'wrong-fallback', displayName: 'Wrong Fallback' }],
        'api:custom_api': [{ id: 'api-current', displayName: 'API Current' }],
      },
      providers: [{
        name: 'custom_api',
        configured: true,
      }],
    }, backends)

    expect(projection.modelCatalog.map((model) => model.id)).toEqual([
      'codex::codex-current',
      'codex::codex-hidden',
      'api_custom_api::api-current',
    ])
    expect(projection.availableModels.map((model) => model.id)).toEqual([
      'codex::codex-current',
      'api_custom_api::api-current',
    ])
    expect(projection.availableModels[0]?.available).toBe(false)
  })

  it('derives each API source kind from the projected auth type and endpoint', () => {
    const welcome = buildWelcomeModelCatalog({
      providers: [
        {
          name: 'deepseek',
          configured: true,
          endpoint: 'https://api.deepseek.com',
          models: [{ id: 'deepseek-chat', displayName: 'DeepSeek Chat' }],
        },
        {
          name: 'xai',
          configured: true,
          authType: 'oauth',
          endpoint: 'https://api.x.ai/v1',
          models: [{ id: 'grok', displayName: 'Grok' }],
        },
        {
          name: 'local-11434',
          configured: true,
          authType: 'api_key',
          endpoint: 'http://localhost:11434/v1',
          models: [{ id: 'qwen', displayName: 'Qwen' }, { id: 'remote-alias', displayName: 'Cloud', ollamaCloud: true }],
        },
        {
          name: 'local-1234',
          configured: true,
          endpoint: 'http://[::1]:1234/v1',
          defaultModel: 'llama',
        },
      ],
    })

    expect(welcome.availableModels.map((model) => [model.id, model.sourceKind])).toEqual([
      ['api_deepseek::deepseek-chat', 'api'],
      ['api_xai::grok', 'subscription'],
      ['api_local-11434::qwen', 'local'],
      ['api_local-11434::remote-alias', 'api'],
      ['api_local-1234::llama', 'local'],
    ])

    const update = buildUpdatedModelCatalog({
      models: { 'api:xai': [{ id: 'grok', displayName: 'Grok' }] },
      providers: [{ name: 'xai', configured: true, authType: 'api_key', endpoint: null }],
    }, [])
    expect(update.availableModels.map((model) => model.sourceKind)).toEqual(['api'])
  })

  it('projects an authoritative empty update as empty arrays', () => {
    expect(buildUpdatedModelCatalog({ models: {}, providers: [] }, [])).toEqual({
      availableModels: [],
      modelCatalog: [],
    })
  })

  it('does not add a previous or selected ID back to a refreshed subscription', () => {
    const providers = [{ name: 'openai', configured: true,
      modelPolicy: { selection: { preset: 'current' as const, excluded: ['gpt-6-luna'], pinned: ['deployment'] } } }]
    const original = buildUpdatedModelCatalog({ providers,
      models: { openai: [{ id: 'gpt-6.2-astra', displayName: 'Astra', catalogDefaultEnabled: true }] } }, [])
    const refreshed = buildUpdatedModelCatalog({ providers, models: { openai: [
      { id: 'gpt-6.3-astra', displayName: 'Astra', catalogDefaultEnabled: true },
      { id: 'gpt-6-luna', displayName: 'Luna', catalogDefaultEnabled: false },
    ] } }, [], original.availableModels, 'api_openai::gpt-6.2-astra')
    expect(refreshed.availableModels.map(row => row.modelId)).toEqual(['gpt-6.3-astra', 'deployment'])
    expect(resolveCatalogSelectedModel(refreshed.availableModels, 'api_openai::gpt-6.2-astra', 'native_agent')).toBeNull()
  })

  it('retains enabled and custom default IDs absent from the refreshed remote catalog', () => {
    const projection = buildUpdatedModelCatalog({
      models: { 'api:custom': [{ id: 'new-id', displayName: 'New ID' }] },
      providers: [{ name: 'custom', configured: true, modelAllowlist: ['enabled-id', 'custom-id'], defaultModel: 'custom-id' }],
    }, [])
    expect(projection.modelCatalog.map((model) => model.modelId)).toEqual(['new-id', 'enabled-id', 'custom-id'])
    expect(projection.availableModels.map((model) => model.modelId)).toEqual(['enabled-id', 'custom-id'])
    expect(projection.availableModels.every((model) => model.available)).toBe(true)
  })

  it.each([undefined, []])('keeps new models unchecked with legacy allowlist %j and preserves prior/current IDs', (modelAllowlist) => {
    const previous: ModelOption[] = ['old', 'custom'].map((id) => ({
      id: `api_deepseek::${id}`, modelId: id, name: id, provider: 'DeepSeek', providerId: 'deepseek',
      channelName: 'DeepSeek API', channelType: 'api', backendType: 'native_agent', available: true,
    }))
    const projection = buildUpdatedModelCatalog({
      models: { 'api:deepseek': [{ id: 'old', displayName: 'Old' }, { id: 'new', displayName: 'New' }] },
      providers: [{ name: 'deepseek', configured: true, modelAllowlist }],
    }, [], previous, 'api_deepseek::custom')
    expect(projection.modelCatalog.map((model) => model.modelId)).toEqual(['old', 'new', 'custom'])
    expect(projection.availableModels.map((model) => model.modelId)).toEqual(['old', 'custom'])
  })

  it('does not restore a bare model ID onto the first of two channels, and keeps composite IDs scoped', () => {
    const models: ModelOption[] = ['deepseek', 'deepseek_gateway'].map((provider) => ({
      id: `api_${provider}::deepseek-chat`, modelId: 'deepseek-chat', name: 'DeepSeek Chat',
      provider: 'DeepSeek', providerId: provider, channelName: provider, channelType: 'api',
      backendType: 'native_agent', available: true,
    }))
    expect(resolveSelectedModelOption(models, 'deepseek-chat', 'native_agent')).toBeUndefined()
    expect(resolveCatalogSelectedModel(models, 'deepseek-chat', 'native_agent')).toBeNull()
    expect(resolveSelectedModelOption(models, 'api_deepseek_gateway::deepseek-chat', 'native_agent')).toBe(models[1])
    expect(resolveSelectedModelOption([models[1]], 'api_deepseek::deepseek-chat', 'native_agent')).toBeUndefined()
    expect(resolveCatalogSelectedModel([models[1]], 'api_deepseek::deepseek-chat', 'native_agent')).toBeNull()
  })

  it('selects only an unambiguous chat default on startup and keeps dedicated IDs out of a partial refresh', () => {
    const provider = { name: 'deepseek', configured: true, defaultModel: 'deepseek-flash',
      modelAllowlist: ['deepseek-asr', 'deepseek-tts', 'deepseek-flash'], modelAllowlistMode: 'explicit' as const }
    const welcome = buildWelcomeModelCatalog({ providers: [provider] })
    const pick = (selected: string) => resolveCatalogSelectedModel(welcome.availableModels, selected, 'native_agent', [provider])
    expect(pick('default::sonnet')).toBe('api_deepseek::deepseek-flash')
    expect(pick('api_saved::manual')).toBeNull()
    expect(buildUpdatedModelCatalog({ providers: [provider], models: {} }, []).availableModels.map(row => row.modelId)).toEqual(['deepseek-flash'])
    const providers = [provider, { ...provider, name: 'relay' }]
    const multi = buildWelcomeModelCatalog({ providers })
    expect(resolveCatalogSelectedModel(multi.availableModels, 'default::sonnet', 'native_agent', providers)).toBeNull()
    expect(resolveCatalogSelectedModel(welcome.availableModels, 'default::sonnet', 'native_agent',
      [{ ...provider, modelPolicy: { manualOnly: ['deepseek-flash'] } }])).toBeNull()
  })

  it('keeps explicit none in welcome and refreshed projections without re-enabling the current/default model', () => {
    const provider = {
      name: 'deepseek', configured: true, modelAllowlist: [], modelAllowlistMode: 'explicit' as const, defaultModel: 'old',
    }
    const models = [{ id: 'old', displayName: 'Old', catalogDefaultEnabled: true }]
    const before = buildWelcomeModelCatalog({ providers: [{ ...provider, modelAllowlistMode: undefined, models }] })
    expect(before.availableModels).toHaveLength(1)
    expect(buildWelcomeModelCatalog({ providers: [provider] }).availableModels).toEqual([])
    expect(buildWelcomeModelCatalog({ providers: [{ ...provider, models }] }).availableModels).toEqual([])
    const updated = buildUpdatedModelCatalog({ models: { 'api:deepseek': models }, providers: [provider] }, [], before.availableModels, 'api_deepseek::old')
    expect(updated.availableModels).toEqual([])
    expect(updated.modelCatalog.map((model) => model.modelId)).toEqual(['old'])
    expect(buildUpdatedModelCatalog({ models: {}, providers: [provider] }, [], before.availableModels, 'api_deepseek::old').availableModels).toEqual([])
  })

  it('resolves saved selections without substituting another model for a missing selection', () => {
    const apiModels: ModelOption[] = [
      {
        id: 'api_one::model-one',
        modelId: 'model-one',
        name: 'Model One',
        provider: 'One',
        channelName: 'One API',
        channelType: 'api',
        backendType: 'native_agent',
        available: true,
      },
      {
        id: 'api_two::model-two',
        modelId: 'model-two',
        name: 'Model Two',
        provider: 'Two',
        channelName: 'Two API',
        channelType: 'api',
        backendType: 'native_agent',
        available: true,
      },
    ]

    expect(resolveCatalogSelectedModel(
      apiModels,
      'api_two::model-two',
      'native_agent',
    )).toBeNull()
    expect(resolveCatalogSelectedModel(
      apiModels,
      'missing-model',
      'native_agent',
    )).toBeNull()
    expect(resolveCatalogSelectedModel(apiModels, 'model-two', 'native_agent')).toBe('api_two::model-two')
  })
})

describe('workbench bridge startup hydration lifecycle', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((resolvePromise) => {
      resolve = resolvePromise
    })
    return { promise, resolve }
  }

  it('drops a completed hydration after its bridge effect disconnects', async () => {
    const hydration = deferred<void>()
    let active = true
    const requestPlanList = vi.fn()
    const pending = hydrateWorkbenchBridgeSessionIndexForLifecycle({
      hydrateSessionIndex: () => hydration.promise,
      isActive: () => active,
      isConnected: () => true,
      getCurrentSessionId: () => 'session-1',
      requestPlanList,
    })

    active = false
    hydration.resolve()
    await expect(pending).resolves.toBe(false)
    expect(requestPlanList).not.toHaveBeenCalled()
  })

  it('requests the active Plan list once only after connected hydration settles', async () => {
    const requestPlanList = vi.fn()
    await expect(hydrateWorkbenchBridgeSessionIndexForLifecycle({
      hydrateSessionIndex: async () => undefined,
      isActive: () => true,
      isConnected: () => true,
      getCurrentSessionId: () => ' session-1 ',
      requestPlanList,
    })).resolves.toBe(true)

    expect(requestPlanList).toHaveBeenCalledOnce()
    expect(requestPlanList).toHaveBeenCalledWith('session-1')
  })

  it('contains hydration failures instead of leaving an unhandled continuation', async () => {
    const requestPlanList = vi.fn()
    await expect(hydrateWorkbenchBridgeSessionIndexForLifecycle({
      hydrateSessionIndex: async () => {
        throw new Error('database unavailable')
      },
      isActive: () => true,
      isConnected: () => true,
      getCurrentSessionId: () => 'session-1',
      requestPlanList,
    })).resolves.toBe(false)
    expect(requestPlanList).not.toHaveBeenCalled()
  })
})

describe('workbenchBridgeSupport & plan payload guards', () => {
  it('preserves structured tool resultJson payloads larger than 64,000 characters', () => {
    const largePayload = JSON.stringify({
      ok: true,
      output: 'x'.repeat(120_000),
    })
    expect(largePayload.length).toBeGreaterThan(64_000)
    expect(normalizeProviderVisibleToolResultJson(largePayload)).toBe(largePayload)
  })

  it('rejects empty, malformed, or non-record JSON payloads', () => {
    expect(normalizeProviderVisibleToolResultJson('')).toBeUndefined()
    expect(normalizeProviderVisibleToolResultJson('not-json')).toBeUndefined()
    expect(normalizeProviderVisibleToolResultJson('["array"]')).toBeUndefined()
  })

  it('guards planFromServerPayload when steps is missing on a partial payload', () => {
    const malformedEmpty = { steps: undefined } as unknown as PlanUpdatePayload
    expect(workbenchStorePersistence.planFromServerPayload(malformedEmpty, null)).toBeNull()

    const metadataOnly = {
      steps: undefined,
      metadata: {
        id: 'plan-1',
        title: 'Partial Plan',
        status: 'draft',
      },
    } as unknown as PlanUpdatePayload
    const plan = workbenchStorePersistence.planFromServerPayload(metadataOnly, null)
    expect(plan?.id).toBe('plan-1')
    expect(plan?.steps).toEqual([])
  })

  it('smoothly paces CJK down to 1-char steps, drains thinking strictly before text, and protects Markdown/UTF-16 boundaries', () => {
    const smallCjk = __useWorkbenchBridgeStreamPatchTestHooks.createPendingStreamPatch(
      'session-1',
      'msg-1',
      { visible: '你好世界今天', thinking: '' },
    )
    const firstSmallStep = takePacedStreamPatchSlice(smallCjk, { budgetChars: 1 })
    expect(firstSmallStep.emitted.parts).toEqual([{ type: 'text', content: '你' }])
    expect(firstSmallStep.remainder?.parts).toEqual([{ type: 'text', content: '好世界今天' }])

    const tinyDrain = __useWorkbenchBridgeStreamPatchTestHooks.createPendingStreamPatch(
      'session-1',
      'msg-drain',
      { visible: '收尾！', thinking: '' },
    )
    expect(takePacedStreamPatchSlice(tinyDrain, { budgetChars: 1, draining: true })).toEqual({
      emitted: tinyDrain,
      remainder: null,
      emittedChars: 3,
    })

    const chunkyThought = '先核对第一轮设定集参数与锚点对齐规则，再推导第二轮修正方案。'
    const chunkyText = '### 一、为什么会出现视觉偏差？\n**核心原因**在于 `generate_image` 的大块流式推送🍓✨加上长句缓冲，导致每次整段蹦字。'
    let cursorPatch = __useWorkbenchBridgeStreamPatchTestHooks.createPendingStreamPatch(
      'session-1',
      'msg-2',
      { visible: chunkyText, thinking: chunkyThought, meta: { model: 'gemini-4-carbon' } },
    )
    const eventSequence: Array<{ type: 'thinking' | 'text'; content: string }> = []
    let metaCount = 0

    for (let step = 0; step < 64; step += 1) {
      const { emitted, remainder } = takePacedStreamPatchSlice(cursorPatch, { elapsedMs: 16, horizonMs: 220 })
      if (emitted.meta) metaCount += 1
      for (const part of emitted.parts) {
        eventSequence.push({ type: part.type, content: part.content })
      }
      if (!remainder) break
      cursorPatch = remainder
    }

    const thinkingSteps = eventSequence.filter((entry) => entry.type === 'thinking')
    const textSteps = eventSequence.filter((entry) => entry.type === 'text')
    expect(thinkingSteps.length).toBeGreaterThan(3)
    expect(textSteps.length).toBeGreaterThan(4)
    expect(thinkingSteps.map((entry) => entry.content).join('')).toBe(chunkyThought)
    expect(textSteps.map((entry) => entry.content).join('')).toBe(chunkyText)

    const lastThinkingIdx = eventSequence.map((entry) => entry.type).lastIndexOf('thinking')
    const firstTextIdx = eventSequence.findIndex((entry) => entry.type === 'text')
    expect(lastThinkingIdx).toBeLessThan(firstTextIdx)
    expect(metaCount).toBe(1)
    expect(textSteps[0]!.content.startsWith('### ')).toBe(true)

    for (const entry of eventSequence) {
      const lastCode = entry.content.charCodeAt(entry.content.length - 1)
      expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true)
    }

    expect(snapStreamTextSliceEnd('🍓✨', 1)).toBe(2)
    expect(snapStreamTextSliceEnd('### 标题内容', 1)).toBe(4)
    expect(snapStreamTextSliceEnd('前文**加粗**后文', 3)).toBe(4)
    expect(snapStreamTextSliceEnd('configuration value', 1)).toBe(1)
    expect(snapStreamTextSliceEnd('is ok', 1)).toBe(2)
  })

  it('adapts inter-chunk EWMA horizon across 400ms coarse bursts without stalling mid-gap', () => {
    const state = __useWorkbenchBridgeStreamPatchTestHooks.createStreamPatchPacingState()
    let nowMs = 1_000
    __useWorkbenchBridgeStreamPatchTestHooks.observeStreamChunkArrival(state, nowMs)

    nowMs = 1_400
    __useWorkbenchBridgeStreamPatchTestHooks.observeStreamChunkArrival(state, nowMs)
    nowMs = 1_800
    __useWorkbenchBridgeStreamPatchTestHooks.observeStreamChunkArrival(state, nowMs)

    const adaptedHorizon = __useWorkbenchBridgeStreamPatchTestHooks.resolveAdaptiveStreamHorizonMs(state, 500)
    expect(adaptedHorizon).toBeGreaterThan(320)
    expect(adaptedHorizon).toBeLessThanOrEqual(520)
    expect(__useWorkbenchBridgeStreamPatchTestHooks.resolveAdaptiveStreamHorizonMs(state, 15_000))
      .toBeLessThan(adaptedHorizon)

    let remaining = 36
    let activeFrames = 0
    for (let frame = 1; frame <= 22; frame += 1) {
      nowMs += 16.67
      const budget = __useWorkbenchBridgeStreamPatchTestHooks.stepStreamPatchPacingBudget(state, {
        pendingChars: remaining,
        nowMs,
      })
      if (budget > 0) {
        activeFrames += 1
        remaining -= budget
        __useWorkbenchBridgeStreamPatchTestHooks.commitStreamPatchPacingStep(
          state,
          budget,
          nowMs,
          remaining > 0,
        )
      }
    }
    expect(activeFrames).toBeGreaterThanOrEqual(16)
    expect(remaining).toBeGreaterThanOrEqual(0)
    expect(remaining).toBeLessThan(12)
  })

  it('follows 4-character packets every 20 ms within one display frame', () => {
    const pacing = __useWorkbenchBridgeStreamPatchTestHooks
    const state = pacing.createStreamPatchPacingState()
    let pending = 0
    for (let nowMs = 0; nowMs <= 400; nowMs += 4) {
      if (nowMs % 20 === 0) {
        pacing.observeStreamChunkArrival(state, nowMs, 4)
        pending += 4
      }
      if (nowMs % 16 === 0) {
        const emitted = pacing.stepStreamPatchPacingBudget(state, { nowMs, pendingChars: pending })
        pending -= emitted
        pacing.commitStreamPatchPacingStep(state, emitted, nowMs, pending > 0)
        if (nowMs >= 32) expect(pending).toBe(0)
      }
    }
    expect(state.chunkCharsEwma).toBe(4)
    expect(state.throughputCharsPerMs).toBeCloseTo(0.2)
    expect(pacing.resolveAdaptiveStreamHorizonMs(state)).toBe(64)
  })

  it('uses up to a 900 ms horizon for slow packets', () => {
    const pacing = __useWorkbenchBridgeStreamPatchTestHooks
    const state = pacing.createStreamPatchPacingState()
    pacing.observeStreamChunkArrival(state, 0, 240)
    pacing.observeStreamChunkArrival(state, 1_100, 240)
    expect(state.interChunkEwmaMs).toBe(1_000)
    expect(pacing.resolveAdaptiveStreamHorizonMs(state)).toBe(900)
  })

  it('paces 240-character bursts continuously across alternating short and long gaps', () => {
    const pacing = __useWorkbenchBridgeStreamPatchTestHooks
    const state = pacing.createStreamPatchPacingState()
    const arrivals = new Set([0, 450, 1_200, 1_650, 2_400, 2_850])
    let pending = 0
    let previousFrame = 0
    for (let nowMs = 0; nowMs <= 3_575; nowMs++) {
      if (arrivals.has(nowMs)) {
        pacing.observeStreamChunkArrival(state, nowMs, 240)
        pending += 240
      }
      if (nowMs % 16 !== 0) continue
      const emitted = pacing.stepStreamPatchPacingBudget(state, { nowMs, pendingChars: pending })
      if (nowMs === 0) {
        expect(pacing.resolveAdaptiveStreamHorizonMs(state, 0, pending)).toBe(480)
        expect(emitted).toBeLessThanOrEqual(4)
      }
      expect(emitted).toBeGreaterThan(0)
      expect(emitted).toBeLessThanOrEqual(12)
      expect(Math.abs(emitted - previousFrame)).toBeLessThanOrEqual(4)
      pending -= emitted
      pacing.commitStreamPatchPacingStep(state, emitted, nowMs, pending > 0)
      previousFrame = emitted
    }
    expect(pending).toBeLessThan(240)
  })

  it('advances inside a buffered fence header or short link destination with bounded lookahead', () => {
    for (const fence of ['```ts\n', '~~~json\r\n']) {
      const text = '说明\n' + fence + 'body'
      for (let cut = 4; cut < 3 + fence.length; cut++) {
        expect(snapStreamTextSliceEnd(text, cut)).toBe(3 + fence.length)
      }
    }
    const link = '[文档](https://example.com/a/b)'
    for (let cut = link.indexOf('('); cut < link.length; cut++) {
      expect(snapStreamTextSliceEnd(link + ' 后文', cut)).toBe(link.length)
    }
    const nested = '[文档](guide(v2)/a\\)b)'
    expect(snapStreamTextSliceEnd(nested, 8)).toBe(nested.length)
    expect(snapStreamTextSliceEnd('```' + 'a'.repeat(70) + '\n', 4)).toBe(4)
    expect(snapStreamTextSliceEnd('[文档](https://' + 'a'.repeat(70) + ')', 5)).toBe(5)
    expect(snapStreamTextSliceEnd('[文档](aa\nxx)', 5)).toBe(5)
  })

  it('paces at 60Hz and skips early frames at 120Hz with a single background watchdog', () => {
    let clockMs = 100
    const timers: Array<{ id: number; delayMs: number; cb: () => void }> = []
    const frames: Array<{ id: number; cb: (ts: number) => void }> = []
    let nextId = 1
    let flushes = 0

    const scheduler = __useWorkbenchBridgeStreamPatchTestHooks.createStreamPatchFlushScheduler({
      flush: () => {
        flushes += 1
      },
      now: () => clockMs,
      pacedTextDelayMs: 14,
      setTimer: (cb, delayMs) => {
        const id = nextId++
        timers.push({ id, delayMs, cb })
        return id
      },
      clearTimer: (id) => {
        const idx = timers.findIndex((entry) => entry.id === id)
        if (idx >= 0) timers.splice(idx, 1)
      },
      requestFrame: (cb) => {
        const id = nextId++
        frames.push({ id, cb })
        return id
      },
      cancelFrame: (id) => {
        const idx = frames.findIndex((entry) => entry.id === id)
        if (idx >= 0) frames.splice(idx, 1)
      },
    })

    scheduler.schedule('paced_text')
    expect(frames).toHaveLength(1)
    expect(timers.map(timer => timer.delayMs)).toEqual([100])

    clockMs += 16.67
    frames.shift()!.cb(clockMs)
    expect(flushes).toBe(1)

    scheduler.schedule('paced_text')
    expect(timers.map(timer => timer.delayMs)).toEqual([100])
    expect(frames).toHaveLength(1)
    clockMs += 16.67
    frames.shift()!.cb(clockMs)
    expect(flushes).toBe(2)

    scheduler.schedule('paced_text')
    clockMs += 8.33
    frames.shift()!.cb(clockMs)
    expect(flushes).toBe(2)
    expect(timers.map(timer => timer.delayMs)).toEqual([100])
    expect(frames).toHaveLength(1)

    clockMs += 8.34
    frames.shift()!.cb(clockMs)
    expect(flushes).toBe(3)
    expect(timers).toHaveLength(0)

    scheduler.schedule('paced_text')
    clockMs += 4
    frames.shift()!.cb(clockMs)
    expect(frames).toHaveLength(0)
    expect(timers.map(timer => timer.delayMs)).toEqual([100, 10])
    clockMs += 10
    timers.pop()!.cb()
    frames.shift()!.cb(clockMs)
    expect(flushes).toBe(4)
    expect(timers).toHaveLength(0)
  })

  it('replaces a suspended animation frame with a background timer and flushes once', () => {
    vi.useFakeTimers()
    try {
      const flush = vi.fn(), cancelFrame = vi.fn()
      const scheduler = createStreamPatchFlushScheduler({ flush, requestFrame: () => 42, cancelFrame,
        setTimer: (cb, delay) => Number(setTimeout(cb, delay)), clearTimer: clearTimeout })
      scheduler.schedule('paced_text')
      scheduler.schedule('text')
      expect(cancelFrame).toHaveBeenCalledWith(42)
      vi.runAllTimers()
      expect(flush).toHaveBeenCalledTimes(1)
      scheduler.schedule('paced_text')
      vi.advanceTimersByTime(101)
      expect(flush).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })

  it('removes an unsequenced retrying shell only on terminal or stop authority', () => {
    const shell = { id: 'old-live', role: 'assistant' as const, content: '', timestamp: 1, isComplete: false,
      meta: { providerRecovery: { status: 'retrying', attempt: 4 } } }
    const rows = [{ id: 'committed', role: 'assistant' as const, content: 'done', timestamp: 2, historySequence: 81, isComplete: true }]
    const page = { hasMore: true, firstHistorySequence: 81, lastHistorySequence: 81 }
    expect(mergeSessionHistoryCommitMessages('chat_user_admission', [shell], rows, page)).toContain(shell)
    for (const source of ['chat_assistant_terminal', 'chat_stop'] as const) {
      expect(mergeSessionHistoryCommitMessages(source, [shell], rows, page)).toEqual(rows)
    }
  })
})
