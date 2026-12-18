import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronNetFetch = vi.hoisted(() => vi.fn<typeof fetch>())

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  net: { fetch: (...args: Parameters<typeof fetch>) => electronNetFetch(...args) },
}).electronMock)
import { OPENAI_CODEX_CATALOG_COMPATIBILITY_VERSION } from '@shared/providers/providerDefaults'
import { CodexCatalogVersionResolver } from './codex-catalog-version'
import {
  createMainMaintainedModelCatalog,
  getMainMaintainedModelCatalog,
  peekMainMaintainedModelCatalog,
  refreshMainMaintainedModelCatalogInBackground,
  replaceMainMaintainedModelCatalogForTest,
  resolveMaintainedModelCatalogCachePath,
} from './main-maintained-model-catalog'
import {
  MaintainedModelCatalogClient,
  createMaintainedModelCatalogSnapshot,
  isTrustedMaintainedCatalogRoute,
  lookupMaintainedModel,
  lookupMaintainedModelContextWindow,
  parseMaintainedModelCatalog,
} from './maintained-model-catalog'
import {
  FileMaintainedModelCatalogStorage,
  MAINTAINED_MODEL_CATALOG_CACHE_FILENAME,
  MAINTAINED_MODEL_CATALOG_LEGACY_CACHE_FILENAME,
  parseMaintainedModelCatalogCacheRecord,
  serializeMaintainedModelCatalogCacheRecord,
} from './maintained-model-catalog-storage'

describe('maintained model catalog parsing, client, and routes', () => {
  function catalogBody(contextWindow = 32_000) {
    return JSON.stringify({
      openai: {
        id: 'openai',
        name: 'OpenAI',
        models: {
          'exact-model': {
            id: 'exact-model',
            release_date: '2026-08-10',
            limit: { context: contextWindow, output: 4_096 },
            modalities: { input: ['text', 'image', 'image'], output: ['text'] },
          },
          'missing-limit': {
            id: 'missing-limit',
          },
          'modality-only': {
            id: 'modality-only',
            modalities: { input: ['text', 'image'] },
          },
        },
      },
    })
  }

  it('indexes exact provider + model context and modality metadata independently', () => {
    const snapshot = parseMaintainedModelCatalog(catalogBody(8_000), {
      sourceUrl: 'https://models.dev/api.json',
      loadedAt: 123,
      etag: '"catalog-v1"',
    })

    expect(lookupMaintainedModelContextWindow(snapshot, 'openai', 'exact-model')).toEqual({
      providerId: 'openai',
      modelId: 'exact-model',
      contextWindow: 8_000,
      releaseDate: '2026-08-10',
      hints: { release_date: '2026-08-10', limit: { output: 4096 }, modalities: { output: ['text'] } },
      inputModalities: ['image', 'text'],
    })
    expect(lookupMaintainedModelContextWindow(snapshot, 'OpenAI', 'exact-model')).toBeUndefined()
    expect(lookupMaintainedModelContextWindow(snapshot, 'openai', 'exact')).toBeUndefined()
    expect(lookupMaintainedModelContextWindow(snapshot, 'openai', 'missing-limit')).toBeUndefined()
    expect(lookupMaintainedModelContextWindow(snapshot, 'openai', 'modality-only')).toBeUndefined()
    expect(lookupMaintainedModel(snapshot, 'openai', 'modality-only')).toEqual({
      providerId: 'openai',
      modelId: 'modality-only',
      inputModalities: ['image', 'text'],
    })
  })

  it('round trips product facts independently of release dates, model versions and token windows', () => {
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({
      openai: { models: {
        image: { type: 'image', family: 'gpt-image', canonical_model_id: 'vendor/image', last_updated: '2026-08-19' },
        chat: { version: 'v2', release_date: '2026-07-01', last_updated: '2026-09-01' },
      } },
    }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 123 })
    const data = JSON.parse(serializeMaintainedModelCatalogCacheRecord({ snapshot, validatedAt: 124 }))
    const restored = parseMaintainedModelCatalogCacheRecord(data, snapshot.sourceUrl).snapshot
    expect(lookupMaintainedModel(restored, 'openai', 'image')).toEqual({
      providerId: 'openai', modelId: 'image',
      hints: { family: 'gpt-image', type: 'image', canonical_model_id: 'vendor/image', last_updated: '2026-08-19' },
    })
    expect(lookupMaintainedModel(restored, 'openai', 'chat')).toMatchObject({
      modelVersion: 'v2', releaseDate: '2026-07-01', hints: { last_updated: '2026-09-01' },
    })
  })

  it('distinguishes an explicit text-only declaration from missing modality metadata', () => {
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({
      deepseek: {
        models: {
          text: { limit: { context: 64_000 }, modalities: { input: ['text'] } },
          unknown: { limit: { context: 64_000 } },
        },
      },
    }), {
      sourceUrl: 'https://models.dev/api.json',
      loadedAt: 123,
    })

    expect(lookupMaintainedModel(snapshot, 'deepseek', 'text')?.inputModalities).toEqual(['text'])
    expect(lookupMaintainedModel(snapshot, 'deepseek', 'unknown')?.inputModalities).toBeUndefined()
  })

  it('preserves large safe-integer context limits without an arbitrary capacity cap', () => {
    const snapshot = parseMaintainedModelCatalog(catalogBody(2_000_000_000), {
      sourceUrl: 'https://models.dev/api.json',
      loadedAt: 123,
    })

    expect(lookupMaintainedModelContextWindow(snapshot, 'openai', 'exact-model')?.contextWindow)
      .toBe(2_000_000_000)
  })

  it('rejects catalogs that exceed the bounded provider structure', () => {
    const oversized = Object.fromEntries(Array.from({ length: 2_049 }, (_, index) => [
      `provider-${index}`,
      { id: `provider-${index}`, models: {} },
    ]))
    expect(() => parseMaintainedModelCatalog(JSON.stringify(oversized), {
      sourceUrl: 'https://models.dev/api.json',
      loadedAt: 123,
    })).toThrow(/exceeds 2048 providers/)
  })

  it('uses the configured memory TTL and revalidates stale data with ETag', async () => {
    let now = 1_000
    const ttlMs = 5 * 60 * 1000
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(catalogBody(), { status: 200, headers: { etag: '"catalog-v1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
    const client = new MaintainedModelCatalogClient({
      fetchImpl,
      sourceUrl: 'https://catalog.test/api.json',
      now: () => now,
      ttlMs,
      onError: vi.fn(),
    })

    expect(client.peek()).toBeNull()
    const first = await client.get()
    expect(client.peek()).toBe(first)
    expect(await client.get()).toBe(first)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += ttlMs + 1
    expect(await client.get()).toBe(first)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls[1][1]?.headers).toMatchObject({ 'If-None-Match': '"catalog-v1"' })
  })

  it('keeps a stale validated snapshot when refresh fails', async () => {
    let now = 1_000
    const ttlMs = 5 * 60 * 1000
    const onError = vi.fn()
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(catalogBody(), { status: 200 }))
      .mockRejectedValueOnce(new Error('offline'))
    const client = new MaintainedModelCatalogClient({
      fetchImpl,
      sourceUrl: 'https://catalog.test/api.json',
      now: () => now,
      ttlMs,
      onError,
    })

    const first = await client.get()
    now += ttlMs + 1
    expect(await client.get()).toBe(first)
    expect(onError).toHaveBeenCalledOnce()
  })

  it('hydrates a newer durable snapshot before any online refresh', async () => {
    const bundled = parseMaintainedModelCatalog(catalogBody(8_000), { sourceUrl: 'https://catalog.test/api.json', loadedAt: 100 })
    const durable = parseMaintainedModelCatalog(catalogBody(32_000), { sourceUrl: 'https://catalog.test/api.json', loadedAt: 200 })
    const fetchImpl = vi.fn<typeof fetch>()
    const client = new MaintainedModelCatalogClient({
      fetchImpl,
      sourceUrl: 'https://catalog.test/api.json',
      now: () => 600,
      ttlMs: 1_000,
      initialSnapshot: bundled,
      storage: { load: vi.fn(() => ({ snapshot: durable, validatedAt: 500 })), save: vi.fn() },
      onError: vi.fn(),
    })

    expect(lookupMaintainedModelContextWindow(client.peek(), 'openai', 'exact-model')?.contextWindow).toBe(32_000)
    expect(await client.get()).toBe(durable)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('ignores a corrupt durable cache and keeps the bundled snapshot', () => {
    const initialSnapshot = parseMaintainedModelCatalog(catalogBody(8_000), { sourceUrl: 'https://catalog.test/api.json', loadedAt: 100 })
    const onError = vi.fn()
    const client = new MaintainedModelCatalogClient({
      fetchImpl: vi.fn<typeof fetch>(),
      sourceUrl: 'https://catalog.test/api.json',
      initialSnapshot,
      storage: { load: vi.fn(() => { throw new SyntaxError('corrupt') }), save: vi.fn() },
      onError,
    })

    expect(client.peek()).toBe(initialSnapshot)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Maintained model catalog cache could not be loaded.' }))
  })

  it('backs off repeated online failures while retaining the initial snapshot', async () => {
    let now = 1_000
    const initialSnapshot = parseMaintainedModelCatalog(catalogBody(8_000), { sourceUrl: 'https://catalog.test/api.json', loadedAt: 100 })
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'))
    const client = new MaintainedModelCatalogClient({
      fetchImpl,
      sourceUrl: 'https://catalog.test/api.json',
      now: () => now,
      ttlMs: 1,
      retryBaseMs: 100,
      retryMaxMs: 1_000,
      initialSnapshot,
      onError: vi.fn(),
    })

    expect(await client.get()).toBe(initialSnapshot)
    expect(await client.get()).toBe(initialSnapshot)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 101
    expect(await client.get()).toBe(initialSnapshot)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('does not replace last-good data with an empty successful response', async () => {
    const initialSnapshot = parseMaintainedModelCatalog(catalogBody(8_000), { sourceUrl: 'https://catalog.test/api.json', loadedAt: 100 })
    const save = vi.fn()
    const onError = vi.fn()
    const client = new MaintainedModelCatalogClient({
      fetchImpl: vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 })),
      sourceUrl: 'https://catalog.test/api.json',
      now: () => 1_000,
      ttlMs: 1,
      initialSnapshot,
      storage: { load: vi.fn(() => null), save },
      onError,
    })

    expect(await client.get()).toBe(initialSnapshot)
    expect(save).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/no usable model metadata entries/) }))
  })

  it('revalidates a cache timestamp that is ahead of the current clock', async () => {
    const futureSnapshot = parseMaintainedModelCatalog(catalogBody(8_000), { sourceUrl: 'https://catalog.test/api.json', loadedAt: 100 })
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(catalogBody(32_000), { status: 200 }))
    const client = new MaintainedModelCatalogClient({
      fetchImpl,
      sourceUrl: 'https://catalog.test/api.json',
      now: () => 1_000,
      ttlMs: 10_000,
      storage: { load: vi.fn(() => ({ snapshot: futureSnapshot, validatedAt: 2_000 })), save: vi.fn() },
      onError: vi.fn(),
    })

    const refreshed = await client.get()
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(lookupMaintainedModelContextWindow(refreshed, 'openai', 'exact-model')?.contextWindow).toBe(32_000)
  })

  it('persists successful downloads and ETag revalidation timestamps', async () => {
    let now = 1_000
    const save = vi.fn()
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(catalogBody(), { status: 200, headers: { etag: '"catalog-v1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
    const client = new MaintainedModelCatalogClient({
      fetchImpl,
      sourceUrl: 'https://catalog.test/api.json',
      now: () => now,
      ttlMs: 100,
      storage: { load: vi.fn(() => null), save },
      onError: vi.fn(),
    })

    const downloaded = await client.get()
    expect(save).toHaveBeenLastCalledWith({ snapshot: downloaded, validatedAt: 1_000 })

    now += 101
    expect(await client.get()).toBe(downloaded)
    expect(save).toHaveBeenLastCalledWith({ snapshot: downloaded, validatedAt: 1_101 })
  })

  it('rejects an oversized response before consuming its body', async () => {
    const onError = vi.fn()
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(catalogBody(), { status: 200, headers: { 'content-length': '1001' } }))
    const client = new MaintainedModelCatalogClient({
      fetchImpl,
      sourceUrl: 'https://catalog.test/api.json',
      maxResponseBytes: 1_000,
      onError,
    })

    expect(await client.get()).toBeNull()
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/exceeds 1000 bytes/) }))
  })

  it('cancels a chunked response once the streamed byte limit is exceeded', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(1_001))) },
      cancel,
    })
    const client = new MaintainedModelCatalogClient({
      fetchImpl: vi.fn<typeof fetch>(async () => new Response(body, { status: 200 })),
      sourceUrl: 'https://catalog.test/api.json',
      maxResponseBytes: 1_000,
      onError: vi.fn(),
    })

    expect(await client.get()).toBeNull()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('aborts a catalog request at the configured timeout boundary', async () => {
    const onError = vi.fn()
    const fetchImpl = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }))
    const client = new MaintainedModelCatalogClient({
      fetchImpl,
      sourceUrl: 'https://catalog.test/api.json',
      timeoutMs: 5,
      onError,
    })

    expect(await client.get()).toBeNull()
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'aborted' }))
  })

  it('maps HBS provider ids onto models.dev regional and vendor keys', () => {
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({
      'alibaba-cn': { models: { 'qwen3.8-max': { limit: { context: 1_000_000 }, modalities: { input: ['text', 'image'] } } } },
      'moonshotai-cn': { models: { 'kimi-k3-cn': { limit: { context: 262_144 }, modalities: { input: ['text'] } } } },
      'minimax-cn': { models: { 'MiniMax-M3': { limit: { context: 1_048_576 }, modalities: { input: ['text'] } } } },
      zai: { models: { 'glm-5.3': { limit: { context: 202_752 }, modalities: { input: ['text'] } } } },
      byteplus: { models: { 'doubao-seed-2-1-pro-260915': { limit: { context: 1_048_576 }, modalities: { input: ['text', 'image'] } } } },
    }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 123 })

    expect(lookupMaintainedModelContextWindow(snapshot, 'qwen', 'qwen3.8-max')?.contextWindow).toBe(1_000_000)
    expect(lookupMaintainedModelContextWindow(snapshot, 'moonshotai', 'kimi-k3-cn')?.contextWindow).toBe(262_144)
    expect(lookupMaintainedModelContextWindow(snapshot, 'minimax', 'MiniMax-M3')?.contextWindow).toBe(1_048_576)
    expect(lookupMaintainedModelContextWindow(snapshot, 'zhipuai', 'glm-5.3')?.contextWindow).toBe(202_752)
    expect(lookupMaintainedModelContextWindow(snapshot, 'volcengine', 'doubao-seed-2-1-pro-260915')?.contextWindow).toBe(1_048_576)
  })

  it('looks up exact gateway deployments before canonical vendor model IDs on known endpoints', () => {
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({
      openrouter: { models: { 'google/gemini-test': { id: 'google/gemini-test', limit: { context: 4000 } } } },
      google: { models: { 'gemini-test': { id: 'gemini-test', limit: { context: 8000 }, modalities: { input: ['text', 'image'] } } } },
    }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 1 })
    const route = 'https://openrouter.ai/api/v1'
    expect(isTrustedMaintainedCatalogRoute({ providerId: 'my-router', selectedBaseUrl: route })).toBe(true)
    expect(lookupMaintainedModel(snapshot, 'my-router', 'google/gemini-test', route)?.contextWindow).toBe(4000)
    expect(lookupMaintainedModel(snapshot, 'my-router', 'google/gemini-test', 'https://api.groq.com/openai/v1')).toMatchObject({
      contextWindow: 8000, inputModalities: ['image', 'text'],
    })
    expect(isTrustedMaintainedCatalogRoute({ providerId: 'my-router', selectedBaseUrl: 'https://openrouter.ai.example/api/v1' })).toBe(false)
  })

  it('recognizes OpenCode Zen/Go, Vercel AI Gateway, ZenMux, and 302.AI endpoints with gateway-prefix and vendor fallbacks', () => {
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({
      opencode: { models: { 'claude-fable-5': { id: 'claude-fable-5', limit: { context: 1_000_000 }, modalities: { input: ['text', 'image'] } } } },
      'opencode-go': { models: { 'deepseek-v4-pro': { id: 'deepseek-v4-pro', limit: { context: 256_000 } } } },
      vercel: { models: { 'openai/gpt-6.2-sol': { id: 'openai/gpt-6.2-sol', limit: { context: 400_000 } } } },
      zenmux: { models: { 'anthropic/claude-opus-4.6': { id: 'anthropic/claude-opus-4.6', limit: { context: 200_000 } } } },
      '302ai': { models: { 'MiniMax-M3': { id: 'MiniMax-M3', limit: { context: 1_048_576 } } } },
      openai: { models: { 'gpt-6.2-astra': { id: 'gpt-6.2-astra', limit: { context: 512_000 }, modalities: { input: ['text', 'image'] } } } },
      xai: { models: { 'grok-4.6': { id: 'grok-4.6', limit: { context: 256_000 } } } },
      zhipuai: { models: { 'glm-5.3': { id: 'glm-5.3', limit: { context: 202_752 } } } },
      qwen: { models: { 'qwen3.8-max': { id: 'qwen3.8-max', limit: { context: 1_000_000 } } } },
    }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 1 })

    expect(isTrustedMaintainedCatalogRoute({ providerId: 'custom-zen', selectedBaseUrl: 'https://opencode.ai/zen/v1' })).toBe(true)
    expect(isTrustedMaintainedCatalogRoute({ providerId: 'custom-go', selectedBaseUrl: 'https://opencode.ai/zen/go/v1/' })).toBe(true)
    expect(isTrustedMaintainedCatalogRoute({ providerId: 'custom-vercel', selectedBaseUrl: 'https://ai-gateway.vercel.sh/v1' })).toBe(true)
    expect(isTrustedMaintainedCatalogRoute({ providerId: 'custom-zenmux', selectedBaseUrl: 'https://zenmux.ai/api/v1' })).toBe(true)
    expect(isTrustedMaintainedCatalogRoute({ providerId: 'custom-302', selectedBaseUrl: 'https://api.302.ai/v1' })).toBe(true)

    expect(lookupMaintainedModel(snapshot, 'custom-zen', 'claude-fable-5', 'https://opencode.ai/zen/v1')).toMatchObject({
      contextWindow: 1_000_000,
      inputModalities: ['image', 'text'],
    })
    expect(lookupMaintainedModel(snapshot, 'custom-zen', 'opencode/claude-fable-5', 'https://opencode.ai/zen/v1')?.contextWindow).toBe(1_000_000)
    expect(lookupMaintainedModel(snapshot, 'custom-go', 'deepseek-v4-pro', 'https://opencode.ai/zen/go/v1')?.contextWindow).toBe(256_000)
    expect(lookupMaintainedModel(snapshot, 'custom-vercel', 'openai/gpt-6.2-sol', 'https://ai-gateway.vercel.sh/v1')?.contextWindow).toBe(400_000)
    expect(lookupMaintainedModel(snapshot, 'custom-zenmux', 'anthropic/claude-opus-4.6', 'https://zenmux.ai/api/v1')?.contextWindow).toBe(200_000)
    expect(lookupMaintainedModel(snapshot, 'custom-302', 'MiniMax-M3', 'https://api.302.ai/v1')?.contextWindow).toBe(1_048_576)

    expect(lookupMaintainedModel(snapshot, 'my-router', 'openai/gpt-6.2-astra', 'https://openrouter.ai/api/v1')).toMatchObject({
      contextWindow: 512_000,
      inputModalities: ['image', 'text'],
    })
    expect(lookupMaintainedModel(snapshot, 'my-router', 'x-ai/grok-4.6', 'https://openrouter.ai/api/v1')?.contextWindow).toBe(256_000)
    expect(lookupMaintainedModel(snapshot, 'my-router', 'z-ai/glm-5.3', 'https://openrouter.ai/api/v1')?.contextWindow).toBe(202_752)
    expect(lookupMaintainedModel(snapshot, 'custom-vercel', 'alibaba/qwen3.8-max', 'https://ai-gateway.vercel.sh/v1')?.contextWindow).toBe(1_000_000)
  })

  it('trusts official CN, global, and Bailian workspace endpoints while rejecting third-party gateways', () => {
    for (const [providerId, selectedBaseUrl, expected] of [
      ['qwen', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', true],
      ['qwen', 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', true],
      ['moonshotai', 'https://api.moonshot.ai/v1', true],
      ['minimax', 'https://api.minimax.io/anthropic', true],
      ['minimax', 'https://api.minimaxi.com/anthropic', true],
      ['minimax', 'https://api.minimaxi.com/v1', true],
      ['zhipuai', 'https://api.z.ai/api/paas/v4', true],
      ['qwen', 'https://evilmaas.aliyuncs.com/compatible-mode/v1', false],
      ['moonshotai', 'https://gateway.example/v1', false],
      ['anthropic', 'https://api.anthropic.com/v1', true],
      ['deepseek', 'https://api.deepseek.com/anthropic', true],
      ['moonshotai', 'https://api.moonshot.ai/anthropic', true],
      ['moonshotai', 'https://api.moonshot.cn/anthropic', true],
      ['volcengine', 'https://ark.cn-beijing.volces.com/api/v3', true],
      ['volcengine', 'https://ark.cn-beijing.volces.com/api/coding/v3', true],
      ['volcengine', 'https://ark.ap-southeast.bytepluses.com/api/v3', true],
      ['volcengine', 'https://relay.example/api/v3', false],
    ] as const) {
      expect(isTrustedMaintainedCatalogRoute({ providerId, selectedBaseUrl })).toBe(expected)
    }
  })

  it('resolves bare Vertex AI Claude IDs via @default snapshot entries', () => {
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({
      'google-vertex-anthropic': {
        id: 'google-vertex-anthropic',
        models: {
          'claude-sonnet-4-6@default': {
            id: 'claude-sonnet-4-6@default',
            limit: { context: 1_000_000 },
            modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
          },
        },
      },
    }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 123 })
    expect(lookupMaintainedModel(snapshot, 'google-vertex', 'claude-sonnet-4-6')).toMatchObject({ contextWindow: 1_000_000 })
    expect(lookupMaintainedModel(snapshot, 'google-vertex', 'anthropic/claude-sonnet-4-6')).toMatchObject({ contextWindow: 1_000_000 })
  })
})

describe('maintained model catalog durable storage and main owner', () => {
  const testRoots: string[] = []

  function testRoot(prefix = 'hbs-model-catalog-') {
    const root = mkdtempSync(path.join(tmpdir(), prefix))
    testRoots.push(root)
    return root
  }

  function cacheRecord(contextWindow: number, loadedAt = 100, validatedAt = 200) {
    return {
      snapshot: createMaintainedModelCatalogSnapshot([{
        providerId: 'deepseek',
        modelId: 'exact-model',
        contextWindow,
        modelVersion: '2026-08-25',
        inputModalities: ['text', 'image'],
      }], {
        sourceUrl: 'https://models.dev/api.json',
        identity: `models-dev:test-${contextWindow}`,
        loadedAt,
        etag: '"catalog-v1"',
      }),
      validatedAt,
    }
  }

  beforeEach(() => {
    electronNetFetch.mockReset()
  })

  afterEach(() => {
    replaceMainMaintainedModelCatalogForTest(undefined)
    while (testRoots.length > 0) {
      rmSync(testRoots.pop()!, { recursive: true, force: true })
    }
  })

  it('persists recognized capability metadata including false flags', () => {
    const record = cacheRecord(32000)
    const hints = { reasoning: false, tool_call: true, limit: { output: 400 } }
    const snapshot = createMaintainedModelCatalogSnapshot([
      { providerId: 'gateway', modelId: 'text', contextWindow: 32000, hints },
    ], record.snapshot)
    const storage = new FileMaintainedModelCatalogStorage(testRoot())
    storage.save({ ...record, snapshot })
    expect(lookupMaintainedModel(storage.load()?.snapshot, 'gateway', 'text')?.hints).toEqual(hints)
  })

  it('agrees on version and publication facts when generating a bundle, reading online and reopening disk storage', () => {
    const sourceUrl = 'https://models.dev/api.json'
    const body = JSON.stringify({ openai: { models: {
      'gpt-6-luna': { id: 'gpt-6-luna', family: 'gpt', limit: { context: 200000 }, release_date: '2026-05-30', last_updated: '2026-08-21' },
      'gpt-6.1-luna': { id: 'gpt-6.1-luna', revision: 'r12', release_date: '2026-07-01' },
    } } })
    const file = path.join(testRoot(), 'source.json')
    writeFileSync(file, body)
    const generated: unknown = JSON.parse(execFileSync(process.execPath, [
      'scripts/update-maintained-model-catalog-snapshot.mjs', '--input', file, '--observed-at', '2026-09-01', '--stdout',
    ], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }))
    const bundle = parseMaintainedModelCatalogCacheRecord(generated, sourceUrl).snapshot
    const online = parseMaintainedModelCatalog(body, { sourceUrl, loadedAt: 123 })
    const disk = new FileMaintainedModelCatalogStorage(testRoot())
    disk.save({ snapshot: online, validatedAt: 124 })
    const restored = disk.load()!.snapshot
    for (const id of ['gpt-6-luna', 'gpt-6.1-luna']) {
      const row = lookupMaintainedModel(bundle, 'openai', id)
      expect(row).toEqual(lookupMaintainedModel(online, 'openai', id))
      expect(row).toEqual(lookupMaintainedModel(restored, 'openai', id))
      expect(row?.modelVersion).toBe(id === 'gpt-6-luna' ? undefined : 'r12')
    }
  })

  it('checks the original legacy v3 digest before dropping unused catalog fields', () => {
    const sourceUrl = 'https://models.dev/api.json'
    const hints = {
      reasoning: true,
      temperature: false,
      limit: { output: 4096 },
      cost: { input: 0.23 },
      reasoning_options: [{ type: 'effort', values: ['high'] }],
    }
    const entries = [['vendor', 'model', 64000, null, ['text'], hints]]
    const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
    const identity = 'models-dev-bundled:' + digest({ sourceUrl, entries }).slice(0, 24)
    const original = { schemaVersion: 3, sourceUrl, identity, loadedAt: 100, validatedAt: 200, entries }
    const raw = { ...original, contentDigest: 'sha256:' + digest(original) }
    const parsed = parseMaintainedModelCatalogCacheRecord(raw, sourceUrl)
    expect(lookupMaintainedModel(parsed.snapshot, 'vendor', 'model')?.hints).toEqual({ reasoning: true, limit: { output: 4096 } })
    const serialized = serializeMaintainedModelCatalogCacheRecord(parsed)
    expect(serialized).not.toMatch(/cost|temperature|reasoning_options/u)
    expect(parseMaintainedModelCatalogCacheRecord(JSON.parse(serialized), sourceUrl).snapshot.identity).toBe(parsed.snapshot.identity)
    hints.cost.input = 123
    expect(() => parseMaintainedModelCatalogCacheRecord(raw, sourceUrl)).toThrow(/identity|digest/u)
  })

  it('round-trips the bounded compact snapshot format, modality-only records, and ordinal ordering', () => {
    const record = cacheRecord(1_000_000)
    const parsed = parseMaintainedModelCatalogCacheRecord(
      JSON.parse(serializeMaintainedModelCatalogCacheRecord(record)) as unknown,
      'https://models.dev/api.json',
    )

    expect(parsed.validatedAt).toBe(200)
    expect(parsed.snapshot).toMatchObject({
      sourceUrl: 'https://models.dev/api.json',
      identity: 'models-dev:test-1000000',
      loadedAt: 100,
      etag: '"catalog-v1"',
    })
    expect(lookupMaintainedModelContextWindow(parsed.snapshot, 'deepseek', 'exact-model')).toMatchObject({
      contextWindow: 1_000_000,
      modelVersion: '2026-08-25',
      inputModalities: ['image', 'text'],
    })

    const modalityOnly = {
      snapshot: createMaintainedModelCatalogSnapshot([{
        providerId: 'deepseek',
        modelId: 'vision-without-limit',
        inputModalities: ['text', 'image'],
      }], { sourceUrl: 'https://models.dev/api.json', identity: 'models-dev:modality-only', loadedAt: 100 }),
      validatedAt: 200,
    }
    const serializedModality = serializeMaintainedModelCatalogCacheRecord(modalityOnly)
    expect(JSON.parse(serializedModality).entries).toEqual([['deepseek', 'vision-without-limit', null, null, ['image', 'text']]])
    const parsedModality = parseMaintainedModelCatalogCacheRecord(JSON.parse(serializedModality) as unknown, 'https://models.dev/api.json')
    expect(lookupMaintainedModelContextWindow(parsedModality.snapshot, 'deepseek', 'vision-without-limit')).toBeUndefined()
    expect(lookupMaintainedModel(parsedModality.snapshot, 'deepseek', 'vision-without-limit')).toMatchObject({ inputModalities: ['image', 'text'] })

    const ordered = JSON.parse(serializeMaintainedModelCatalogCacheRecord({
      snapshot: createMaintainedModelCatalogSnapshot([
        { providerId: 'moonshotai', modelId: 'kimi-model', contextWindow: 32_000 },
        { providerId: 'moonshotai', modelId: 'Kimi-model', contextWindow: 32_000 },
      ], { sourceUrl: 'https://models.dev/api.json', identity: 'models-dev:ordinal-test', loadedAt: 100 }),
      validatedAt: 200,
    })) as { entries: Array<[string, string, number]> }
    expect(ordered.entries.map((entry) => entry[1])).toEqual(['Kimi-model', 'kimi-model'])
  })

  it('rejects mismatched catalog sources and tampered content digests', () => {
    const serialized = serializeMaintainedModelCatalogCacheRecord(cacheRecord(32_000))
    expect(() => parseMaintainedModelCatalogCacheRecord(
      JSON.parse(serialized) as unknown,
      'https://catalog.example/api.json',
    )).toThrow(/source does not match/)

    const document = JSON.parse(serialized) as { entries: Array<[string, string, number]> }
    document.entries[0][2] = 1_000_000
    expect(() => parseMaintainedModelCatalogCacheRecord(document, 'https://models.dev/api.json'))
      .toThrow(/content digest does not match/)
  })

  it('atomically replaces a last-good file, migrates v1 without deleting legacy data, and fails closed on corrupt bytes', () => {
    const baseDirectory = testRoot()
    const cacheDirectory = path.join(baseDirectory, '.config')
    const storage = new FileMaintainedModelCatalogStorage(baseDirectory)

    storage.save(cacheRecord(32_000, 100, 200))
    storage.save(cacheRecord(1_000_000, 300, 400))

    const loaded = storage.load()
    expect(loaded?.validatedAt).toBe(400)
    expect(lookupMaintainedModelContextWindow(loaded?.snapshot, 'deepseek', 'exact-model')?.contextWindow).toBe(1_000_000)
    expect(readdirSync(cacheDirectory)).toEqual([MAINTAINED_MODEL_CATALOG_CACHE_FILENAME])

    writeFileSync(path.join(cacheDirectory, MAINTAINED_MODEL_CATALOG_CACHE_FILENAME), '{"schemaVersion":', 'utf8')
    expect(() => storage.load()).toThrow()

    const legacyBase = testRoot()
    const legacyDir = path.join(legacyBase, '.config')
    mkdirSync(legacyDir, { recursive: true })
    const legacyPath = path.join(legacyDir, MAINTAINED_MODEL_CATALOG_LEGACY_CACHE_FILENAME)
    const semantic = {
      schemaVersion: 1,
      sourceUrl: 'https://models.dev/api.json',
      identity: 'models-dev:legacy-test',
      loadedAt: 100,
      validatedAt: 200,
      entries: [['deepseek', 'legacy-model', 64_000]],
    }
    writeFileSync(legacyPath, JSON.stringify({
      ...semantic,
      contentDigest: `sha256:${createHash('sha256').update(JSON.stringify(semantic)).digest('hex')}`,
    }), 'utf8')

    const legacyStorage = new FileMaintainedModelCatalogStorage(legacyBase)
    const legacy = legacyStorage.load()
    expect(lookupMaintainedModelContextWindow(legacy?.snapshot, 'deepseek', 'legacy-model')).toMatchObject({ contextWindow: 64_000 })
    legacyStorage.save(legacy!)
    expect(readdirSync(legacyDir).sort()).toEqual([
      MAINTAINED_MODEL_CATALOG_LEGACY_CACHE_FILENAME,
      MAINTAINED_MODEL_CATALOG_CACHE_FILENAME,
    ].sort())
    expect(legacyStorage.load()?.snapshot.entries.get('deepseek\0legacy-model')?.inputModalities).toBeUndefined()
  })

  it('shares one Main process catalog, uses Electron net.fetch, retains bundled offline snapshot, and persists online refreshes', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      deepseek: { models: { 'future-vision': { modalities: { input: ['text', 'image'] } } } },
    }), { status: 200 }))
    const catalog = createMainMaintainedModelCatalog({ fetchImpl, storage: null, onError: vi.fn() })
    replaceMainMaintainedModelCatalogForTest(catalog)

    expect(getMainMaintainedModelCatalog()).toBe(catalog)
    expect(peekMainMaintainedModelCatalog()).toBe(catalog.peek())
    expect(refreshMainMaintainedModelCatalogInBackground()).toBeUndefined()
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(lookupMaintainedModel(catalog.peek(), 'deepseek', 'future-vision')?.inputModalities).toEqual(['image', 'text']))

    electronNetFetch.mockResolvedValue(new Response(JSON.stringify({
      openai: { id: 'openai', models: { 'test-model': { id: 'test-model', limit: { context: 32_000 } } } },
    }), { status: 200 }))
    const netClient = createMainMaintainedModelCatalog({ storage: null, onError: vi.fn() })
    await netClient.get()
    expect(electronNetFetch).toHaveBeenCalledOnce()
    expect(electronNetFetch.mock.calls[0][0]).toBe('https://models.dev/api.json')

    const offlineFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'))
    const offlineClient = createMainMaintainedModelCatalog({ fetchImpl: offlineFetch, storage: null, onError: vi.fn() })
    const bundled = offlineClient.peek()
    expect(bundled?.entries.size).toBeGreaterThan(1_000)
    expect(lookupMaintainedModelContextWindow(bundled, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ contextWindow: 1_048_576 })
    expect(await offlineClient.get()).toBe(bundled)
    expect(offlineFetch).toHaveBeenCalledOnce()

    const baseDirectory = testRoot('hbs-main-model-catalog-')
    const body = JSON.stringify({
      deepseek: { id: 'deepseek', models: { 'online-only-model': { id: 'online-only-model', last_updated: '2026-08-25', limit: { context: 128_000 } } } },
    })
    const first = createMainMaintainedModelCatalog({
      cacheBaseDirectory: baseDirectory,
      fetchImpl: vi.fn<typeof fetch>(async () => new Response(body, { status: 200, headers: { etag: '"online-v1"' } })),
      onError: vi.fn(),
    })
    await first.get()

    const secondFetch = vi.fn<typeof fetch>()
    const second = createMainMaintainedModelCatalog({ cacheBaseDirectory: baseDirectory, fetchImpl: secondFetch, onError: vi.fn() })
    expect(lookupMaintainedModelContextWindow(second.peek(), 'deepseek', 'online-only-model')).toMatchObject({ contextWindow: 128_000, hints: { last_updated: '2026-08-25' } })
    expect(resolveMaintainedModelCatalogCachePath(baseDirectory)).toBe(path.join(baseDirectory, '.config', 'maintained-model-catalog.v3.json'))
    expect(secondFetch).not.toHaveBeenCalled()
  })
})

describe('Codex catalog version discovery', () => {
  const roots: string[] = []
  function cachePath() {
    const root = path.resolve('.tmp/test-artifacts/codex-catalog-version')
    mkdirSync(root, { recursive: true })
    const directory = mkdtempSync(path.join(root, 'run-'))
    roots.push(directory)
    return path.join(directory, 'version.json')
  }

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  const release = (version: string, etag = 'release-1') =>
    new Response(JSON.stringify({ tag_name: `rust-v${version}`, draft: false, prerelease: false }), { headers: { etag } })

  it('shares anonymous release discovery across accounts and promotes only a working catalog version', async () => {
    let done!: (response: Response) => void
    const request = vi.fn<typeof fetch>(() => new Promise(resolve => { done = resolve }))
    const file = cachePath()
    const resolver = new CodexCatalogVersionResolver({ fetch: request, cachePath: file, now: () => 100 })
    const first = resolver.resolve({ force: true })
    const second = resolver.resolve({ force: true })
    expect(request).toHaveBeenCalledOnce()
    done(release('0.200.0'))
    expect(await first).toEqual({ candidateVersion: '0.200.0', fallbackVersion: OPENAI_CODEX_CATALOG_COMPATIBILITY_VERSION })
    expect(await second).toEqual(await first)
    const [url, init] = request.mock.calls[0]
    expect(url).toBe('https://api.github.com/repos/openai/codex/releases/latest')
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' })
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('successfulVersion')
    resolver.recordSuccess('0.200.0')
    resolver.recordSuccess('0.160.0')
    expect(JSON.parse(readFileSync(file, 'utf8')).successfulVersion).toBe('0.200.0')
  })

  it('checks daily, honors manual refresh and revalidates the cached release with ETag', async () => {
    let now = 100
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(release('0.200.0'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(release('0.201.0', 'release-2'))
    const resolver = new CodexCatalogVersionResolver({ fetch: request, now: () => now })
    await resolver.resolve()
    now += 24 * 60 * 60 * 1000 - 1
    await resolver.resolve()
    expect(request).toHaveBeenCalledOnce()
    now += 1
    expect((await resolver.resolve()).candidateVersion).toBe('0.200.0')
    expect(new Headers(request.mock.calls[1][1]?.headers).get('if-none-match')).toBe('release-1')
    expect((await resolver.resolve({ force: true })).candidateVersion).toBe('0.201.0')
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('restores the last successful version when release discovery fails after restart', async () => {
    const file = cachePath()
    const first = new CodexCatalogVersionResolver({ fetch: vi.fn<typeof fetch>().mockResolvedValue(release('0.201.0')), cachePath: file, now: () => 100 })
    await first.resolve()
    first.recordSuccess('0.200.0')
    const onError = vi.fn()
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'))
    let now = 100 + 24 * 60 * 60 * 1000
    const restarted = new CodexCatalogVersionResolver({ fetch: request, cachePath: file, now: () => now, onError })
    expect(await restarted.resolve()).toEqual({ candidateVersion: '0.200.0', fallbackVersion: '0.200.0' })
    now += 6 * 60 * 60 * 1000
    await restarted.resolve()
    expect(request).toHaveBeenCalledOnce()
    await restarted.resolve({ force: true })
    expect(request).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenCalled()
    expect(JSON.parse(readFileSync(file, 'utf8')).successfulVersion).toBe('0.200.0')
  })

  it.each([
    { tag_name: 'rust-v0.201.0-beta.1', draft: false, prerelease: true },
    { tag_name: 'rust-v0.201.0', draft: true, prerelease: false },
    { tag_name: 'not-a-version', draft: false, prerelease: false },
    { message: 'rate limited' },
  ])('keeps a working version for an invalid or nonstable release: %j', async (body) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body)))
    const resolver = new CodexCatalogVersionResolver({ fetch: request, onError: vi.fn() })
    resolver.recordSuccess('0.200.0')
    expect(await resolver.resolve()).toEqual({ candidateVersion: '0.200.0', fallbackVersion: '0.200.0' })
  })

  it('does not downgrade a working version when release metadata is older', async () => {
    const resolver = new CodexCatalogVersionResolver({ fetch: vi.fn<typeof fetch>().mockResolvedValue(release('0.199.0')) })
    resolver.recordSuccess('0.200.0')
    expect(await resolver.resolve()).toEqual({ candidateVersion: '0.200.0', fallbackVersion: '0.200.0' })
  })

  it.each([{ version: 2, futureField: true }, { version: 1, successfulVersion: '0.200.0', futureField: true }])('preserves an unknown future cache: %j', async (future) => {
    const file = cachePath()
    writeFileSync(file, JSON.stringify(future))
    const resolver = new CodexCatalogVersionResolver({ cachePath: file, fetch: vi.fn<typeof fetch>().mockResolvedValue(release('0.201.0')), onError: vi.fn() })
    expect((await resolver.resolve()).candidateVersion).toBe('0.201.0')
    resolver.recordSuccess('0.201.0')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(future)
  })
})
