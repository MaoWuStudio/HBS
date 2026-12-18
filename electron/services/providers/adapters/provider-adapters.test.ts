// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type OpenAI from 'openai'
import releaseSync from '@jitl/quickjs-wasmfile-release-sync'
import { newQuickJSWASMModuleFromVariant, TestQuickJSWASMModule } from 'quickjs-emscripten-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import { normalizeProtocolAdapterId } from '@shared/providers/providerAdapterContracts'
import { ExtensionManager } from '../../extensions/extension-manager'
import type { PureTransformHook } from '../../tools/programmatic/programmatic-protocol'
import { openPureTransform } from '../../tools/programmatic/quickjs-pure-transform'
import { ModelFetcher } from '../catalog/model-fetcher'
import { ProviderModelCatalogService } from '../catalog/provider-model-catalog'
import { buildProviderModelSources } from '../catalog/provider-model-catalog-sources'
import { createOpenAICompatibleHarnessCompletion } from '../openai-compatible/openai-compatible-request-transport'

const adapterMocks = vi.hoisted(() => ({
  safeMode: false,
  listeners: new Set<() => void>(),
  manager: undefined as ExtensionManager | undefined,
  fork: vi.fn(),
  transportActive: false,
  baseProtocol: 'openai-compatible' as 'openai-compatible' | 'anthropic-messages',
  invoke: vi.fn<(hook: PureTransformHook, ctx: Record<string, unknown>) => unknown>(),
  current: vi.fn(),
  dispose: vi.fn(),
  record: vi.fn(),
  hasHook: vi.fn(),
  revoke: undefined as ((error: Error) => void) | undefined,
  release: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ utilityProcess: { fork: adapterMocks.fork } }).electronMock)

vi.mock('../../config/config-store', async importOriginal => ({
  ...await importOriginal<typeof import('../../config/config-store')>(),
  loadConfig: () => ({ appearance: { customizationSafeMode: adapterMocks.safeMode } }),
  onCustomizationSafeModeChanged: (listener: () => void) => {
    adapterMocks.listeners.add(listener)
    return () => { adapterMocks.listeners.delete(listener) }
  },
}))

vi.mock('../../extensions/extension-manager-instance', () => ({
  getExtensionManager: () => adapterMocks.manager!,
}))

vi.mock('./provider-adapter-registry', async importOriginal => {
  const actual = await importOriginal<typeof import('./provider-adapter-registry')>()
  return {
    ...actual,
    resolveProviderAdapter: async (id: string, expectedProtocol?: string) => {
      if (!adapterMocks.transportActive) {
        return actual.resolveProviderAdapter(id, expectedProtocol as Parameters<typeof actual.resolveProviderAdapter>[1])
      }
      if (expectedProtocol && expectedProtocol !== adapterMocks.baseProtocol) {
        throw new Error(`Protocol mismatch: expected ${expectedProtocol}, got ${adapterMocks.baseProtocol}`)
      }
      return {
        id,
        contribution: { id: 'dialect', label: 'Dialect', baseProtocol: adapterMocks.baseProtocol, script: 'dialect.js' },
        scriptSource: 'fixture',
        assertCurrent: adapterMocks.current,
        onUnavailable: (callback: (error: Error) => void) => {
          adapterMocks.revoke = callback
          return adapterMocks.release
        },
      }
    },
  }
})

vi.mock('./provider-adapter-process', async importOriginal => {
  const actual = await importOriginal<typeof import('./provider-adapter-process')>()
  return {
    ...actual,
    ProviderAdapterProcess: new Proxy(actual.ProviderAdapterProcess, {
      construct(target, args, newTarget) {
        if (adapterMocks.transportActive) {
          return {
            invoke: adapterMocks.invoke,
            dispose: adapterMocks.dispose,
            hasHook: adapterMocks.hasHook,
          }
        }
        return Reflect.construct(target, args, newTarget)
      },
    }),
  }
})

vi.mock('../testing/provider-vcr-harness', async importOriginal => {
  const actual = await importOriginal<typeof import('../testing/provider-vcr-harness')>()
  return {
    ...actual,
    runProviderVcr: (...args: Parameters<typeof actual.runProviderVcr>) => (
      adapterMocks.transportActive
        ? adapterMocks.record(...args)
        : actual.runProviderVcr(...args)
    ),
  }
})

import { ProviderAdapterProcess } from './provider-adapter-process'
import {
  readInstalledProviderAdapterProtocolSync,
  resolveProviderAdapter,
  type ResolvedProviderAdapter,
} from './provider-adapter-registry'
import { createProviderAdapterRunner, ProviderAdapterError } from './provider-adapter-runner'
import { ProviderAdapterTransport } from './provider-adapter-transport'

describe('provider adapter registry and catalog declarations', () => {
  let directory: string, source: string
  const artifacts = path.resolve('.tmp/test-artifacts')
  const adapter = { id: 'gateway', label: 'Gateway', baseProtocol: 'openai-compatible', script: 'protocol/gateway.js' }
  const script = 'throw new Error("this source must never execute in Main")'

  beforeEach(async () => {
    adapterMocks.transportActive = false
    adapterMocks.listeners.clear()
    await fs.mkdir(artifacts, { recursive: true })
    directory = await fs.mkdtemp(path.join(artifacts, 'provider-adapter-'))
    source = path.join(directory, 'source')
    adapterMocks.manager = new ExtensionManager(path.join(directory, 'settings'))
    adapterMocks.safeMode = false
    await fs.mkdir(path.join(source, 'protocol'), { recursive: true })
    await fs.writeFile(path.join(source, 'protocol/gateway.js'), script)
    await fs.writeFile(path.join(source, 'index.html'), '<p>Public app</p>')
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    if (path.dirname(directory) === artifacts) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 })
  })

  async function install(native = false) {
    const contributes = {
      apps: [{ id: 'page', title: 'Page', entry: 'index.html', resourceRoots: ['.'] }],
      providerAdapters: [
        adapter,
        { id: 'rules', label: 'Rules', baseProtocol: adapter.baseProtocol, declarative: {} },
        { ...adapter, id: 'missing', script: 'not-here.js' },
        { ...adapter, id: 'traversal', script: '../other.js' },
      ],
    }
    if (native) {
      await fs.mkdir(path.join(source, '.hbs'))
      await fs.writeFile(path.join(source, '.hbs/extension.json'), JSON.stringify({ schemaVersion: 1, id: 'pack', name: 'Package', version: '1', contributes }))
    } else {
      await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({
        $schema: AGENT_PLUGIN_SCHEMA,
        name: 'pack',
        extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes } },
      }))
    }
    return adapterMocks.manager!.installDirectory(source)
  }

  it('isolates catalog credentials, detects bad paging, and invalidates declarations across uninstall and rebind', async () => {
    const directoryAdapter = {
      id: 'inventory',
      label: 'Inventory',
      baseProtocol: 'openai-compatible',
      catalog: {
        path: 'vendor/catalog',
        items: 'rows',
        fields: { id: 'sku', capabilities: 'supports' },
        pagination: { query: 'cursor', next: 'next' },
      },
    }
    const contributes = {
      providerAdapters: [
        directoryAdapter,
        { ...directoryAdapter, id: 'invalid', catalog: { ...directoryAdapter.catalog, path: '../other' } },
      ],
    }
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({
      $schema: AGENT_PLUGIN_SCHEMA,
      name: 'catalog-guest',
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes } },
    }))
    const installation = await adapterMocks.manager!.installDirectory(source)
    expect(installation.contributes.providerAdapters?.map(a => a.id)).toEqual(['inventory'])
    const provider = 'gateway', key = 'synthetic-credential'
    const settings = { protocolAdapterId: 'catalog-guest:inventory', apiKey: key, baseUrl: 'https://relay.example/api' }
    const first = buildProviderModelSources(provider, settings)
    const fetcher = new ModelFetcher()
    const catalogDirectory = new ProviderModelCatalogService({
      fetchModels: (id, config) => fetcher.fetchProviderCatalog(id, config),
    })
    let status = 200, remove = false, next: string | undefined
    const send = vi.fn(async (url: string, init: RequestInit) => {
      expect(new URL(url).origin + new URL(url).pathname).toBe('https://relay.example/api/vendor/catalog')
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' })
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + key)
      return Response.json({ rows: remove ? [] : [{ sku: 'one', supports: ['chat'] }], next }, { status })
    })
    vi.stubGlobal('fetch', send)
    expect(send).not.toHaveBeenCalled()
    const refresh = () => catalogDirectory.read(provider, first, { force: true })
    expect(await refresh()).toMatchObject({ status: 'ready', models: [{ id: 'one' }] })
    for (const changed of [{ apiKey: 'replacement' }, { baseUrl: 'https://elsewhere.example/api' }]) {
      expect(catalogDirectory.snapshot(provider, buildProviderModelSources(provider, { ...settings, ...changed })).models).toEqual([])
    }
    status = 403
    expect(await refresh()).toMatchObject({ status: 'stale', reason: expect.stringContaining('403'), models: [{ id: 'one' }] })
    status = 200
    next = 'https://other.example'
    expect((await refresh()).reason).toMatch(/cursor/u)
    expect(send).toHaveBeenCalledTimes(3)
    next = 'same-cursor'
    expect((await refresh()).reason).toMatch(/Repeated/u)
    expect(send).toHaveBeenCalledTimes(5)
    next = undefined
    remove = true
    expect((await refresh()).models.some(row => row.id === 'one' && row.availability === 'current')).toBe(false)
    remove = false
    await refresh()
    await adapterMocks.manager!.uninstall(installation.id)
    await adapterMocks.manager!.installDirectory(source)
    const rebound = buildProviderModelSources(provider, settings)
    expect(rebound[0].config.adapterIdentity).not.toEqual(first[0].config.adapterIdentity)
    expect(catalogDirectory.snapshot(provider, rebound).models).toEqual([])
    await expect(fetcher.fetchProviderCatalog(provider, first[0].config)).rejects.toThrow(/changed/u)
    expect(await catalogDirectory.read(provider, rebound, { force: true })).toMatchObject({ status: 'ready', models: [{ id: 'one' }] })
    expect(send).toHaveBeenCalledTimes(8)
  })

  it('preserves the Messages channel transport and aborts discovery when the plugin is disabled', async () => {
    const contributes = {
      providerAdapters: [{
        id: 'relay',
        label: 'Relay',
        baseProtocol: 'anthropic-messages',
        catalog: { path: 'v2/models', items: 'items', fields: { id: 'name' }, operations: ['chat'] },
      }],
    }
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({
      $schema: AGENT_PLUGIN_SCHEMA,
      name: 'messages-guest',
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes } },
    }))
    const installation = await adapterMocks.manager!.installDirectory(source)
    const provider = 'custom-relay'
    const [target] = buildProviderModelSources(provider, {
      apiKey: 'synthetic-key',
      baseUrl: 'https://relay.example/messages',
      protocolAdapterId: 'messages-guest:relay',
    })
    const requests: Request[] = []
    let release!: () => void
    const started = new Promise<void>(resolve => { release = resolve })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const request = new Request(url, init)
      requests.push(request)
      if (requests.length === 1) return Response.json({ items: [{ name: 'messages' }] })
      release()
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      })
    }))
    const fetcher = new ModelFetcher()
    expect(await fetcher.fetchProviderCatalog(provider, target.config)).toMatchObject([{ id: 'messages', capabilities: ['chat'] }])
    expect(requests[0].url).toBe('https://relay.example/messages/v2/models')
    expect(requests[0].headers.get('x-api-key')).toBe('synthetic-key')
    expect(requests[0].headers.get('anthropic-version')).toBe('2023-06-01')
    const pending = expect(fetcher.fetchProviderCatalog(provider, target.config)).rejects.toThrow()
    await started
    await adapterMocks.manager!.setEnabled(installation.id, false)
    await pending
    expect(requests[1].signal.aborted).toBe(true)
    expect(adapterMocks.listeners.size).toBe(0)
  })

  it('distinguishes omission, explicit clearing and malformed binding identities', () => {
    expect(normalizeProtocolAdapterId(undefined)).toBeUndefined()
    for (const value of [null, '', '  ']) expect(normalizeProtocolAdapterId(value)).toBeNull()
    expect(normalizeProtocolAdapterId(' pack:Gateway ')).toBe('pack:Gateway')
    for (const value of ['pack:', ':gateway', 'a:b:c', 'some path:gateway', 'pack:file/path', 1, {}]) {
      expect(() => normalizeProtocolAdapterId(value)).toThrow('protocolAdapterId')
    }
  })

  it.each([false, true])('resolves only enabled in-package adapters and keeps their script unserved to frames (native=%s)', async native => {
    const installed = await install(native)
    expect(installed.contributes.providerAdapters?.map(item => item.id)).toEqual(['gateway', 'rules'])
    expect(installed.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'providerAdapters:missing', severity: 'error' }),
      expect.objectContaining({ component: 'providerAdapters:traversal', severity: 'error' }),
    ]))
    const bound = await resolveProviderAdapter('pack:gateway')
    expect(readInstalledProviderAdapterProtocolSync('pack:gateway')).toBe('openai-compatible')
    expect(readInstalledProviderAdapterProtocolSync('pack:missing')).toBeUndefined()
    expect(bound.scriptSource).toBe(script)
    expect((await resolveProviderAdapter('pack:rules')).scriptSource).toBeUndefined()
    expect(JSON.stringify(installed)).not.toContain(script)
    const doc = await adapterMocks.manager!.readAppDocument(installed.id, 'page')
    expect((await adapterMocks.manager!.readResource(new Request(new URL('/protocol/gateway.js', doc.url)))).status).toBe(404)
    adapterMocks.safeMode = true
    expect(readInstalledProviderAdapterProtocolSync('pack:gateway')).toBeUndefined()
    const unavailable = /pack:gateway.*未启用/u
    expect(bound.assertCurrent).toThrow(unavailable)
    await expect(resolveProviderAdapter('pack:gateway')).rejects.toThrow(unavailable)
    adapterMocks.safeMode = false
    await adapterMocks.manager!.setEnabled(installed.id, false)
    expect(readInstalledProviderAdapterProtocolSync('pack:gateway')).toBeUndefined()
    expect(bound.assertCurrent).toThrow(unavailable)
    await expect(resolveProviderAdapter('pack:gateway')).rejects.toThrow(unavailable)
    await adapterMocks.manager!.setEnabled(installed.id, true)
    expect(bound.assertCurrent).toThrow(unavailable)
    expect((await resolveProviderAdapter('pack:gateway')).scriptSource).toBe(script)
    await adapterMocks.manager!.uninstall(installed.id)
    await expect(resolveProviderAdapter('pack:gateway')).rejects.toThrow(unavailable)
  })

  it('restores previously unsupported adapter projections from verified package bytes and rejects redirected script loads', async () => {
    const installed = await install()
    const store = path.join(directory, 'settings')
    const registryFile = path.join(store, 'registry.json')
    const registry = JSON.parse(await fs.readFile(registryFile, 'utf8'))
    const record = registry.installations[0]
    record.surfaceProjectionVersion = 2
    delete record.manifest.contributes.providerAdapters
    record.diagnostics = [{ component: 'providerAdapters', severity: 'error', code: 'unsupported_contribution', message: 'Old host' }]
    await fs.writeFile(registryFile, JSON.stringify(registry))
    adapterMocks.manager = new ExtensionManager(store)
    expect((await resolveProviderAdapter('pack:gateway')).scriptSource).toBe(script)
    expect((await adapterMocks.manager.list()).extensions[0]).toMatchObject({ id: installed.id, generation: installed.generation })
    const upgraded = JSON.parse(await fs.readFile(registryFile, 'utf8'))
    upgraded.installations[0].manifest.contributes.providerAdapters.push({ ...adapter, id: 'damaged', script: '../outside.js' })
    await fs.writeFile(registryFile, JSON.stringify(upgraded))
    adapterMocks.manager = new ExtensionManager(store)
    const reopened = (await adapterMocks.manager.list()).extensions[0]
    expect(reopened.contributes.apps.map(app => app.id)).toEqual(['page'])
    expect(reopened.diagnostics).toContainEqual(expect.objectContaining({ component: 'providerAdapters:damaged', severity: 'error' }))
    expect((await resolveProviderAdapter('pack:gateway')).scriptSource).toBe(script)
    await expect(resolveProviderAdapter('pack:damaged')).rejects.toThrow(/pack:damaged.*未启用/u)
    const installedRoot = path.join(store, 'packages', installed.id)
    const outside = path.join(directory, 'outside')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'gateway.js'), 'outside code')
    await fs.rename(path.join(installedRoot, 'protocol'), path.join(installedRoot, 'original'))
    await fs.symlink(outside, path.join(installedRoot, 'protocol'), 'junction')
    await expect(resolveProviderAdapter('pack:gateway')).rejects.toMatchObject({ code: 'invalid_package_path' })
  })

  it('notifies active callers once when their binding is revoked and supports detaching a finished request', async () => {
    const installed = await install(), resolvedAdapter = await resolveProviderAdapter('pack:gateway')
    const revoked = vi.fn(), done = vi.fn()
    const release = resolvedAdapter.onUnavailable!(revoked)
    resolvedAdapter.onUnavailable!(done)()
    const other = path.join(directory, 'other')
    await fs.mkdir(other)
    await fs.writeFile(path.join(other, 'plugin.json'), '{"name":"unrelated"}')
    await adapterMocks.manager!.installDirectory(other)
    expect(revoked).not.toHaveBeenCalled()
    await adapterMocks.manager!.setEnabled(installed.id, false)
    expect(revoked).toHaveBeenCalledOnce()
    expect(revoked.mock.calls[0][0].message).toContain('pack:gateway')
    expect(done).not.toHaveBeenCalled()
    expect(adapterMocks.listeners.size).toBe(0)
    release()
    const late = vi.fn()
    resolvedAdapter.onUnavailable!(late)()
    expect(late).toHaveBeenCalledOnce()
    expect(adapterMocks.listeners.size).toBe(0)
    await adapterMocks.manager!.setEnabled(installed.id, true)
    const changed = vi.fn()
    const fresh = await resolveProviderAdapter('pack:gateway')
    fresh.onUnavailable!(changed)
    adapterMocks.safeMode = true
    for (const listener of adapterMocks.listeners) listener()
    expect(changed).toHaveBeenCalledOnce()
    expect(changed.mock.calls[0][0].message).toContain('pack:gateway')
    expect(adapterMocks.listeners.size).toBe(0)
  })
})

describe('provider protocol transforms', () => {
  const adapter: ResolvedProviderAdapter = {
    id: 'fixture:relay',
    contribution: {
      id: 'relay',
      label: 'Relay',
      baseProtocol: 'openai-compatible',
      declarative: {
        extraBody: { vendor: { tuning: 2 } },
        omitParameters: ['temperature'],
        reasoningFieldMap: { requestField: 'effort', responseDeltaField: 'thought_delta', responseMessageField: 'thought' },
        toolSchemaPolicy: { stripStrict: true, stripDollarSchema: true, stripAdditionalProperties: true },
      },
    },
    assertCurrent() {},
  }

  beforeEach(() => {
    adapterMocks.transportActive = false
    adapterMocks.fork.mockReset()
  })

  it.each(['openai-compatible', 'anthropic-messages'] as const)('renames only an existing output budget for %s', async baseProtocol => {
    const runner = createProviderAdapterRunner({
      ...adapter,
      contribution: {
        ...adapter.contribution,
        baseProtocol,
        declarative: { outputLimitField: 'limit' },
      },
    })
    for (const field of ['max_tokens', 'max_completion_tokens']) {
      expect((await runner.transformRequest({ [field]: 117 }, false, 'm')).body).toEqual({ limit: 117 })
    }
    expect((await runner.transformRequest({}, false, 'm')).body).toEqual({})
    runner.dispose()
  })

  it('lets an idle VM close cleanly through turn cancellation and kills a busy/pre-spawn VM only once', async () => {
    class Utility extends EventEmitter { pid?: number; postMessage = vi.fn(); kill = vi.fn() }
    const normal = new Utility(), turn = new AbortController()
    normal.pid = 10; adapterMocks.fork.mockReturnValue(normal)
    const idle = new ProviderAdapterProcess('', turn.signal)
    const ready = idle.invoke('transformRequest', {})
    normal.emit('message', { type: 'ready' }); normal.emit('message', { type: 'pure_transform_ready', hooks: [] })
    await ready
    idle.dispose(); turn.abort(); idle.dispose()
    expect(normal.postMessage.mock.calls.filter(([message]) => message.type === 'close_pure_transform')).toHaveLength(1)
    normal.emit('message', { type: 'pure_transform_closed' }); normal.emit('exit', 0)
    expect(normal.kill).not.toHaveBeenCalled()
    for (const spawned of [false, true]) {
      const child = new Utility(), cancel = new AbortController()
      adapterMocks.fork.mockReturnValue(child)
      const guest = new ProviderAdapterProcess('', cancel.signal)
      const pending = guest.invoke('transformRequest', {})
      if (spawned) {
        child.pid = 20; child.emit('spawn'); child.emit('message', { type: 'ready' })
        child.emit('message', { type: 'pure_transform_ready', hooks: ['transformRequest'] })
        await Promise.resolve()
      }
      cancel.abort(new Error('cancel worker')); guest.dispose()
      if (!spawned) { expect(child.kill).not.toHaveBeenCalled(); child.pid = 21; child.emit('spawn') }
      child.emit('exit', 1); guest.dispose()
      await expect(pending).rejects.toThrow('cancel worker')
      expect(child.kill).toHaveBeenCalledOnce()
    }
  })

  it('applies declarative parameters and projects schema keywords without changing user property names, defaults or the source', async () => {
    const runner = createProviderAdapterRunner(adapter)
    const schema = {
      type: 'object',
      $schema: 'dialect',
      additionalProperties: false,
      properties: {
        $schema: { type: 'object', additionalProperties: false, default: { additionalProperties: 'user data' } },
        additionalProperties: { type: 'array', items: { anyOf: [{ type: 'object', $schema: 'dialect' }, { type: 'string' }] } },
      },
    }
    const tool = { type: 'function', function: { name: 'inspect', strict: true, parameters: schema } }
    const result = await runner.transformRequest({ tools: [tool], reasoning_effort: 'high', temperature: 1 }, true, 'm')
    expect(result).toEqual({
      body: {
        vendor: { tuning: 2 },
        effort: 'high',
        tools: [{
          type: 'function',
          function: {
            name: 'inspect',
            parameters: {
              type: 'object',
              properties: {
                $schema: { type: 'object', default: { additionalProperties: 'user data' } },
                additionalProperties: { type: 'array', items: { anyOf: [{ type: 'object' }, { type: 'string' }] } },
              },
            },
          },
        }],
      },
      extraHeaders: {},
    })
    expect(schema).toHaveProperty('additionalProperties', false)
    expect(tool.function.strict).toBe(true)
    runner.dispose()

    const anthropicRunner = createProviderAdapterRunner({
      id: 'fixture:claude-relay',
      contribution: {
        id: 'claude-relay',
        label: 'Claude Relay',
        baseProtocol: 'anthropic-messages',
        declarative: {
          extraBody: { relay_mode: 'compat' },
          omitParameters: ['cache_control'],
          reasoningFieldMap: { requestField: 'custom_thinking', responseDeltaField: 'thought_delta', responseMessageField: 'thought_summary' },
          toolSchemaPolicy: { stripStrict: true, stripDollarSchema: true, stripAdditionalProperties: true },
        },
      },
      assertCurrent() {},
    })
    const anthropicTool = { name: 'inspect', strict: true, input_schema: schema }
    const anthropicReq = await anthropicRunner.transformRequest({
      model: 'claude-sonnet-4-6',
      thinking: { type: 'enabled', budget_tokens: 2048 },
      cache_control: { type: 'ephemeral' },
      tools: [anthropicTool],
    }, true, 'claude-sonnet-4-6')
    expect(anthropicReq).toEqual({
      body: {
        model: 'claude-sonnet-4-6',
        relay_mode: 'compat',
        custom_thinking: { type: 'enabled', budget_tokens: 2048 },
        tools: [{
          name: 'inspect',
          input_schema: {
            type: 'object',
            properties: {
              $schema: { type: 'object', default: { additionalProperties: 'user data' } },
              additionalProperties: { type: 'array', items: { anyOf: [{ type: 'object' }, { type: 'string' }] } },
            },
          },
        }],
      },
      extraHeaders: {},
    })
    expect(await anthropicRunner.transformSseEvent('content_block_delta', JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { thought_delta: 'step 1' },
    }))).toEqual([{
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'step 1' },
    }])
    expect(await anthropicRunner.transformResponse(200, '{}', {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      thought_summary: 'summary',
      content: [{ type: 'text', text: 'done' }],
    })).toEqual({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'summary', signature: '' }, { type: 'text', text: 'done' }],
    })
    anthropicRunner.dispose()
  })

  it('maps streaming and complete reasoning, passes notifications and standard completions through, and checks active bindings', async () => {
    const assertCurrent = vi.fn()
    const runner = createProviderAdapterRunner({ ...adapter, assertCurrent })
    expect(runner.hasResponseTransform('transformSseEvent')).toBe(true)
    expect(runner.hasResponseTransform('transformResponse')).toBe(true)
    expect(runner.hasResponseTransform('transformError')).toBe(false)
    const chunk = { id: 'keep', choices: [{ index: 1, delta: { thought_delta: 'think', tool_calls: [{ index: 0 }] } }] }
    expect(await runner.transformSseEvent('delta', JSON.stringify(chunk))).toEqual([{ ...chunk, choices: [{ index: 1, delta: { reasoning_content: 'think', tool_calls: [{ index: 0 }] } }] }])
    expect(await runner.transformSseEvent(undefined, '[DONE]')).toBeUndefined()
    expect(await runner.transformSseEvent('heartbeat', 'ping')).toBeUndefined()
    expect(await runner.transformResponse(200, '{}', { choices: [{ message: { thought: 'think', content: 'answer' } }] }))
      .toEqual({ choices: [{ message: { reasoning_content: 'think', content: 'answer' } }] })
    expect(await runner.transformResponse(200, '{"choices":[{"message":{"thought":"parsed"}}]}'))
      .toEqual({ choices: [{ message: { reasoning_content: 'parsed' } }] })
    expect(await runner.transformError(401, 'bad')).toBeNull()
    assertCurrent.mockImplementation(() => { throw new Error('Disabled fixture') })
    await expect(runner.transformRequest({}, false, 'm')).rejects.toThrow(ProviderAdapterError)
    runner.dispose()
  })

  it('disposes QuickJS handles and contexts on normal completion, guest exceptions and compile failures', async () => {
    const module = new TestQuickJSWASMModule(await newQuickJSWASMModuleFromVariant(releaseSync))
    for (const source of ['function transformRequest(ctx) { return ctx.body }', 'exports.transformRequest = () => { throw new Error("bad field") }']) {
      const guest = openPureTransform(module, source)
      try {
        const call = () => guest.invoke('transformRequest', '{"body":{"model":"m"}}')
        if (source.startsWith('function')) expect(call()).toBe('{"model":"m"}')
        else expect(call).toThrow('bad field')
      } finally { guest.dispose() }
      module.assertNoMemoryAllocated()
    }
    expect(() => openPureTransform(module, 'const =')).toThrow()
    module.assertNoMemoryAllocated()
  })
})

describe('provider adapter transport', () => {
  const config = { provider: 'custom', apiKey: 'fixture-api-secret', model: 'fixture-model', baseUrl: 'http://localhost:1111/v1' }
  const signal = () => new AbortController().signal
  const open = () => ProviderAdapterTransport.open('fixture:dialect', signal(), config)
  const url = config.baseUrl + '/chat/completions'

  beforeEach(() => {
    vi.resetAllMocks()
    adapterMocks.transportActive = true
    adapterMocks.baseProtocol = 'openai-compatible'
    adapterMocks.revoke = undefined
    adapterMocks.hasHook.mockReturnValue(true)
  })

  afterEach(() => {
    adapterMocks.transportActive = false
    vi.unstubAllEnvs()
  })

  it('locks the SDK route and existing headers while exposing only redacted bodies to transforms', async () => {
    const adapter = await open()
    adapterMocks.invoke.mockImplementation((hook, ctx) => hook === 'transformRequest' ? {
      url: 'https://unused.invalid',
      body: { conversation: ctx.body },
      extraHeaders: { 'X-Dialect': 'v2', 'x-existing': 'override', 'Authorization': 'wrong', 'Proxy-Authorization': 'wrong', 'Host': 'unused.invalid' },
    } : { choices: [], converted: ctx.json })
    const observed = vi.fn()
    await adapter.prepare({ model: 'm', messages: [{ role: 'user', content: config.apiKey }], metadata: { [config.apiKey]: 'example' } }, observed)
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"echo":"fixture-api-secret, session-cookie, rotated-bearer"}', {
      headers: { 'Content-Length': '62', 'x-ratelimit-remaining-requests': '5', 'x-request-id': 'trace-1' },
    }))
    const response = await adapter.send(send, url, {
      headers: { Authorization: 'Bearer rotated-bearer', Cookie: 'sid=session-cookie', 'X-Existing': 'original', 'Content-Length': '11' },
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toBe(url)
    const init = send.mock.calls[0][1]!
    const headers = new Headers(init.headers)
    expect(init.redirect).toBe('manual')
    expect(headers.get('authorization')).toBe('Bearer rotated-bearer')
    expect(headers.get('x-existing')).toBe('original')
    expect(headers.get('x-dialect')).toBe('v2')
    expect(headers.has('host') || headers.has('proxy-authorization') || headers.has('content-length')).toBe(false)
    expect(observed).toHaveBeenCalledTimes(1)
    expect(response.headers.get('x-request-id')).toBe('trace-1')
    expect(response.headers.get('x-ratelimit-remaining-requests')).toBe('5')
    expect(response.headers.has('content-length')).toBe(false)
    expect(await response.json()).toEqual({ choices: [], converted: { echo: '[redacted], [redacted], [redacted]' } })
    const inputs = JSON.stringify(adapterMocks.invoke.mock.calls)
    for (const secret of [url, config.apiKey, 'session-cookie', 'rotated-bearer', 'Authorization']) expect(inputs).not.toContain(secret)
    adapter.dispose()
  })

  it('preserves split UTF-8, CRLF, multiline data, event order and an explicit final SSE frame', async () => {
    const adapter = await open()
    adapterMocks.invoke.mockImplementation((hook, ctx) => {
      if (hook !== 'transformSseEvent') return undefined
      return ctx.event === 'part' ? { state: ctx.data, dataFrames: [{ text: ctx.data }] } : { dataFrames: [{ previous: ctx.state }, '[DONE]'] }
    })
    await adapter.prepare({ stream: true })
    const data = new TextEncoder().encode(': keepalive\r\nevent: part\r\ndata: 一\r\ndata: 二\r\n\r\nevent: end\ndata: {}')
    const body = new ReadableStream<Uint8Array>({ start(controller) { for (const byte of data) controller.enqueue(Uint8Array.of(byte)); controller.close() } })
    const response = await adapter.send(async () => new Response(body), url)
    expect(await response.text()).toBe('data: {"text":"一\\n二"}\n\ndata: {"previous":"一\\n二"}\n\ndata: [DONE]\n\n')
    adapter.dispose()
  })

  it('preserves error status and observes the rate headers even when an error transformer fails', async () => {
    const adapter = await open()
    adapterMocks.invoke.mockImplementation(hook => { if (hook === 'transformError') throw new Error('broken dialect') })
    const observe = vi.fn()
    await adapter.prepare({}, observe)
    const upstream = new Response('failure with ' + config.apiKey, { status: 429, headers: { 'retry-after': '10' } })
    await expect(adapter.send(async () => upstream, url)).rejects.toMatchObject({ name: 'ProviderAdapterError', message: expect.stringContaining('broken dialect') })
    expect(observe).toHaveBeenCalledWith(upstream)
    expect(adapterMocks.invoke.mock.calls.at(-1)).toEqual(['transformError', { status: 429, bodyText: 'failure with [redacted]' }])
    adapter.dispose()
  })

  it('passes through a request-only adapter response stream without reading it', async () => {
    const adapter = await open()
    adapterMocks.hasHook.mockReturnValue(false)
    await adapter.prepare({ stream: true })
    const response = new Response(': heartbeat\n\ndata: [DONE]\n\n')
    expect(await adapter.send(async () => response, url)).toBe(response)
    expect(response.bodyUsed).toBe(false)
    expect(await response.text()).toBe(': heartbeat\n\ndata: [DONE]\n\n')
    adapter.dispose()
  })

  it('interrupts a pending fetch as soon as its package is disabled and releases the subscription', async () => {
    const adapter = await open()
    await adapter.prepare({ stream: true })
    const pending = adapter.send((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    }), url)
    adapterMocks.revoke?.(new Error('unavailable fixture:dialect'))
    await expect(pending).rejects.toBe(adapter.unavailableError)
    expect(adapter.unavailableError?.message).toContain('unavailable fixture:dialect')
    adapter.dispose()
    expect(adapterMocks.release).toHaveBeenCalledOnce()
  })

  it('keeps image data redacted in VCR after a plugin moves it outside messages and suppresses inactive bindings before sending', async () => {
    const adapter = await open()
    vi.stubEnv('HBS_VCR_MODE', 'replay')
    adapterMocks.invoke.mockImplementation((hook, ctx) => hook === 'transformRequest' ? { payload: ctx.body } : undefined)
    adapterMocks.record.mockResolvedValue({ choices: [] })
    const providerConfig = { ...config, protocolAdapterId: 'fixture:dialect' }
    await createOpenAICompatibleHarnessCompletion(
      { baseURL: config.baseUrl } as OpenAI,
      { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } }] }] },
      { signal: signal(), adapter },
      { providerConfig, operation: 'unit' },
    )
    expect(adapterMocks.record).toHaveBeenCalledOnce()
    expect(adapterMocks.record.mock.calls[0][0].operation).not.toBe('unit')
    expect(JSON.stringify(adapterMocks.record.mock.calls[0][0].request)).toContain('[redacted:sha256:')
    expect(JSON.stringify(adapterMocks.record.mock.calls[0][0].request)).not.toContain('aW1hZ2U=')
    adapterMocks.current.mockImplementation(() => { throw new Error('disabled') })
    const send = vi.fn()
    await expect(adapter.send(send, url)).rejects.toThrow('disabled')
    expect(send).not.toHaveBeenCalled()
    adapter.dispose()
  })

  it('redacts replies recorded from a request-only adapter, including passthrough SSE', async () => {
    vi.stubEnv('HBS_VCR_MODE', 'record')
    adapterMocks.record.mockImplementation(async ({ create }: { create: () => Promise<AsyncIterable<object>> }) => {
      const frames = []
      for await (const frame of await create()) frames.push(frame)
      return frames
    })
    const adapter = await open()
    const client = { chat: { completions: { create: async function* () { yield { echo: config.apiKey } } } } } as unknown as OpenAI
    const result = await createOpenAICompatibleHarnessCompletion(
      client,
      { model: 'm', stream: true },
      { signal: signal(), adapter },
      { providerConfig: config, operation: 'unit' },
    )
    expect(result).toEqual([{ echo: '[redacted]' }])
    adapter.dispose()
  })

  it('formats Anthropic SSE event headers and error envelopes when baseProtocol is anthropic-messages', async () => {
    adapterMocks.baseProtocol = 'anthropic-messages'
    await expect(ProviderAdapterTransport.open('fixture:dialect', signal(), config, 'openai-compatible')).rejects.toThrow('Protocol mismatch')
    const adapter = await ProviderAdapterTransport.open('fixture:dialect', signal(), { ...config, provider: 'anthropic' }, 'anthropic-messages')
    adapterMocks.invoke.mockImplementation((hook, ctx) => {
      if (hook === 'transformSseEvent') {
        const parsed = JSON.parse(String(ctx.data))
        return { dataFrames: [parsed.packet, '[DONE]'] }
      }
      if (hook === 'transformError') {
        return { message: 'relay overloaded', code: 'overloaded_error' }
      }
      return undefined
    })
    await adapter.prepare({ stream: true })
    const sseBody = new TextEncoder().encode('data: {"packet":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}}\n\n')
    const streamRes = await adapter.send(async () => new Response(sseBody), 'https://relay.example.com/v1/messages')
    expect(await streamRes.text()).toBe('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n')

    await adapter.prepare({ stream: false })
    const errRes = await adapter.send(async () => new Response('upstream bad', { status: 529 }), 'https://relay.example.com/v1/messages')
    expect(await errRes.json()).toEqual({ type: 'error', error: { type: 'overloaded_error', message: 'relay overloaded' } })
    adapter.dispose()
  })
})
