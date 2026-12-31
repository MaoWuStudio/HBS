import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronNetFetch = vi.hoisted(() => vi.fn<typeof fetch>())

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  net: { fetch: (...args: Parameters<typeof fetch>) => electronNetFetch(...args) },
}).electronMock)
import type { ContextWindowOverride } from '@shared/providers/contextWindowOverrides'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS, type ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import { normalizeAndHydrateProviderConfigs } from '../../config/provider-api-key-config'
import {
  clearMainContextCapabilitySnapshotForTest,
  replaceMainContextCapabilitySnapshot,
  resolveMainArkWebSearch,
  resolveMainCodexReasoningEffortUpdates,
} from '../capabilities/main-context-capability-registry'
import { resolveMainDispatchContextWindowCapability } from '../capabilities/main-context-capability-resolution'
import { clearContextWindowOverflowObservationsForTest } from '../capabilities/context-window-overflow-observation-store'
import { governModelExecution } from '../capabilities/model-execution-policy'
import * as modelObservations from '../capabilities/model-observations'
import { withOverflowLimit } from '../protocol/provider-overflow-evidence'
import { collectModelEvents, createTestHarnessModelRequest } from '../test-support'
import { CodexCatalogVersionResolver } from './codex-catalog-version'
import { ModelFetcher } from './model-fetcher'
import { providerAdmission } from './model-admission'
import {
  ProviderModelCatalogService,
  installProviderModelCatalogService,
  type ProviderModelCatalogSource,
} from './provider-model-catalog'
import { buildProviderModelSources } from './provider-model-catalog-sources'
import { FileProviderModelCatalogStorage } from './provider-model-catalog-storage'

describe('saved provider catalog owner', () => {
  const roots: string[] = []
  function storage() {
    const base = path.resolve('.tmp/test-artifacts/provider-model-catalog')
    mkdirSync(base, { recursive: true })
    const directory = mkdtempSync(path.join(base, 'run-'))
    roots.push(directory)
    return { directory, storage: new FileProviderModelCatalogStorage(directory) }
  }

  afterEach(() => {
    clearMainContextCapabilitySnapshotForTest()
    for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  const model = (id: string) => ({ id, displayName: id, provider: 'openai', supportsThinking: false })
  const source = (apiKey = 'secret-a', baseUrl = 'https://one.test/v1'): ProviderModelCatalogSource => ({ config: { apiKey, baseUrl } })
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => { resolve = done })
    return { promise, resolve }
  }

  it('keeps only the preset line after removal, across refreshes and restarts, scoped to the original credential', async ({ onTestFinished }) => {
    const disk = storage()
    const settings = { apiKey: 'a', modelPolicy: { selection: { preset: 'current' as const } } }
    const preset = 'gpt-realtime-2.1'
    const prior = { ...model(preset), productLine: 'conversational', modelVersion: '2.1' }
    const successor = { ...model('sonata'), productLine: 'conversational', modelVersion: '3', declaredOperations: { live: true } }
    let models: ProviderCatalogModel[] = [prior, successor, model('gpt-transcribe')]
    const create = () => new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => models })
    const catalog = create()
    const release = installProviderModelCatalogService(catalog)
    onTestFinished(release)
    const sources = buildProviderModelSources('openai', settings)
    const refresh = () => catalog.read('openai', sources, { force: true })
    const selected = () => providerAdmission('openai', settings).resolve('live', preset)
    await refresh()
    expect(selected()).toBe('sonata')
    models = models.slice(1)
    await refresh()
    expect(selected()).toBe('sonata')
    const snapshot = await refresh()
    expect(snapshot.models.find(item => item.id === preset)).toMatchObject({ availability: 'removed', capabilities: [] })
    expect(snapshot.enabledModelIds).not.toContain(preset)
    expect(providerAdmission('openai', settings).decide(preset, 'live').available).toBe(false)

    const reopened = create()
    onTestFinished(installProviderModelCatalogService(reopened))
    expect(selected()).toBe('sonata')
    const other = { ...settings, apiKey: 'b' }
    await reopened.read('openai', buildProviderModelSources('openai', other), { force: true })
    expect(providerAdmission('openai', other).resolve('live', preset)).not.toBe('sonata')
    models = [{ ...prior, productLine: 'different' }, ...models]
    await reopened.read('openai', sources, { force: true })
    expect(selected()).toBe(preset)
  })

  it('persists operation evidence and removes disputed capabilities across credentials', async () => {
    const disk = storage()
    const sources = ['a', 'b'].map(id => ({ config: { apiKey: id, includeModalities: true } }))
    const create = () => new ProviderModelCatalogService({
      storage: disk.storage,
      fetchModels: async (_, config) => [{ ...model('sonata'), productLine: 'gpt-realtime', modelVersion: '3.0',
        declaredOperations: { live: true, tts: config.apiKey === 'a' } }],
    })
    await create().read('openai', sources, { force: true })
    const reopened = create()
    const cached = (pool: typeof sources) => reopened.snapshot('openai', pool).models.find(item => item.id === 'sonata')
    expect(cached(sources.slice(0, 1))?.capabilities).toEqual(expect.arrayContaining(['live', 'tts']))
    expect(cached(sources)).toMatchObject({ productLine: 'gpt-realtime', modelVersion: '3.0', capabilities: ['live'] })
    expect(cached(sources)?.declaredOperations).toBeUndefined()
  })

  it('excludes retiring Kimi IDs from official automatic selection but keeps saved choices', async () => {
    const old = ['kimi-k2.6', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed']
    const owner = new ProviderModelCatalogService({
      storage: storage().storage,
      fetchModels: async () => [...old, 'kimi-k3'].map(id => ({ ...model(id), provider: 'moonshotai' })),
    })
    const saved: ProviderModelCatalogSource = { config: { apiKey: 'fixture' }, defaultModel: old[0],
      modelPolicy: { selection: { preset: 'current', pinned: [old[1]!] } } }
    const snapshot = await owner.read('moonshotai', [saved], { force: true })
    expect(snapshot.enabledModelIds).toEqual([old[0], old[1], 'kimi-k3'])
    for (const id of old) expect(snapshot.models.find(row => row.id === id)).toMatchObject({ lifecycle: 'deprecated', availability: 'current' })
    expect(snapshot.models.every(row => !row.shutdownDate)).toBe(true)
    const relay = await owner.read('moonshotai', [source()], { draft: true })
    expect(relay.models.some(row => row.lifecycle === 'deprecated')).toBe(false)
  })

  it('keeps saved Kimi Code IDs until the Beijing 20:00 cutoff even if the cached catalog omits them', async () => {
    const old = ['kimi-for-coding', 'kimi-for-coding-highspeed']
    let now = Date.parse('2027-01-12T11:59:59.999Z')
    const owner = new ProviderModelCatalogService({
      storage: storage().storage, now: () => now,
      fetchModels: async provider => [old[0]!, 'k3.2-flash'].map(id => ({ ...model(id), provider })),
    })
    const saved = { config: { apiKey: 'fixture' }, defaultModel: old[0], modelAllowlist: [old[1]!] }
    const before = await owner.read('kimi_code', [saved], { force: true })
    for (const id of old) expect(before.models.find(m => m.id === id)).toMatchObject({
      lifecycle: 'deprecated', shutdownDate: '2027-01-12', availability: 'current',
    })
    now++
    const after = owner.snapshot('kimi_code', [saved])
    for (const id of old) expect(after.models.find(m => m.id === id)).toMatchObject({
      lifecycle: 'retired', availability: 'removed', capabilities: [],
    })
    expect(owner.sourceModel('kimi_code', saved, old[0]!)).toBeUndefined()
    expect(after.models.find(m => m.id === 'k3.2-flash')?.availability).toBe('current')
    expect(saved.defaultModel).toBe('kimi-for-coding')
    for (const other of [await owner.read('kimi_code', [source()], { draft: true }),
      await owner.read('moonshotai', [saved], { draft: true })]) {
      expect(other.models.some(m => m.shutdownDate)).toBe(false)
    }
  })

  it('retires only the three direct TokenHub IDs at Beijing midnight, including cached and manually saved models', async () => {
    const old = ['kimi-k2.6', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed']
    let now = Date.parse('2027-01-06T15:59:59.999Z')
    const owner = new ProviderModelCatalogService({
      storage: storage().storage, now: () => now,
      fetchModels: async provider => [...old, 'kimi-k3', 'kimi-k2.7', 'hy4'].map(id => ({ ...model(id), provider })),
    })
    const direct = source('fixture', 'https://tokenhub.tencentmaas.com/v1/')
    const saved: ProviderModelCatalogSource = { config: { apiKey: 'fixture' }, defaultModel: old[0],
      modelAllowlist: [old[1]!], modelPolicy: { selection: { preset: 'current', pinned: [old[2]!] } } }
    const before = await owner.read('custom', [direct], { force: true })
    for (const id of old) {
      expect(before.models.find(row => row.id === id)).toMatchObject({ lifecycle: 'deprecated', shutdownDate: '2027-01-07', availability: 'current' })
      expect(owner.snapshot('tencent_hunyuan', [saved]).models.find(row => row.id === id)).toMatchObject({ lifecycle: 'deprecated' })
    }
    now++
    for (const snapshot of [owner.snapshot('custom', [direct]), owner.snapshot('tencent_hunyuan', [saved])]) {
      for (const id of old) expect(snapshot.models.find(row => row.id === id)).toMatchObject({
        lifecycle: 'retired', shutdownDate: '2027-01-07', availability: 'removed', capabilities: [],
      })
    }
    expect(owner.sourceModel('custom', direct, old[0]!)).toBeUndefined()
    expect(owner.snapshot('custom', [direct]).models.filter(row => row.availability === 'current').map(row => row.id).sort())
      .toEqual(['hy4', 'kimi-k2.7', 'kimi-k3'])
    for (const input of [source(), source('fixture', 'https://tokenhub.tencentmaas.com.evil.test/v1'),
      { config: { ...direct.config, adapterIdentity: 'adapter' } }]) {
      const other = await owner.read('custom', [input], { draft: true })
      expect(other.models.every(row => !row.shutdownDate && !row.lifecycle)).toBe(true)
    }
  })

  it('marks cached and pinned Meta Contributor IDs as removed only on the official endpoint', async () => {
    const ids = ['muse-spark-1.2-contributor', 'muse-spark-1.3-contributor']
    const opts = {
      storage: storage().storage,
      fetchModels: async () => [ids[0]!, 'muse-spark-1.3'].map(id => ({ ...model(id), provider: 'meta_muse' })),
    }
    const owner = new ProviderModelCatalogService(opts)
    const saved = [{ config: { apiKey: 'fixture' }, modelAllowlist: ids, defaultModel: ids[1]! }]
    await owner.read('meta_muse', saved, { force: true })
    const cached = new ProviderModelCatalogService(opts).snapshot('meta_muse', saved)
    expect(owner.sourceModel('meta_muse', saved[0]!, ids[0]!)).toBeUndefined()
    expect(cached.enabledModelIds).toEqual(ids)
    for (const id of ids) {
      expect(cached.models.find(row => row.id === id)).toMatchObject({ availability: 'removed', capabilities: [] })
    }
    expect(cached.models.find(row => row.id === 'muse-spark-1.3')?.availability).toBe('current')
    const relay = await owner.read('meta_muse', [source('fixture')], { draft: true })
    expect(relay.models.find(row => row.id === ids[0])?.availability).toBe('current')
  })

  it('uses Claude lifecycle rather than elapsed retirement dates and keeps explicit selections on disk', async () => {
    const disk = storage()
    const opts = {
      storage: disk.storage,
      now: () => Date.parse('2028-03-02T00:00:00Z'),
      fetchModels: async () => [
        { ...model('available'), provider: 'anthropic', lifecycle: 'active' as const },
        {
          ...model('postponed'),
          provider: 'anthropic',
          lifecycle: 'deprecated' as const,
          shutdownDate: '2027-01-01',
          anthropicTools: { webSearch: false, asyncTools: true },
          reasoningCapability: {
            source: 'provider_metadata' as const,
            supportedTiers: ['low' as const],
            anthropicOffMode: 'between_tools' as const,
            anthropicThinkingType: 'adaptive' as const,
          },
        },
        { ...model('no-date'), provider: 'anthropic', lifecycle: 'deprecated' as const },
        { ...model('gone'), provider: 'anthropic', lifecycle: 'retired' as const },
      ],
    }
    const sources = [{ config: { baseUrl: 'https://api.anthropic.com', apiKey: 'fixture' }, modelPolicy: { autoInclude: { capabilities: ['chat' as const] } } }]
    const owner = new ProviderModelCatalogService(opts)
    const fresh = await owner.read('anthropic', sources, { force: true })
    expect(fresh.enabledModelIds).toEqual(['available'])
    expect(fresh.newModelIds).toEqual([])
    const saved = [{ ...sources[0], modelAllowlist: ['postponed', 'no-date', 'gone'] }]
    const cached = new ProviderModelCatalogService(opts).snapshot('anthropic', saved)
    expect(cached.enabledModelIds).toEqual(saved[0].modelAllowlist)
    expect(cached.models).toMatchObject([
      { lifecycle: 'active' },
      {
        availability: 'current',
        lifecycle: 'deprecated',
        capabilities: ['chat'],
        shutdownDate: '2027-01-01',
        anthropicTools: { webSearch: false, asyncTools: true },
        reasoningCapability: { anthropicOffMode: 'between_tools' },
      },
      { availability: 'current', lifecycle: 'deprecated' },
      { availability: 'removed', capabilities: [], lifecycle: 'retired' },
    ])
    const relay = await owner.read('anthropic', [{ config: { baseUrl: 'https://relay.example' } }], { draft: true })
    expect(relay.models.every(m => !m.shutdownDate && !m.lifecycle && !m.anthropicTools && m.availability === 'current')).toBe(true)
  })

  it('intersects Grok efforts and preserves the off constraint across credential order and disk reads', async () => {
    const disk = storage()
    const id = 'grok-4.7'
    const owner = new ProviderModelCatalogService({
      storage: disk.storage,
      fetchModels: async (_, config) => [{
        ...model(id),
        provider: 'xai',
        supportsThinking: true,
        reasoningCapability: {
          source: 'provider_metadata',
          xaiAllowsOff: config.apiKey === 'a',
          supportedTiers: config.apiKey === 'a' ? ['low', 'mid'] : ['mid', 'high'],
        },
      }],
    })
    const keys = ['a', 'b'].map(apiKey => ({ config: { apiKey } }))
    for (const sources of [keys, [...keys].reverse()]) {
      await owner.read('xai', sources, { force: true })
      const cached = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [] })
      expect(cached.snapshot('xai', sources).models[0]).toMatchObject({
        supportsThinking: true,
        reasoningCapability: { supportedTiers: ['mid'], xaiAllowsOff: false },
      })
      expect(cached.snapshot('xai', [keys[0]!]).models[0]?.reasoningCapability?.xaiAllowsOff).toBe(true)
    }
  })

  it.each([
    ['google', 'gemini-4-hydrogen'], ['volcengine', 'doubao-seed-2-1-pro-260915'],
  ])('preserves %s no-thinking evidence in either credential order and across cache reads', async (provider, id) => {
    const disk = storage()
    const owner = new ProviderModelCatalogService({
      storage: disk.storage,
      fetchModels: async (_, config) => [{
        ...model(id),
        provider,
        supportsThinking: config.apiKey === 'on',
        declaredThinking: config.apiKey === 'on',
        ...(config.apiKey === 'off' && { reasoningCapability: { source: 'provider_metadata', supportedTiers: [], supportsReasoningSummary: false } }),
      }],
    })
    const keys = ['on', 'off'].map(apiKey => ({ config: { apiKey } }))
    const read = (rows: readonly { id: string }[]) => rows.find(row => row.id === id)
    for (const sources of [keys, [...keys].reverse()]) {
      await owner.read(provider, sources, { force: true })
      const cached = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [] })
      expect(read(cached.snapshot(provider, sources).models)).toMatchObject({
        supportsThinking: false,
        declaredThinking: false,
        reasoningCapability: { supportedTiers: [] },
      })
    }
    expect(read(owner.snapshot(provider, [keys[0]!]).models)).toMatchObject({ supportsThinking: true })
  })

  it('keeps Ark search declarations on the matching endpoint and credential pool', async () => {
    const disk = storage()
    const owner = new ProviderModelCatalogService({
      storage: disk.storage,
      fetchModels: async (_, config) => config.apiKey === 'absent' ? [] : [{
        ...model('new-seed'),
        provider: 'volcengine',
        ...(config.apiKey !== 'unknown' && { arkWebSearch: config.apiKey === 'yes' }),
      }],
    })
    const read = async (...keys: string[]) => {
      const sources = keys.map(apiKey => ({ config: { apiKey } }))
      await owner.read('volcengine', sources, { force: true })
      const fetcher = new ModelFetcher({ maintainedCatalog: null })
      const cached = new ProviderModelCatalogService({
        storage: disk.storage,
        fetchModels: async () => [],
        projectModels: (provider, config, models) => fetcher.projectProviderCatalog(provider, config, models),
      })
      const { models } = cached.snapshot('volcengine', sources)
      replaceMainContextCapabilitySnapshot({ 'api:volcengine': models })
      expect(resolveMainArkWebSearch('new-seed', 'https://relay.example/api/v3')).toBeUndefined()
      expect(resolveMainArkWebSearch('new-seed')).toBe(models[0]!.arkWebSearch)
      return models[0]!.arkWebSearch
    }
    expect(await read('yes')).toBe(true)
    expect(await read('yes', 'no')).toBe(false)
    expect(await read('no', 'absent')).toBe(false)
    expect(await read('yes', 'unknown')).toBeUndefined()
    expect(await read('absent', 'yes')).toBeUndefined()
    expect((await owner.read('volcengine', [{ config: { apiKey: 'yes', baseUrl: 'https://relay.example/v1' } }], { force: true })).models[0]!.arkWebSearch).toBeUndefined()
  })

  it('combines Claude evidence per credential without granting async tools to an unknown peer', async () => {
    const owner = new ProviderModelCatalogService({
      fetchModels: async (_, config) => config.apiKey === 'absent' ? [] : [{
        ...model('claude-same'),
        provider: 'anthropic',
        ...(config.apiKey === 'first' && { anthropicTools: { webSearch: true, asyncTools: true } }),
        ...(config.apiKey === 'second' && { anthropicTools: { webSearch: false, asyncTools: true } }),
      }],
    })
    const read = (...keys: string[]) => owner.read('anthropic', keys.map(apiKey => ({ config: { apiKey } })), { force: true })
    expect((await read('first', 'second')).models[0]?.anthropicTools).toEqual({ webSearch: false, asyncTools: true })
    expect((await read('first', 'unknown')).models[0]?.anthropicTools?.asyncTools).toBeUndefined()
    expect((await read('unknown', 'second')).models[0]?.anthropicTools?.webSearch).toBe(false)
    for (const keys of [['first', 'absent'], ['absent', 'first']]) {
      const row = (await read(...keys)).models[0]!
      expect(row.anthropicTools?.asyncTools).toBeUndefined()
      expect(row.anthropicTools?.webSearch).toBeUndefined()
    }
    expect((await read('second', 'absent')).models[0]?.anthropicTools?.webSearch).toBe(false)
    const preview = await owner.read('anthropic', ['first', 'absent'].map(apiKey => ({ config: { apiKey } })), { draft: true })
    expect(preview.models[0]?.anthropicTools?.asyncTools).toBeUndefined()
    expect((await read('first')).models[0]?.anthropicTools?.asyncTools).toBe(true)
  })

  it('projects official shutdowns from live, cached and draft catalogs without changing saved IDs', async () => {
    const disk = storage()
    let now = Date.parse('2026-12-15T00:00:00Z')
    const fetchModels = async () => [
      model('gpt-4o'), model('gpt-5.5'), model('gpt-5-search-api'),
      { ...model('gpt-4.1'), shutdownDate: null },
      { ...model('new-id'), shutdownDate: '2026-12-16' },
      { ...model('gpt-5.1'), shutdownDate: '2028-05-01' },
    ]
    const create = () => new ProviderModelCatalogService({ fetchModels, storage: disk.storage, now: () => now })
    const sources = [{ config: { apiKey: 'fixture' }, modelPolicy: { autoInclude: { families: ['gpt-', 'new'] } } }]
    const owner = create()
    const fresh = await owner.read('openai', sources, { force: true })
    expect(fresh.enabledModelIds).toEqual(['gpt-4o', 'gpt-5.5', 'gpt-5-search-api', 'gpt-4.1'])
    expect(fresh.models.find(row => row.id === 'gpt-4o')?.shutdownDate).toBeUndefined()
    expect(fresh.models.find(row => row.id === 'gpt-5.1')?.shutdownDate).toBe('2028-05-01')
    expect(fresh.newModelIds).not.toContain('new-id')
    const saved = [{ ...sources[0], modelAllowlist: ['new-id', 'gpt-4o', 'manual'] }]
    expect(owner.snapshot('openai', saved).enabledModelIds).toEqual(saved[0].modelAllowlist)
    now = Date.parse('2026-12-16T00:00:00Z')
    const cached = create().snapshot('openai', saved)
    expect(cached.enabledModelIds).toEqual(saved[0].modelAllowlist)
    expect(cached.models.find(row => row.id === 'new-id')).toMatchObject({ availability: 'removed', capabilities: [], shutdownDate: '2026-12-16' })
    expect(cached.models.find(row => row.id === 'gpt-4.1')?.shutdownDate).toBeNull()
    expect(cached.models.find(row => row.id === 'gpt-4o')?.shutdownDate).toBeUndefined()
    const draft = await owner.read('openai', sources, { draft: true })
    expect(draft.models.find(m => m.id === 'new-id')?.availability).toBe('removed')
    const relay = await owner.read('openai', [{ config: { baseUrl: 'https://relay.example/v1' } }], { draft: true })
    expect(relay.models.every(m => !m.shutdownDate && m.availability === 'current')).toBe(true)
  })

  it('uses the latest successful OpenAI list, preserving selections across failures, removal, return, and cleared shutdown dates', async () => {
    const now = () => Date.parse('2027-01-15T00:00:00Z')
    const fetchModels = vi.fn<() => Promise<Array<ReturnType<typeof model> & { shutdownDate?: string | null }>>>(async () => [model('gpt-4o')])
    const owner = new ProviderModelCatalogService({ now, fetchModels })
    const selectedSource = { config: { apiKey: 'fixture' }, modelAllowlist: ['gpt-4o', 'manual'] }
    const read = () => owner.read('openai', [selectedSource], { force: true })
    const first = await read()
    expect(first.models).toMatchObject([{ id: 'gpt-4o', availability: 'current', capabilities: ['chat'] }])
    expect(first.models[0]?.shutdownDate).toBeUndefined()

    fetchModels.mockRejectedValueOnce(new Error('offline'))
    const offline = await read()
    expect(offline.status).toBe('stale')
    expect(offline.models).toMatchObject([{ id: 'gpt-4o', availability: 'stale', capabilities: ['chat'] }])

    fetchModels.mockResolvedValueOnce([])
    const removed = await read()
    expect(removed.enabledModelIds).toEqual(selectedSource.modelAllowlist)
    expect(removed.models).toMatchObject([{ id: 'gpt-4o', availability: 'removed', capabilities: [] }])
    const returned = await read()
    expect(returned.enabledModelIds).toEqual(selectedSource.modelAllowlist)
    expect(returned.models).toMatchObject([{ id: 'gpt-4o', availability: 'current', capabilities: ['chat'] }])

    fetchModels.mockResolvedValueOnce(['gpt-4o', 'gpt-4.1'].map(id => ({ ...model(id), shutdownDate: '2027-01-14' })))
    expect((await owner.read('openai', [{ config: { apiKey: 'fixture' } }], { force: true })).models.map(item => item.availability)).toEqual(['removed', 'removed'])
    fetchModels.mockResolvedValueOnce([model('gpt-4o'), { ...model('gpt-4.1'), shutdownDate: null }])
    const renewed = await owner.read('openai', [{ config: { apiKey: 'fixture' } }], { force: true })
    expect(renewed.models.map(item => item.availability)).toEqual(['current', 'current'])
    expect(renewed.models.map(item => item.shutdownDate)).toEqual([undefined, null])
  })

  it('retains healthy catalog rows and implicit choices after partial disk corruption', async () => {
    const disk = storage()
    const sources = [{ config: { apiKey: 'fixture-key' } }]
    const fetchModels = vi.fn(async () => [model('healthy'), model('damaged')])
    const create = () => new ProviderModelCatalogService({ storage: disk.storage, fetchModels })
    await create().read('openai', sources, { force: true })
    const file = path.join(disk.directory, readdirSync(disk.directory)[0]!)
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    stored.models[1].displayName = false
    stored.initialModelIds = ['healthy', null, 'damaged']
    const damaged = JSON.stringify(stored)
    writeFileSync(file, damaged)

    const reopened = create()
    fetchModels.mockRejectedValueOnce(new Error('offline'))
    expect(await reopened.read('openai', sources, { force: true })).toMatchObject({
      models: [{ id: 'healthy', catalogDefaultEnabled: true }],
      enabledModelIds: ['healthy'],
      status: 'stale',
      reason: expect.stringContaining('partly unreadable'),
    })
    expect(readFileSync(file, 'utf8')).toBe(damaged)

    fetchModels.mockResolvedValueOnce([model('healthy'), model('refreshed')])
    expect(await reopened.read('openai', sources, { force: true })).toMatchObject({
      models: [{ id: 'healthy' }, { id: 'refreshed' }],
      enabledModelIds: ['healthy'],
      status: 'ready',
    })
    const retained = readdirSync(disk.directory).find(name => name.endsWith('.unreadable'))!
    expect(readFileSync(path.join(disk.directory, retained), 'utf8')).toBe(damaged)
    expect((await create().read('openai', sources)).models.map(entry => entry.id)).toEqual(['healthy', 'refreshed'])
  })

  it.each(['explicit', undefined] as const)('keeps healthy explicitly selected models enabled beside unreadable %s selection entries', async mode => {
    const disk = storage()
    const raw = {
      openai: {
        baseUrl: 'https://fixture.example/v1',
        modelAllowlist: ['selected-model', '', null],
        ...(mode === undefined ? {} : { modelAllowlistMode: mode }),
        apiKeys: [{ id: 'fixture', name: 'Fixture', enabled: true }],
      },
    }
    const before = JSON.stringify(raw)
    const config = normalizeAndHydrateProviderConfigs(raw, { openai: { fixture: 'fixture-key' } }).providers.openai
    const catalog = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [model('selected-model'), model('not-selected')] })
    const sources = buildProviderModelSources('openai', config)
    const first = await catalog.read('openai', sources, { force: true })
    expect(first).toMatchObject({ status: 'ready', selectionMode: 'explicit', enabledModelIds: ['selected-model'] })
    expect(first.models.find(item => item.id === 'selected-model')?.catalogDefaultEnabled).toBe(true)
    expect(first.models.find(item => item.id === 'not-selected')?.catalogDefaultEnabled).toBe(false)
    const reopened = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [model('selected-model'), model('not-selected')] })
    expect(await reopened.read('openai', sources, { force: true })).toMatchObject({ enabledModelIds: ['selected-model'] })
    expect(JSON.stringify(raw)).toBe(before)
  })

  it('keeps a damaged legacy selection empty and preserves known implicit selection mode when allowlist entries are unreadable', async () => {
    const disk = storage()
    const damagedExplicit = normalizeAndHydrateProviderConfigs({
      openai: { modelAllowlist: [null, ''], apiKeys: [{ id: 'fixture', name: 'Fixture', enabled: true }] },
    }, { openai: { fixture: 'fixture-key' } }).providers.openai
    const catalog = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [model('not-selected')] })
    const snapshot = await catalog.read('openai', buildProviderModelSources('openai', damagedExplicit), { force: true })
    expect(snapshot).toMatchObject({ status: 'ready', selectionMode: 'explicit', enabledModelIds: [] })
    expect(snapshot.models.map(entry => entry.id)).toContain('not-selected')
    expect(snapshot.models.every(entry => entry.catalogDefaultEnabled === false)).toBe(true)

    const disk2 = storage()
    const implicitConfig = normalizeAndHydrateProviderConfigs({
      openai: { modelAllowlist: [null, ''], modelAllowlistMode: 'implicit', defaultModel: 'default-model', apiKeys: [{ id: 'fixture', name: 'Fixture', enabled: true }] },
    }, { openai: { fixture: 'fixture-key' } }).providers.openai
    const catalog2 = new ProviderModelCatalogService({ storage: disk2.storage, fetchModels: async () => [model('default-model')] })
    const actual = await catalog2.read('openai', buildProviderModelSources('openai', implicitConfig), { force: true })
    const expected = await catalog2.read('openai', buildProviderModelSources('openai', { ...implicitConfig, modelAllowlist: [] }), { force: true })
    expect(actual.selectionMode).toBe('implicit')
    expect(actual.enabledModelIds).toEqual(expected.enabledModelIds)
    expect(actual.enabledModelIds).toContain('default-model')
  })

  it('does not report verified credentials when M Plan only has a published reference catalog', async () => {
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const service = new ProviderModelCatalogService({
      storage: storage().storage,
      fetchModels: (provider, config) => fetcher.fetchProviderCatalog(provider, config),
    })
    const sources = buildProviderModelSources('minimax_m_plan', {}, { apiKey: 'test-plan-key' })
    expect(sources[0].config.baseUrl).toBe('https://api.minimax.cn/anthropic')
    expect(await service.testConnection('minimax_m_plan', sources)).toMatchObject({ success: false, status: 'not_verified' })
    const snapshot = await service.read('minimax_m_plan', sources, { draft: true })
    expect(snapshot.models.some(row => row.id === 'MiniMax-M4')).toBe(true)
    const settings = { modelPolicy: { selection: { preset: 'current' as const } } }
    const initial = await service.read('minimax_m_plan', buildProviderModelSources('minimax_m_plan', settings, { apiKey: 'test-plan-key' }), { draft: true })
    expect(initial.enabledModelIds).toEqual(['MiniMax-M4'])
    expect(initial.source).toBe('official_reference')
    expect(electronNetFetch).not.toHaveBeenCalled()
  })

  it('refuses pay-as-you-go overrides in subscription connection tests before network I/O', () => {
    for (const draft of [{ apiKey: 'fixture' }, { keyId: 'saved' }]) {
      const sources = buildProviderModelSources('qwen_token_plan', {}, { ...draft, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' })
      expect(sources[0].error).toBe('provider_endpoint_invalid')
      expect(sources[0].config.apiKey).toBeUndefined()
    }
  })

  it('persists official references without claiming that loading them verified a credential', async () => {
    const disk = storage()
    const models = [{
      ...model('MiniMax-M3.1-Flash'),
      provider: 'minimax',
      supportsThinking: true,
      catalogSource: 'official_reference' as const,
      catalogSourceUrl: 'https://platform.minimax.cn/docs/faq/models',
      catalogReviewedAt: '2026-10-31',
      maxOutputTokens: 524288,
    }]
    const create = () => new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => models })
    const service = create()
    const sources = [{ config: { apiKey: 'fixture', baseUrl: 'https://api.minimax.cn/anthropic' }, modelAllowlist: ['saved-private-model'] }]
    const snapshot = await service.read('minimax', sources, { force: true })
    expect(snapshot).toMatchObject({ source: 'official_reference', status: 'ready', enabledModelIds: ['saved-private-model'] })
    expect(await service.testConnection('minimax', sources)).toMatchObject({ success: false, status: 'not_verified' })
    expect((await create().read('minimax', sources)).models[0]).toMatchObject(models[0])
  })

  describe('Vertex AI connection tests', () => {
    const provider = 'google-vertex'
    const defaultModel = 'google/gemini-4-neon'
    const settings = {
      defaultModel, baseUrl: googleVertexBaseUrl('channel'),
      apiKeys: [
        { id: 'account', name: 'Account', apiKey: '{"type":"service_account"}' },
        { id: 'key', name: 'Key', apiKey: 'fixture-cloud-key', baseUrl: googleVertexBaseUrl('key-project') },
      ],
    }
    const fetchModels = vi.fn(async (_provider: string, config: ProviderModelCatalogSource['config']) => [{
      ...model(defaultModel), provider: 'google',
      ...(config.credentialIdentity === 'key' && { catalogSource: 'official_reference' as const }),
    }])
    const catalog = new ProviderModelCatalogService({ fetchModels })

    beforeEach(() => {
      electronNetFetch.mockReset()
      fetchModels.mockReset()
    })

    it.each(['account', 'key'])('checks Cloud keys even when catalog IDs overlap (%s first)', async activeApiKeyId => {
      const sources = buildProviderModelSources(provider, { ...settings, activeApiKeyId })
      electronNetFetch.mockResolvedValueOnce(Response.json({ error: { message: 'Denied' } }, { status: 403 }))
      expect(await catalog.testConnection(provider, sources)).toMatchObject({
        success: false, message: 'Vertex AI countTokens 403: Denied',
      })
      expect(fetchModels).toHaveBeenCalledExactlyOnceWith(provider, expect.objectContaining({ credentialIdentity: 'account' }))
      expect(electronNetFetch).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('/projects/key-project/locations/global/publishers/google/models/gemini-4-neon:countTokens'),
        expect.objectContaining({ method: 'POST' }),
      )
    })

    it('requires both checks to succeed and preserves the individual credential tests', async () => {
      const sources = buildProviderModelSources(provider, settings)
      electronNetFetch.mockImplementation(async () => Response.json({ totalTokens: 1 }))
      expect(await catalog.testConnection(provider, sources)).toMatchObject({ success: true })
      fetchModels.mockRejectedValueOnce(new Error('Catalog denied'))
      expect(await catalog.testConnection(provider, sources)).toMatchObject({ success: false, message: 'Catalog denied' })
      const single = (keyId: string) => catalog.testConnection(provider, buildProviderModelSources(provider, settings, { keyId }))
      expect(await single('account')).toMatchObject({ success: true, modelCount: expect.any(Number) })
      expect(await single('key')).toMatchObject({ success: true, message: expect.stringContaining('CountTokens') })
      expect(electronNetFetch).toHaveBeenCalledTimes(3)
      expect(fetchModels).toHaveBeenCalledTimes(3)
    })

    it('cannot verify the Cloud key without a selected model', async () => {
      const sources = buildProviderModelSources(provider, { ...settings, defaultModel: undefined })
      expect(await catalog.testConnection(provider, sources)).toMatchObject({ success: false, status: 'not_verified' })
      expect(fetchModels).toHaveBeenCalledOnce()
      expect(electronNetFetch).not.toHaveBeenCalled()
    })

    it('does not let CountTokens verify a service account that only listed reference models', async () => {
      fetchModels.mockResolvedValueOnce([{ ...model(defaultModel), provider: 'google', catalogSource: 'official_reference' }])
      electronNetFetch.mockResolvedValueOnce(Response.json({ totalTokens: 1 }))
      expect(await catalog.testConnection(provider, buildProviderModelSources(provider, settings))).toMatchObject({
        success: false, status: 'not_verified', message: expect.stringContaining('reference models'),
      })
    })
  })

  it('uses each eligible Qwen credential snapshot even when the merged directory omits its window', async () => {
    const provider = 'qwen', id = 'qwen-plus'
    const relay = { id: 'relay', name: 'relay', apiKey: 'fixture-a', baseUrl: 'https://relay.example/v1' }
    const official = { id: 'official', name: 'official', apiKey: 'fixture-b', baseUrl: 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' }
    const failed = { ...official, id: 'failed', apiKey: 'fixture-c' }
    const restricted = { ...official, id: 'restricted', apiKey: 'fixture-d' }
    const channel = { apiKeys: [relay, official, failed, restricted], keyRotationMode: 'failover' as const, openaiProtocol: 'auto' as const }
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const fetchModels = vi.fn(async (_: string, config: ProviderModelCatalogSource['config']) => {
      if (config.credentialIdentity === failed.id) throw new Error('offline')
      const total = config.credentialIdentity === relay.id ? 64_000 : config.credentialIdentity === restricted.id ? 100_000 : 1_000_000
      return [{ ...model(id), provider, contextWindow: total * 0.95, advertisedContextWindow: total,
        contextWindowStatus: 'known' as const, contextWindowSource: 'provider_metadata' as const }]
    })
    const catalog = new ProviderModelCatalogService({ fetchModels, projectModels: fetcher.projectProviderCatalog.bind(fetcher) })
    const uninstall = installProviderModelCatalogService(catalog)
    try {
      const snapshot = await catalog.read(provider, buildProviderModelSources(provider, channel), { force: true })
      expect(snapshot.models.find(row => row.id === id)).toMatchObject({ contextWindowStatus: 'unknown' })
      replaceMainContextCapabilitySnapshot({ 'api:qwen': snapshot.models })
      const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model: id })!
      const resolve = (baseUrl: string, apiKeys = channel.apiKeys) => resolveMainDispatchContextWindowCapability({
        executionRoute, modelId: id, canonicalBaseUrl: baseUrl, protocolConfig: { ...channel, apiKeys },
      })
      expect(resolve(relay.baseUrl)).toMatchObject({ tokens: 60_800, baseTokens: 64_000 })
      expect(resolve(official.baseUrl)).toMatchObject({ tokens: 60_800, baseTokens: 1_000_000 })
      expect(resolve(relay.baseUrl, [{ ...relay, apiKey: 'replaced' }, official]).tokens).toBe(800_000)
      expect(resolve(relay.baseUrl, [{ ...relay, apiKey: 'replaced' }, failed]).status).toBe('unknown')
      expect(resolve(official.baseUrl, [official, restricted]).tokens).toBe(80_000)
      expect(resolve(official.baseUrl, [official, { ...restricted, apiKey: 'replaced' }]).tokens).toBe(800_000)
      expect(fetchModels).toHaveBeenCalledTimes(4)
    } finally { uninstall() }
  })

  it('keeps a Qwen overflow bound to the version used by the selected failover credential', async () => {
    const provider = 'qwen', id = 'qwen-plus'
    const official = { id: 'a', name: 'a', apiKey: 'fixture-a', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }
    const relay = { id: 'b', name: 'b', apiKey: 'fixture-b', baseUrl: 'https://relay.example/v1' }
    const channel = { apiKeys: [official, relay], keyRotationMode: 'failover' as const, openaiProtocol: 'auto' as const }
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const catalog = new ProviderModelCatalogService({
      fetchModels: async (_, config) => {
        const primary = config.credentialIdentity === official.id
        const total = primary ? 1_000_000 : 100_000
        return [{ ...model(id), provider, advertisedContextWindow: total, contextWindow: total * 0.95,
          contextWindowStatus: 'known', contextWindowSource: 'provider_metadata', modelVersion: primary ? 'v1' : 'v2' }]
      },
      projectModels: fetcher.projectProviderCatalog.bind(fetcher),
    })
    const uninstall = installProviderModelCatalogService(catalog)
    const observe = vi.spyOn(modelObservations, 'beginModelObservation').mockReturnValue(vi.fn())
    try {
      const snapshot = await catalog.read(provider, buildProviderModelSources(provider, channel), { force: true })
      replaceMainContextCapabilitySnapshot({ 'api:qwen': snapshot.models })
      const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model: id })!
      const budget = (apiKeys = channel.apiKeys) => resolveMainDispatchContextWindowCapability({
        executionRoute, modelId: id, canonicalBaseUrl: official.baseUrl, protocolConfig: { ...channel, apiKeys },
      }).tokens
      expect(budget()).toBe(95_000)
      const failure = withOverflowLimit({ type: 'error', message: 'context limit', retryable: false } as const,
        { status: 400, error: { code: 'context_length_exceeded', max_input_tokens: 10_000, input_tokens: 15_000 } }, 'openai-compatible')
      const lease = governModelExecution({ model: { async *stream() { yield failure } }, release() {} }, {
        provider, model: id, apiKeyEntryId: relay.id, apiKey: relay.apiKey, baseUrl: relay.baseUrl,
        openaiProtocol: 'auto', liveModelOverrides: () => ({}),
      })
      await collectModelEvents(lease.model!.stream(createTestHarnessModelRequest({ modelId: id })))
      expect(budget()).toBe(10_000)
      expect(budget([official])).toBe(800_000)
    } finally {
      observe.mockRestore()
      clearContextWindowOverflowObservationsForTest()
      uninstall()
    }
  })

  it('restores the standard API tier from a cached maximum without persisting a synthetic override', async () => {
    const disk = storage()
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const id = 'gpt-6.1-terra'
    const endpoint = 'https://api.openai.com/v1'
    const fetchModels = vi.fn(async () => [{
      ...model(id), advertisedContextWindow: 1_050_000, contextWindow: 997_500, autoCompactTriggerTokens: 945_000,
      contextWindowStatus: 'known' as const, contextWindowSource: 'provider_metadata' as const,
      contextWindowOptions: { defaultTokens: 1_050_000, defaultEffectiveTokens: 997_500, maximumTokens: 1_050_000,
        defaultAutoCompactTriggerTokens: 945_000, defaultSource: 'provider_metadata' as const },
    }])
    const build = () => new ProviderModelCatalogService({
      storage: disk.storage, fetchModels,
      projectModels: (provider, input, models) => fetcher.projectProviderCatalog(provider, input, models),
    })
    const pool = source('key', endpoint)
    const endpointScopedOverrides = { [id]: { mode: 'maximum' as const } }
    const selected = await build().read('openai', [{ config: { ...pool.config, contextWindowOverrides: endpointScopedOverrides } }], { force: true })
    expect(selected.models[0].contextWindow).toBe(997_500)
    replaceMainContextCapabilitySnapshot({ 'api:openai': selected.models })
    const input = { executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai', model: id })!,
      canonicalBaseUrl: endpoint, modelId: id }
    expect(resolveMainDispatchContextWindowCapability({ ...input, endpointScopedOverrides }).tokens).toBe(997_500)
    expect(resolveMainDispatchContextWindowCapability(input)).toMatchObject({
      source: 'provider_metadata', baseTokens: 272_000, tokens: 258_400, autoCompactTriggerTokens: 244_800,
    })
    const restored = build().snapshot('openai', [pool])
    expect(restored.models[0].contextWindowOptions?.selection).toBeUndefined()
    expect(restored.models[0]).toMatchObject({ contextWindow: 258_400, contextWindowOptions: { maximumTokens: 1_050_000 } })
    expect(fetchModels).toHaveBeenCalledTimes(1)
  })

  it('keeps Codex effort updates scoped to the active login pool after reopening the catalog', async () => {
    const disk = storage()
    const provider = 'openai-codex'
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const create = () => new ProviderModelCatalogService({
      storage: disk.storage,
      projectModels: (name, config, models) => fetcher.projectProviderCatalog(name, config, models),
      fetchModels: async (_, { credentialIdentity: id }) => id === 'absent' ? [] : [{
        ...model('gpt-6-luna'), provider, ...(id !== 'unknown' && { codexReasoningEffortUpdates: id === 'yes' }),
      }],
    })
    const read = async (...accounts: string[]) => {
      const sources = accounts.map(credentialIdentity => ({ config: { credentialIdentity, oauthConfigured: true } }))
      const initial = await create().read(provider, sources, { force: true })
      const restored = create().snapshot(provider, sources)
      for (const snapshot of [initial, restored]) {
        replaceMainContextCapabilitySnapshot({ 'api:openai-codex': snapshot.models })
        expect(resolveMainCodexReasoningEffortUpdates('gpt-6-luna', 'https://chatgpt.com/backend-api/codex'))
          .toBe(initial.models[0]!.codexReasoningEffortUpdates)
      }
      return restored.models[0]!.codexReasoningEffortUpdates
    }
    expect(await read('yes')).toBe(true)
    expect(await read('yes', 'no')).toBe(false)
    expect(await read('no', 'absent')).toBe(false)
    expect(await read('yes', 'unknown')).toBeUndefined()
    expect(await read('yes', 'absent')).toBeUndefined()
  })

  it('keeps subscription window metadata through storage, selection, dispatch and restoration without extra discovery', async () => {
    const disk = storage(), fetcher = new ModelFetcher({ maintainedCatalog: null })
    const baseUrl = 'https://chatgpt.com/backend-api'
    const transport = vi.fn<typeof fetch>(async () => Response.json({
      models: [{ slug: 'gpt-6-luna', visibility: 'list', context_window: 272_000, max_context_window: 872_000, effective_context_window_percent: 95 }],
    }))
    const config = { baseUrl, oauthConfigured: true, credentialIdentity: 'fixture', authenticatedFetch: transport, clientVersion: '0.160.0' }
    const build = () => new ProviderModelCatalogService({
      storage: disk.storage,
      fetchModels: (provider, input) => fetcher.fetchProviderCatalog(provider, input),
      projectModels: (provider, input, models) => fetcher.projectProviderCatalog(provider, input, models),
    })
    const catalog = build()
    const initial = await catalog.read('openai-codex', [{ config }], { force: true })
    expect(initial.models[0]).toMatchObject({
      contextWindow: 258_400,
      autoCompactTriggerTokens: 244_800,
      contextWindowOptions: { defaultTokens: 272_000, maximumTokens: 872_000, defaultEffectiveTokens: 258_400 },
    })
    for (const [selection, usable, trigger] of [[{ mode: 'maximum' }, 828_400, 784_800], [{ mode: 'custom', tokens: 500_000 }, 475_000, 450_000], [undefined, 258_400, 244_800]] as const) {
      const contextWindowOverrides: Record<string, ContextWindowOverride> = selection ? { 'gpt-6-luna@0.160.0': selection } : {}
      const selected = await catalog.read('openai-codex', [{ config: { ...config, contextWindowOverrides } }])
      expect(selected.models[0]).toMatchObject({
        contextWindow: usable,
        autoCompactTriggerTokens: trigger,
        contextWindowOptions: { defaultTokens: 272_000, maximumTokens: 872_000 },
      })
      replaceMainContextCapabilitySnapshot({ 'api:openai-codex': selected.models })
      const resolve = (overrides = contextWindowOverrides) => resolveMainDispatchContextWindowCapability({
        executionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-6-luna' })!,
        modelId: 'gpt-6-luna',
        canonicalBaseUrl: baseUrl,
        endpointScopedOverrides: overrides,
      })
      expect(resolve()).toMatchObject({ tokens: usable, autoCompactTriggerTokens: trigger })
      expect(resolve({})).toMatchObject({ tokens: 258_400, autoCompactTriggerTokens: 244_800 })
    }
    expect(transport).toHaveBeenCalledTimes(1)
    const stored = JSON.parse(readFileSync(path.join(disk.directory, readdirSync(disk.directory)[0]), 'utf8'))
    expect(stored.models[0].contextWindowOptions.maximumTokens).toBe(872_000)
    const restarted = await build().read('openai-codex', [{ config }])
    expect(restarted.models[0].contextWindowOptions?.maximumTokens).toBe(872_000)
  })

  it('uses the discovered version on the authenticated OpenAI request and rejects a malformed candidate response', async () => {
    let version = '0.200.0'
    const releases = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ tag_name: `rust-v${version}`, draft: false, prerelease: false })))
    const versions = new CodexCatalogVersionResolver({ fetch: releases })
    const upstream = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input))
      expect(url.origin + url.pathname).toBe('https://chatgpt.com/backend-api/codex/models')
      return new Response(JSON.stringify(url.searchParams.get('client_version') === '0.201.0' ? { models: {} } : {
        models: [
          { slug: 'new-model', display_name: 'New model from account', visibility: 'list' },
          { slug: 'hidden-model', visibility: 'hide' },
        ],
      }))
    })
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const catalog = new ProviderModelCatalogService({ codexVersions: versions, fetchModels: (provider, config) => fetcher.fetchProviderCatalog(provider, config) })
    const codexSource: ProviderModelCatalogSource = { config: { oauthConfigured: true, credentialIdentity: 'login-a', authenticatedFetch: upstream }, modelAllowlist: ['manual-model'] }
    expect(await catalog.read('openai-codex', [codexSource], { force: true })).toMatchObject({
      status: 'ready',
      enabledModelIds: ['manual-model'],
      models: [{ id: 'new-model', displayName: 'New model from account', catalogDefaultEnabled: false }],
    })
    version = '0.201.0'
    expect(await catalog.read('openai-codex', [codexSource], { force: true })).toMatchObject({ status: 'ready', models: [{ id: 'new-model' }] })
    expect(upstream.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('client_version'))).toEqual(['0.200.0', '0.201.0', '0.200.0'])
    expect((await versions.resolve()).fallbackVersion).toBe('0.200.0')
  })

  it('ignores fixed-version catalogs and preserves selection across dynamic updates and offline restarts', async () => {
    const disk = storage()
    const selected = ['kept', 'manual']
    const codexSource: ProviderModelCatalogSource = {
      config: { oauthConfigured: true, credentialIdentity: 'account-a', baseUrl: 'https://chatgpt.com/backend-api' },
      modelAllowlist: selected,
      defaultModel: 'kept',
    }
    const old = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [model('kept')], now: () => 100 })
    await old.read('openai-codex', [{ ...codexSource, config: { ...codexSource.config, clientVersion: '0.153.0' } }], { force: true })
    let version = '0.200.0'
    const releases = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ tag_name: `rust-v${version}`, draft: false, prerelease: false })))
    const versions = () => new CodexCatalogVersionResolver({ fetch: releases, onError: vi.fn() })
    const fetchModels = vi.fn(async (_provider, config) => [model('kept'), model(`new-${config.clientVersion}`)])
    const projected = vi.fn((_provider, _config, models) => models)
    const catalog = new ProviderModelCatalogService({ storage: disk.storage, fetchModels, codexVersions: versions(), projectModels: projected, now: () => 200 })
    expect(catalog.snapshot('openai-codex', [codexSource])).toMatchObject({ models: [], updatedAt: null, enabledModelIds: selected })
    expect(await catalog.read('openai-codex', [codexSource], { force: true })).toMatchObject({
      status: 'ready',
      enabledModelIds: selected,
      models: [{ id: 'kept', catalogDefaultEnabled: true }, { id: 'new-0.200.0', catalogDefaultEnabled: false }],
    })
    version = '0.201.0'
    expect(await catalog.read('openai-codex', [codexSource], { force: true })).toMatchObject({ status: 'ready' })
    expect(projected).toHaveBeenLastCalledWith('openai-codex', expect.objectContaining({ clientVersion: version }), expect.any(Array))
    expect(readdirSync(disk.directory)).toHaveLength(2)
    const pending = deferred<ReturnType<typeof model>[]>()
    const restarted = new ProviderModelCatalogService({ storage: disk.storage, codexVersions: versions(), fetchModels: () => pending.promise })
    expect(await restarted.read('openai-codex', [codexSource])).toMatchObject({
      updatedAt: 200,
      enabledModelIds: selected,
      models: [{ id: 'kept' }, { id: 'new-0.201.0', catalogDefaultEnabled: false }],
    })
    pending.resolve([])
    await restarted.read('openai-codex', [codexSource], { force: true })
    expect(codexSource.modelAllowlist).toEqual(selected)
    expect(codexSource.defaultModel).toBe('kept')
  })

  it('retries the last working query version, then preserves its catalog when both requests fail', async () => {
    const disk = storage()
    const releaseFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ tag_name: 'rust-v0.201.0', draft: false, prerelease: false })))
    const versions = new CodexCatalogVersionResolver({ fetch: releaseFetch, onError: vi.fn() })
    versions.recordSuccess('0.200.0')
    let failAll = false
    const fetchModels = vi.fn(async (_provider, config) => {
      if (failAll || config.clientVersion === '0.201.0') throw new Error(`API 503 ${config.credentialIdentity}`)
      return [model('kept')]
    })
    const codexSource: ProviderModelCatalogSource = { config: { oauthConfigured: true, credentialIdentity: 'account-a' }, modelAllowlist: ['kept', 'manual'] }
    let now = 100
    const catalog = new ProviderModelCatalogService({ storage: disk.storage, fetchModels, codexVersions: versions, now: () => now })
    expect(await catalog.read('openai-codex', [codexSource], { force: true })).toMatchObject({ status: 'ready', updatedAt: 100, models: [model('kept')] })
    expect(fetchModels.mock.calls.map(([, config]) => config.clientVersion)).toEqual(['0.201.0', '0.200.0'])
    expect((await versions.resolve()).fallbackVersion).toBe('0.200.0')
    failAll = true
    now = 200
    const failure = await catalog.read('openai-codex', [codexSource], { force: true })
    expect(failure).toMatchObject({ status: 'stale', updatedAt: 100, checkedAt: 200, enabledModelIds: ['kept', 'manual'], models: [model('kept')] })
    expect(failure.reason).toContain('503')
    expect(await catalog.testConnection('openai-codex', [codexSource])).toMatchObject({ success: false })
  })

  it('keeps the catalog available when release metadata is offline and does not query releases for API routes', async () => {
    const releases = vi.fn<typeof fetch>().mockRejectedValue(new Error('release source offline'))
    const fetchModels = vi.fn(async () => [model('kept')])
    const catalog = new ProviderModelCatalogService({ fetchModels, codexVersions: new CodexCatalogVersionResolver({ fetch: releases, onError: vi.fn() }) })
    await catalog.read('xai', [source()], { force: true })
    expect(releases).not.toHaveBeenCalled()
    expect(await catalog.testConnection('openai-codex', [{ config: { oauthConfigured: true, credentialIdentity: 'a' } }])).toMatchObject({ success: true })
    expect(releases).toHaveBeenCalledOnce()
    expect(fetchModels).toHaveBeenLastCalledWith('openai-codex', expect.objectContaining({ clientVersion: '0.177.3' }))
  })

  it('does not promote a draft endpoint version or replace the saved catalog during preview and connection testing', async () => {
    let version = '0.200.0'
    const releases = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ tag_name: `rust-v${version}`, draft: false, prerelease: false })))
    const versions = new CodexCatalogVersionResolver({ fetch: releases })
    const codexSource: ProviderModelCatalogSource = { config: { oauthConfigured: true, credentialIdentity: 'account-a', baseUrl: 'saved' }, modelAllowlist: ['kept'] }
    const catalog = new ProviderModelCatalogService({ codexVersions: versions, fetchModels: async (_provider, config) => [model(config.baseUrl === 'saved' ? 'kept' : 'draft')] })
    await catalog.read('openai-codex', [codexSource], { force: true })
    version = '0.201.0'
    const draft = { ...codexSource, config: { ...codexSource.config, baseUrl: 'draft' } }
    expect(await catalog.read('openai-codex', [draft], { draft: true, force: true })).toMatchObject({ draft: true, models: [model('draft')] })
    expect(await catalog.testConnection('openai-codex', [draft])).toMatchObject({ success: true })
    expect((await versions.resolve()).fallbackVersion).toBe('0.200.0')
    expect(await catalog.read('openai-codex', [codexSource])).toMatchObject({ models: [model('kept')], enabledModelIds: ['kept'] })
  })

  it('uses the exact account and endpoint working version for connection tests after another account promotes a newer version', async () => {
    const disk = storage()
    const releases = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ tag_name: 'rust-v0.200.0', draft: false, prerelease: false })))
    const versions = new CodexCatalogVersionResolver({ fetch: releases })
    const fetchModels = vi.fn(async (_provider, config) => {
      if (config.credentialIdentity === 'account-a' && config.clientVersion === '0.200.0') throw new Error('API 400')
      return [model(config.credentialIdentity)]
    })
    const codexSource: ProviderModelCatalogSource = { config: { oauthConfigured: true, credentialIdentity: 'account-a', baseUrl: 'saved' } }
    const catalog = new ProviderModelCatalogService({ storage: disk.storage, fetchModels, codexVersions: versions })
    await catalog.read('openai-codex', [codexSource], { force: true })
    await catalog.read('openai-codex', [{ config: { ...codexSource.config, credentialIdentity: 'account-b' } }], { force: true })
    expect((await versions.resolve()).fallbackVersion).toBe('0.200.0')
    const restarted = new ProviderModelCatalogService({ storage: disk.storage, fetchModels, codexVersions: versions })
    const before = readdirSync(disk.directory).map(file => readFileSync(path.join(disk.directory, file), 'utf8'))
    expect(await restarted.testConnection('openai-codex', [codexSource])).toMatchObject({ success: true })
    expect(await restarted.read('openai-codex', [codexSource], { draft: true })).toMatchObject({ status: 'ready', models: [model('account-a')] })
    expect(await restarted.testConnection('openai-codex', [{ config: { ...codexSource.config, baseUrl: 'different' } }])).toMatchObject({ success: false })
    expect(readdirSync(disk.directory).map(file => readFileSync(path.join(disk.directory, file), 'utf8'))).toEqual(before)
  })

  it('preserves a manual version refresh requested during a background catalog fetch', async () => {
    let version = '0.160.0'
    let now = 100
    const releases = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ tag_name: `rust-v${version}`, draft: false, prerelease: false })))
    const versions = new CodexCatalogVersionResolver({ fetch: releases, now: () => now })
    const pending = deferred<ReturnType<typeof model>[]>()
    const fetchModels = vi.fn(async (_provider, config) => [model(config.clientVersion)])
    const catalog = new ProviderModelCatalogService({ fetchModels, codexVersions: versions, now: () => now })
    const codexSource: ProviderModelCatalogSource = { config: { oauthConfigured: true, credentialIdentity: 'account-a' } }
    await catalog.read('openai-codex', [codexSource], { force: true })
    now += PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS
    fetchModels.mockImplementationOnce(() => pending.promise)
    await catalog.read('openai-codex', [codexSource])
    await vi.waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(2))
    version = '0.200.0'
    const manual = catalog.read('openai-codex', [codexSource], { force: true })
    expect(releases).toHaveBeenCalledOnce()
    pending.resolve([model('0.160.0')])
    expect(await manual).toMatchObject({ models: [model('0.200.0')], status: 'ready' })
    expect(releases).toHaveBeenCalledTimes(2)
    expect(fetchModels.mock.calls.map(([, config]) => config.clientVersion)).toEqual(['0.177.3', '0.177.3', '0.200.0'])
  })

  it('returns disk last success immediately after restart and refreshes it in the background', async () => {
    const disk = storage()
    const first = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [model('old')], now: () => 100 })
    await first.read('openai', [source()], { force: true })
    const response = deferred<ReturnType<typeof model>[]>()
    const onChanged = vi.fn()
    const restarted = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: () => response.promise, now: () => 200, onChanged })
    expect(await restarted.read('openai', [source()])).toMatchObject({ models: [model('old')], updatedAt: 100, status: 'stale' })
    response.resolve([model('new')])
    expect(await restarted.read('openai', [source()], { force: true })).toMatchObject({ models: [model('new')], updatedAt: 200, status: 'ready' })
    expect(onChanged).toHaveBeenLastCalledWith(expect.objectContaining({ models: [expect.objectContaining(model('new'))] }))
    const saved = readdirSync(disk.directory).map((file) => file + readFileSync(path.join(disk.directory, file), 'utf8')).join('')
    expect(saved).not.toContain('secret-a')
    expect(saved).not.toContain('https://one.test')
  })

  it('retains last good per identity on partial failures and isolates changed endpoints and keys', async () => {
    let offline = false
    const fetchModels = vi.fn(async (_provider, config) => {
      if (offline && config.apiKey === 'a') throw new Error('offline')
      return [model(config.apiKey + config.baseUrl)]
    })
    const catalog = new ProviderModelCatalogService({ fetchModels, now: () => offline ? 200 : 100 })
    const sources = [source('a', 'one'), source('b', 'one')]
    await catalog.read('openai', sources, { force: true })
    offline = true
    const partial = await catalog.read('openai', sources, { force: true })
    expect(partial).toMatchObject({ models: [model('aone'), model('bone')], updatedAt: 100, checkedAt: 200, status: 'stale', reason: '1/2: offline' })
    expect(await catalog.read('openai', [source('a', 'two')], { force: true })).toMatchObject({ models: [], updatedAt: null, status: 'error' })
    expect(await catalog.read('openai', [source('c', 'one')], { force: true })).toMatchObject({ models: [model('cone')] })
  })

  it('does not save previews or let connection testing mutate a saved catalog', async () => {
    const disk = storage()
    const onChanged = vi.fn()
    let id = 'saved'
    const catalog = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [model(id)], onChanged })
    const saved = await catalog.read('openai', [source()], { force: true })
    const contents = readdirSync(disk.directory).map((file) => readFileSync(path.join(disk.directory, file), 'utf8'))
    onChanged.mockClear()
    id = 'preview'
    expect(await catalog.read('openai', [source('draft')], { draft: true })).toMatchObject({ models: [model('preview')], draft: true })
    expect(await catalog.testConnection('openai', [source()])).toMatchObject({ success: true })
    expect(await catalog.read('openai', [source()])).toEqual(saved)
    expect(readdirSync(disk.directory).map((file) => readFileSync(path.join(disk.directory, file), 'utf8'))).toEqual(contents)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('uses six-hour checks, retries manually, and avoids metadata-only network invalidation', async () => {
    let time = 100
    const fetchModels = vi.fn(async () => [model('model')])
    const catalog = new ProviderModelCatalogService({ fetchModels, now: () => time })
    await catalog.read('openai', [source()], { force: true })
    time += PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS - 1
    await catalog.read('openai', [{ config: { ...source().config, contextWindowOverrides: { model: 8000 } } }])
    expect(fetchModels).toHaveBeenCalledTimes(1)
    time += 1
    await catalog.read('openai', [source()])
    await catalog.read('openai', [source()], { force: true })
    expect(fetchModels).toHaveBeenCalledTimes(2)
    await catalog.read('openai', [source()], { force: true })
    expect(fetchModels).toHaveBeenCalledTimes(3)
  })

  it('keeps a successful empty catalog distinct from an offline request and redacts errors', async () => {
    const secret = 'sample-api-key'
    const fetchModels = vi.fn(async () => [] as ReturnType<typeof model>[])
    const catalog = new ProviderModelCatalogService({ fetchModels, now: () => 100 })
    expect(await catalog.read('openai', [source(secret)], { force: true })).toMatchObject({ status: 'empty', updatedAt: 100 })
    fetchModels.mockRejectedValue(new Error(`401 ${secret} Bearer oauth-bearer https://endpoint.test/?key=hidden`))
    const failed = await catalog.read('openai', [source(secret)], { force: true })
    expect(failed).toMatchObject({ status: 'stale', updatedAt: 100, models: [] })
    expect(failed.reason).toContain('401')
    expect(failed.reason).not.toMatch(/sample-api-key|oauth-bearer|hidden|endpoint.test/)
    expect(await catalog.testConnection('openai', [source(secret)])).toMatchObject({ success: false })
  })

  it('isolates OAuth identities while ignoring rotating bearer secrets', async () => {
    const fetchModels = vi.fn(async (_provider, config) => [model(config.credentialIdentity)])
    const catalog = new ProviderModelCatalogService({ fetchModels })
    const oauth = (id: string, token: string): ProviderModelCatalogSource => ({ config: { baseUrl: 'same', oauthConfigured: true, credentialIdentity: id }, secrets: [token] })
    await catalog.read('openai-codex', [oauth('account-a', 'token-1')], { force: true })
    expect(await catalog.read('openai-codex', [oauth('account-a', 'token-2')])).toMatchObject({ models: [model('account-a')] })
    expect(fetchModels).toHaveBeenCalledTimes(1)
    expect(await catalog.read('openai-codex', [oauth('account-b', 'token-3')], { force: true })).toMatchObject({ models: [model('account-b')] })
  })

  it('does not publish an old endpoint result over the current source', async () => {
    const pending = deferred<ReturnType<typeof model>[]>()
    const onChanged = vi.fn()
    const catalog = new ProviderModelCatalogService({ fetchModels: async (_provider, config) => config.baseUrl === 'old' ? pending.promise : [model('new')], onChanged })
    await catalog.read('openai', [source('a', 'old')])
    await catalog.read('openai', [source('a', 'new')], { force: true })
    onChanged.mockClear()
    pending.resolve([model('old')])
    await Promise.resolve()
    await Promise.resolve()
    expect(onChanged).not.toHaveBeenCalled()
    expect(await catalog.read('openai', [source('a', 'new')])).toMatchObject({ models: [model('new')] })
  })

  it('preserves future disk fields instead of overwriting them on refresh', async () => {
    const disk = storage()
    const catalog = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [model('old')] })
    await catalog.read('openai', [source()], { force: true })
    const file = path.join(disk.directory, readdirSync(disk.directory)[0])
    const future = { ...JSON.parse(readFileSync(file, 'utf8')), futureField: { retained: true } }
    writeFileSync(file, JSON.stringify(future))
    const restarted = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [model('new')] })
    expect(await restarted.read('openai', [source()], { force: true })).toMatchObject({ status: 'stale', models: [model('new')] })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(future)
  })

  it.each([undefined, []])('freezes the previous implicit selection for allowlist %j across refresh and restart', async (modelAllowlist) => {
    const disk = storage()
    const initial = new ProviderModelCatalogService({ storage: disk.storage, fetchModels: async () => [model('old')] })
    await initial.read('openai', [source()], { force: true })
    const file = path.join(disk.directory, readdirSync(disk.directory)[0])
    const prior = JSON.parse(readFileSync(file, 'utf8'))
    delete prior.initialModelIds
    writeFileSync(file, JSON.stringify(prior))
    const selectedSource = { ...source(), modelAllowlist, defaultModel: 'custom' }
    const fetchModels = vi.fn(async () => [model('old'), model('new')])
    const current = new ProviderModelCatalogService({ storage: disk.storage, fetchModels })
    const refreshed = await current.read('openai', [selectedSource], { force: true })
    expect(refreshed.enabledModelIds).toEqual(['old', 'custom'])
    expect(refreshed.models.map(({ id, catalogDefaultEnabled }) => ({ id, catalogDefaultEnabled }))).toEqual([
      { id: 'old', catalogDefaultEnabled: true }, { id: 'new', catalogDefaultEnabled: false },
    ])
    expect(selectedSource.modelAllowlist).toEqual(modelAllowlist)
    const restarted = new ProviderModelCatalogService({ storage: disk.storage, fetchModels })
    expect((await restarted.read('openai', [selectedSource], { force: true })).enabledModelIds).toEqual(['old', 'custom'])
  })

  it('leaves a first discovery unchecked except for saved selection and preserves explicit none without extra refreshes', async () => {
    const disk = storage()
    const fetchModels = vi.fn(async () => [model('old'), model('new')])
    const catalog = new ProviderModelCatalogService({ storage: disk.storage, fetchModels })
    expect(await catalog.read('openai', [{ ...source(), defaultModel: 'custom' }], { force: true })).toMatchObject({
      enabledModelIds: ['custom'],
      models: [{ id: 'old', catalogDefaultEnabled: false }, { id: 'new', catalogDefaultEnabled: false }],
    })
    expect(await catalog.read('openai', [{ ...source(), modelAllowlist: ['new'] }])).toMatchObject({
      enabledModelIds: ['new'],
      models: [{ id: 'old', catalogDefaultEnabled: false }, { id: 'new', catalogDefaultEnabled: true }],
    })
    expect(fetchModels).toHaveBeenCalledOnce()

    const none: ProviderModelCatalogSource = { ...source(), modelAllowlist: [], modelAllowlistMode: 'explicit', defaultModel: 'old' }
    expect(await catalog.read('openai', [none], { draft: true })).toMatchObject({ selectionMode: 'explicit', enabledModelIds: [] })
    fetchModels.mockClear()
    expect(await catalog.read('openai', [none])).toMatchObject({
      selectionMode: 'explicit',
      enabledModelIds: [],
      models: [{ id: 'old', catalogDefaultEnabled: false }, { id: 'new', catalogDefaultEnabled: false }],
    })
    expect(fetchModels).not.toHaveBeenCalled()
    const restarted = new ProviderModelCatalogService({ storage: disk.storage, fetchModels })
    expect(await restarted.read('openai', [none], { force: true })).toMatchObject({ selectionMode: 'explicit', enabledModelIds: [] })
    expect(await restarted.read('openai', [{ ...none, modelAllowlistMode: 'implicit' }])).toMatchObject({ selectionMode: 'implicit', enabledModelIds: ['old'] })
    expect(await restarted.read('openai', [], { modelAllowlistMode: 'explicit' })).toMatchObject({ selectionMode: 'explicit', enabledModelIds: [] })
  })
})
