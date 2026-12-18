// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { exportPersonalCommand, importPersonalCommand, parsePersonalCommand } from '@shared/commands/personalCommands'
import * as inspector from '../tools/mcp/mcp-server-inspector'
import { checkDependency } from './capability-registry'
import { getExtensionManager } from './extension-manager-instance'
import { configureDefaultHostMcpTrustedRuntimeAuthority } from '../tools/mcp/mcp-trusted-runtime-authority'
import { installRuntimeLocaleGuardHostPorts } from '../harness/runtime-control/runtime-locale-guard'
import { closeAllSessionMcpConnections } from '../tools/mcp/mcp-session-connections'
import { closeDatabase, getDb } from '../persistence/database/app-database'
import { manageCapabilities, exportDocument } from './capability-management'
import { executePublicCapability, inspectPublicCapability, listDiscoverableCapabilities } from './public-capabilities'
import { PluginManagementService } from './plugin-management'
import { parseCapabilityProvider, transform, verifyExamples } from './capability-contract'
import { compatibleAddition, serviceShape } from './capability-service'
import { capabilityStore, mergeProvider } from './capability-store'
import { editPersonalCommand } from '../assets/personal-command-store'
import { managePersonalAutomation } from './personal-automation'
import { deliverPersonalAutomation, deliverPersonalEvent, hasPersonalEvent, inPersonalScope, recoverPersonalAutomations } from './personal-runtime'
import { installScheduledTaskService } from '../harness/schedules/scheduled-task-service'
import { AgentHookRuntime } from '../harness/hooks/agent-hook-runtime'
import { buildMcpExample } from '../../../examples/extensions/mcp-only/build.mjs'
import template from '../../../examples/extensions/character-service/captions.json'
import examples from '../../../examples/extensions/character-service/fixtures.json'
import characterManifest from '../../../examples/extensions/character-service/plugin.json'

const state = vi.hoisted(() => ({
  root: '',
  mockCapabilityService: false,
  submit: vi.fn<(signal: AbortSignal) => Promise<unknown>>(),
}))

vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => state.root }))
vi.mock('../config/config-store', async (original) => ({
  ...(await original<typeof import('../config/config-store')>()),
  loadConfig: () => ({
    localSpace: state.mockCapabilityService ? {} : { profileAssetRoot: path.join(state.root, 'assets') },
    mcpProtocolPolicies: {},
  }),
}))
vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
}).electronMock)
vi.mock('../tools/runtime-command/runtime-command-broker-client', async (importOriginal) => {
  const original = await importOriginal<typeof import('../tools/runtime-command/runtime-command-broker-client')>()
  return {
    ...original,
    createRuntimeCommandBrokerClient: () =>
      original.createRuntimeCommandBrokerClient({
        paths: original.createProductionRuntimeCommandBrokerPathResolver({
          isPackaged: false,
          moduleDir: path.join(process.cwd(), 'electron/services'),
          localAppData: state.root,
        }),
      }),
  }
})
vi.mock('./capability-service', async (original) => {
  const actual = await original<typeof import('./capability-service')>()
  return {
    ...actual,
    resolveService: (...args: Parameters<typeof actual.resolveService>) =>
      state.mockCapabilityService ? ({ identity: 'test-service' } as ReturnType<typeof actual.resolveService>) : actual.resolveService(...args),
    inspectService: async (...args: Parameters<typeof actual.inspectService>) =>
      state.mockCapabilityService
        ? ({
            identity: 'test-service',
            fingerprint: 'test-tool',
            schema: { inputSchema: { type: 'object' }, outputSchema: { type: 'object', properties: { characters: {} } } },
          } as Awaited<ReturnType<typeof actual.inspectService>>)
        : actual.inspectService(...args),
    callService: async (...args: Parameters<typeof actual.callService>) => {
      if (!state.mockCapabilityService) return actual.callService(...args)
      const [, , , signal, current, check, beforeSubmit] = args
      await check?.()
      current()
      beforeSubmit?.()
      return state.submit(signal)
    },
  }
})

const artifactRoot = path.resolve('.tmp/test-artifacts')
const reader = path.resolve('examples/extensions/character-reader')

describe('public capabilities end-to-end contracts, drafts, and personal automations', () => {
  let directory: string

  beforeEach(async () => {
    state.mockCapabilityService = false
    await fs.mkdir(artifactRoot, { recursive: true })
    directory = await fs.mkdtemp(path.join(artifactRoot, 'contract-'))
    state.root = path.join(directory, 'first')
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(state.root, 'space'))
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    installRuntimeLocaleGuardHostPorts()
  })

  afterEach(async () => {
    await closeAllSessionMcpConnections()
    await closeDatabase()
    vi.unstubAllEnvs()
    if (path.dirname(directory) === artifactRoot) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 })
  })

  const service = () => buildMcpExample(path.join(directory, 'service'), path.resolve('examples/extensions/character-service'))

  async function bind(key: string, id: string, clientId: string, verify = false) {
    const view = await manageCapabilities({ action: 'list' })
    const o = view.options.find((entry) => entry.key === key)!
    const c = view.consumers.find((entry) => entry.id === id && entry.installationId === clientId && !entry.taskId)!
    const ref = { key, revision: o.revision }
    await manageCapabilities(verify ? { action: 'verify', ...ref, examples } : { action: 'check', ...ref })
    const request = { action: 'grant', ...ref, client: c.key, caller: c.revision }
    await manageCapabilities(request)
    return { ...request, previous: key }
  }

  it('calls a separately installed provider via a document, isolates receipts and invalidates a grant', async () => {
    const manager = getExtensionManager()
    const producer = await manager.installDirectory(await service())
    const consumer = await manager.installDirectory(reader)
    expect([...(producer.diagnostics ?? []), ...(consumer.diagnostics ?? [])]).toEqual([])
    const { url } = await manager.readAppDocument(consumer.id, 'reader')
    const run = (type: string, data = {}) =>
      manager.advancedRequest(consumer.id, 'reader', url, { type: 'capability:' + type, id: 'cast', operationId: 'one', ...data })
    expect(await run('inspect')).toMatchObject({ available: false })
    await expect(run('run', { data: { text: 'Hello' } })).rejects.toThrow()
    const grant = await bind(producer.id + '/lines', 'cast', consumer.id)
    const data = { text: '林舟：喂\n阿月：好' }
    expect(await run('run', { data })).toMatchObject({ status: 'running' })
    await expect(run('run', { data: { text: 'different' } })).rejects.toThrow('request_conflict')
    await expect(manager.advancedRequest(producer.id, 'reader', url, { type: 'capability:list' })).rejects.toThrow()
    await vi.waitFor(async () => expect(await run('status')).toMatchObject({ status: 'ready', value: { characters: ['林舟', '阿月'] } }), { timeout: 15000 })
    expect(await run('ack')).toMatchObject({ status: 'delivered' })
    expect(getDb().prepare("SELECT kind,requests FROM agent_usage_facts WHERE capability='character-service:speakers'").all()).toEqual([{ kind: 'operation', requests: 0 }])
    expect(await run('run', { data })).toMatchObject({ status: 'delivered' })
    await manageCapabilities({ ...grant, action: 'revoke' })
    await expect(run('status')).rejects.toThrow('unknown_request')
    await expect(run('run', { data })).rejects.toThrow('revoked')

    const chat = { installationId: '@chat', appId: '@chat', taskId: '', publicCapability: 'character-service:speakers' }
    const agent = new PluginManagementService({ manager: getExtensionManager, stagingRoot: directory, changed: () => {} })
    const context = { sessionId: 'verified', invocationId: 'call', assertCurrent() {}, approve: vi.fn(async () => ({ approved: true as const })) }
    await bind(producer.id + '/lines', chat.publicCapability, '@chat')
    const call = () => agent.execute({ action: 'capability', request: { action: 'call', id: chat.publicCapability, dataJson: JSON.stringify(data) } }, context)
    expect(await call()).toMatchObject({ status: 'completed', capabilities: { characters: ['林舟', '阿月'] } })
    expect(context.approve).toHaveBeenCalledTimes(1)

    const manifest = path.join(directory, 'service', 'plugin.json')
    const doc = JSON.parse(await fs.readFile(manifest, 'utf8'))
    doc.extensions['com.hongbaoshu'].displayName = 'Cosmetic'
    await fs.writeFile(manifest, JSON.stringify(doc))
    await manager.updateDirectory(producer.id, path.dirname(manifest))
    expect(inspectPublicCapability(chat)).toMatchObject({ available: true })
    doc.extensions['com.hongbaoshu'].contributes.capabilityProviders[0].effects = ['write']
    await fs.writeFile(manifest, JSON.stringify(doc))
    await manager.updateDirectory(producer.id, path.dirname(manifest))
    expect(inspectPublicCapability(chat)).toMatchObject({ available: false, reason: 'provider_changed' })
    expect((await call()).status).toBe('failed')
  }, 30000)

  it('creates an approved agent draft, exports, imports into clean storage, verifies logical dependency and rebinds', async () => {
    const dir = await service()
    const agent = new PluginManagementService({ manager: getExtensionManager, stagingRoot: directory, changed: () => {} })
    const context = { sessionId: 'test', invocationId: 'op', assertCurrent() {}, approve: vi.fn(async () => ({ approved: true as const })) }
    expect(await agent.execute({ action: 'capability', request: { action: 'draft', providerJson: JSON.stringify(template) } }, context)).toMatchObject({ status: 'completed', saved: true })
    expect(context.approve).toHaveBeenCalledTimes(1)
    const params = { ids: ['captions'], slug: 'captions' }
    const preview = await manageCapabilities({ action: 'preview', ...params })
    const saved = await manageCapabilities({ action: 'export', ...params, content: preview.export!.content })
    const folder = saved.export!.directory!
    expect(await fs.readdir(folder)).toEqual(['plugin.json'])
    expect(saved.export!.content).not.toContain(directory)
    await closeDatabase()
    state.root = path.join(directory, 'second')
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(state.root, 'space'))
    const manager = getExtensionManager()
    const pkg = await manager.installDirectory(folder)
    expect(pkg.diagnostics).toEqual([])
    const key = pkg.id + '/captions'
    expect(await manageCapabilities({ action: 'list' })).toMatchObject({ drafts: [], options: [{ key, reason: 'missing_target' }] })
    const target = await manager.installDirectory(dir)
    const scope = { installationId: '@chat', appId: '@chat', taskId: 'transcribe_media', publicCapability: 'speech.transcribe' }
    expect(inspectPublicCapability(scope).reason).toBe('unbound')
    await bind(key, scope.publicCapability, '@chat', true)
    const args = { ...scope, media: [{ name: 'test.wav', bytes: Buffer.from('RIFF0000WAVE'), mimeType: 'audio/wav' }], data: { timestamps: 'segment' }, signal: new AbortController().signal, assertCurrent() {} }
    expect(await executePublicCapability(args)).toEqual(examples[0].expected)
    await expect(executePublicCapability({ ...args, localOnly: true })).rejects.toThrow('local_unverified')
    await manager.setEnabled(target.id, false)
    expect(inspectPublicCapability(scope)).toMatchObject({ available: false, reason: 'target_disabled' })
    await expect(executePublicCapability(args)).rejects.toThrow('target_disabled')
  }, 30000)

  it('uses a locally selected profile service without mounting it or exporting the binding', async () => {
    const source = await service()
    const assetRoot = path.join(state.root, 'assets')
    vi.stubEnv('HBS_PROFILE_ASSET_ROOT', assetRoot)
    await fs.mkdir(path.join(assetRoot, 'mcp'), { recursive: true })
    const entry = path.join(assetRoot, 'mcp', 'sample-voice.json')
    const asset = {
      id: 'sample-voice', kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'Example', source: 'local',
      scope: 'global', enabled: true, transport: 'stdio', command: 'node', args: [path.join(source, 'runtime', 'server.cjs')],
    }
    await fs.writeFile(entry, JSON.stringify(asset))
    const provider = { ...template, target: { ...template.target, server: asset.id, packageId: '@profile' } }
    expect((await manageCapabilities({ action: 'draft', provider })).options[0].reason).toBe('needs_check')
    await bind('local/captions', 'speech.transcribe', '@chat', true)
    const scope = { installationId: '@chat', appId: '@chat', taskId: 'transcribe_media', publicCapability: 'speech.transcribe' }
    expect(await executePublicCapability({ ...scope, media: [{ name: 'test.wav', bytes: Buffer.from('RIFF0000WAVE'), mimeType: 'audio/wav' }], data: { timestamps: 'segment' }, signal: new AbortController().signal, assertCurrent() {} })).toEqual(examples[0].expected)
    await fs.writeFile(entry, JSON.stringify({ ...asset, enabled: false }))
    expect(inspectPublicCapability(scope).available).toBe(false)
  }, 30000)

  it('requires approval for service drift, enforces additive repair rules, and guards draft exports & projections', async () => {
    const manager = getExtensionManager()
    const producer = await manager.installDirectory(await service())
    const key = producer.id + '/lines'
    const scope = { installationId: '@chat', appId: '@chat', taskId: '', publicCapability: 'character-service:speakers' }
    const permission = await bind(key, scope.publicCapability, '@chat')
    const original = inspector.inspectMcpServer
    let changed = false
    const spy = vi.spyOn(inspector, 'inspectMcpServer').mockImplementation(async (...params) => {
      const found = await original(...params)
      const tool = found.tools.find((t) => t.name === 'speakers')!
      const schema = tool.inputSchema
      if (!isJsonObject(schema) || !isJsonObject(schema.properties)) throw new Error('missing fixture schema')
      tool.inputSchema = { ...schema, properties: { ...schema.properties, locale: { type: 'string' } } }
      if (changed) tool.description = 'Different semantic units'
      return found
    })
    const call = () => executePublicCapability({ ...scope, assertCurrent() {}, signal: new AbortController().signal, data: { text: 'A: hello' } })
    try {
      await expect(call()).rejects.toThrow('review_optional_fields')
      await manageCapabilities({ ...permission, automatic: true })
      expect(await call()).toEqual({ characters: ['A'] })
      const view = await manageCapabilities({ action: 'list' })
      expect(view.options.find((o) => o.key === key)?.repaired).toBe(true)
      const client = view.consumers.find((c) => c.key === permission.client)!
      const option = view.options.find((o) => o.key === key)!
      const reverse = { ...client, installationId: producer.id, selected: 'reverse', reason: undefined }
      expect(() => checkDependency({ ...view, consumers: [reverse], options: [option, { ...option, key: 'reverse', targetId: client.installationId }] }, client, option)).toThrow('dependency_cycle')
      changed = true
      await expect(call()).rejects.toThrow('service_changed')
      expect(inspectPublicCapability(scope).available).toBe(false)
    } finally { spy.mockRestore() }

    // Strictly additive optional inputs
    const oldSchema = { type: 'object', required: ['audio'], properties: { audio: { type: 'string' } } }
    const expanded = { ...oldSchema, properties: { ...oldSchema.properties, language: { type: 'string' } } }
    const baseShape = serviceShape(oldSchema, 'seconds')
    expect(compatibleAddition(baseShape, serviceShape(expanded, 'seconds'))).toBe(true)
    expect(compatibleAddition(baseShape, serviceShape(expanded, 'milliseconds'))).toBe(false)
    expect(compatibleAddition(baseShape, serviceShape({ ...expanded, required: ['audio', 'language'] }, 'seconds'))).toBe(false)
    expect(compatibleAddition(baseShape, serviceShape({ ...expanded, properties: { ...expanded.properties, audio: { type: 'number' } } }, 'seconds'))).toBe(false)
    expect(compatibleAddition(baseShape, serviceShape({ ...expanded, properties: { recording: {}, language: {} } }, 'seconds'))).toBe(false)

    // Draft concurrency, undo, preview/export guards & projection sanitization
    const first = await manageCapabilities({ action: 'draft', provider: template })
    await expect(manageCapabilities({ action: 'draft', provider: template })).rejects.toThrow('draft_changed')
    const next = await manageCapabilities({ action: 'draft', revision: first.revisions.captions, provider: { ...template, title: 'Revised' } })
    expect((await manageCapabilities({ action: 'undo', id: 'captions', revision: next.revisions.captions })).drafts[0].title).toBe(template.title)
    await manageCapabilities({ action: 'draft', provider: { ...template, id: 'second' } })
    const params = { ids: ['captions', 'second'], slug: 'several' }
    const prepared = await manageCapabilities({ action: 'preview', ...params })
    expect(JSON.parse(prepared.export!.content).extensions['com.hongbaoshu'].contributes.capabilityProviders).toHaveLength(2)
    await expect(manageCapabilities({ action: 'export', ...params, content: 'wrong' })).rejects.toThrow('preview_changed')
    expect(await fs.readdir((await manageCapabilities({ action: 'export', ...params, content: prepared.export!.content })).export!.directory!)).toEqual(['plugin.json'])
    expect(() => exportDocument([parseCapabilityProvider({ ...template, id: 'profile', target: { ...template.target, packageId: '@profile' } })], 'unsafe')).toThrow('non_portable_target')

    const p = parseCapabilityProvider(template)
    verifyExamples(p, examples)
    expect(transform(p.output, { transcript: 'ok', segments: [{ content: 'a', start: 0, end: 0.25 }] })).toEqual({ text: 'ok', segments: [{ text: 'a', startMs: 0, endMs: 250 }] })
    for (const start of [-1, '0', null]) expect(() => transform(p.output, { transcript: 'ok', segments: [{ content: 'a', start, end: 1 }] })).toThrow()
    expect(() => parseCapabilityProvider({ ...p, input: { a: { from: 'constructor.x' } } })).toThrow()
    expect(() => parseCapabilityProvider({ ...p, input: { a: { from: 'x', script: 'return 1' } } })).toThrow()
    expect(() => parseCapabilityProvider({ ...p, input: { a: { from: 'x', convert: 'frames-ms' } } })).toThrow()
    expect(() => verifyExamples(p, [{ ...examples[0], expected: { text: 'wrong', segments: [] } }])).toThrow()
    for (const v of ['C:\\test\\x', 'Bearer token', 'file:///tmp/data']) expect(() => exportDocument([{ ...p, input: { x: { literal: v } } }], 'x')).toThrow()
    const merged = mergeProvider({ ...p, aliases: ['old'] }, { ...p, aliases: ['new'], title: 'my title' }, { ...p, aliases: ['old', 'next'], purpose: 'new' })
    expect(merged.provider).toMatchObject({ aliases: ['next', 'new'], purpose: 'new', title: 'my title' })
    expect(mergeProvider(p, { ...p, version: '2' }, { ...p, version: '3' }).conflicts).toEqual(['version'])
  }, 30000)

  it('rebinds an imported personal consumer in a clean profile and admits each event, schedule or request once', async () => {
    const source = await service()
    let now = Date.now()
    const install = () =>
      installScheduledTaskService(
        {
          database: getDb, now: () => now, onError: vi.fn(),
          deliver(task, key) { expect(deliverPersonalAutomation(task, key)).toBe(true); expect(deliverPersonalAutomation(task, key)).toBe(true) },
        },
        recoverPersonalAutomations,
      )
    const command = parsePersonalCommand({
      kind: 'personal-command', schemaVersion: 1, id: 'cast', name: '名单', version: '1', source: 'local', scope: 'global', enabled: true,
      action: { kind: 'capability', name: 'character-service:speakers', version: 1 }, input: 'arguments', output: 'owner',
      placements: ['slash'], parameters: [], aliases: ['名单'], triggers: ['manual', 'event', 'schedule'],
    })
    const serialized = exportPersonalCommand(command), sample = '林舟：喂\n阿月：好'
    let clock = install()
    try {
      for (const second of [false, true]) {
        if (second) {
          clock.shutdown(); await closeAllSessionMcpConnections(); await closeDatabase()
          state.root = path.join(directory, 'second')
          vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(state.root, 'space'))
          clock = install()
        }
        vi.stubEnv('HBS_PROFILE_ASSET_ROOT', path.join(state.root, 'assets'))
        const manager = getExtensionManager(), producer = await manager.installDirectory(source), option = producer.id + '/lines'
        const asset = second ? { ...importPersonalCommand(serialized, 'cast', 'global'), enabled: true } : command
        const { revision: savedRevision } = (await editPersonalCommand({ workspacePath: null, id: asset.id, asset, expectedRevision: null }))!
        const call = (action: string, extra: Record<string, unknown> = {}) => managePersonalAutomation({ asset, workspacePath: null, action, ...extra })
        const pre = await call('inspect')
        expect(pre).toMatchObject({ bound: false, receipts: [] })
        expect(pre.options).toContainEqual(expect.objectContaining({ key: option, reason: 'needs_check' }))
        expect(clock.list()).toEqual([])
        await expect(call('run', { revision: pre.revision, requestId: 'forbidden' })).rejects.toThrow()
        const view = await manageCapabilities({ action: 'list' })
        await manageCapabilities({ action: 'check', key: option, revision: view.options.find((o) => o.key === option)!.revision })
        const policy = second ? { option } : { option, data: sample, event: 'TurnEnd', schedule: { at: new Date(now + 60000).toISOString(), every_ms: 60000 } }
        const inspected = await call('inspect', { policy })
        expect(clock.list()).toEqual([]); expect(inspected.bound).toBe(false)
        const bound = await call('bind', { policy, revision: inspected.revision })
        expect(bound).toMatchObject({ bound: true, paused: false })
        expect(inspectPublicCapability({ installationId: '@chat', appId: '@chat', taskId: '', publicCapability: command.action.kind === 'capability' ? command.action.name : '' }).available).toBe(false)
        const operation = { revision: bound.revision, input: sample, requestId: 'send' }
        const first = await call('run', operation)
        expect(first.result).toMatchObject({ status: 'ready', value: { characters: ['林舟', '阿月'] } })
        expect((await call('run', operation)).result).toEqual(first.result)
        await expect(call('run', { ...operation, input: 'changed' })).rejects.toThrow('request_conflict')
        expect(getDb().prepare("SELECT kind,requests FROM agent_usage_facts WHERE capability='character-service:speakers'").all()).toEqual([{ kind: 'operation', requests: 0 }])
        if (second) {
          expect(clock.list()).toEqual([])
          await manager.setEnabled(producer.id, false); await manager.setEnabled(producer.id, true)
          await expect(call('run', operation)).rejects.toThrow()
          await manager.uninstall(producer.id); await manager.installDirectory(source)
          expect((await call('inspect')).bound).toBe(false)
          break
        }
        const hooks = new AgentHookRuntime({ read: () => [], completed: vi.fn(), personal: { has: hasPersonalEvent, deliver: deliverPersonalEvent } })
        const event = { event: 'TurnEnd' as const, sessionId: 's', turnId: 'one' }
        expect(hooks.hasHooks('TurnEnd')).toBe(true)
        await hooks.run(event); await hooks.run(event)
        await inPersonalScope('nested', () => hooks.run({ ...event, turnId: 'nested' }))
        hooks.dispose()
        await vi.waitFor(async () => expect((await call('inspect')).receipts.map((r) => r.status)).toEqual(['ready', 'ready']), { timeout: 15000 })
        const title = await editPersonalCommand({ workspacePath: null, id: asset.id, asset: { ...asset, name: '文案更新' }, expectedRevision: savedRevision })
        clock.shutdown(); await closeDatabase(); clock = install()
        expect(clock.list()).toMatchObject([{ status: 'active' }])
        now += 60000; clock.tick()
        await vi.waitFor(async () => expect((await call('inspect')).receipts.map((r) => r.status)).toEqual(['ready', 'ready', 'ready']), { timeout: 15000 })
        const paused = await call('pause', { revision: (await call('inspect')).revision })
        expect(clock.list()).toMatchObject([{ status: 'paused' }])
        await call('resume', { revision: paused.revision })
        expect(clock.list()).toMatchObject([{ status: 'active' }])
        const changed = { ...asset, input: 'none' }
        await editPersonalCommand({ workspacePath: null, id: asset.id, asset: changed, expectedRevision: title!.revision })
        expect(clock.list()).toMatchObject([{ status: 'paused' }])
        await expect(call('run', operation)).rejects.toThrow()
        await call('revoke', { asset: changed, revision: (await call('inspect', { asset: changed })).revision })
        expect(clock.list()).toEqual([])
      }
    } finally { clock.shutdown() }
  }, 60000)
})

describe('public capability delivery cancellation, lease validation, and crash durability', () => {
  const data = { text: 'Lin: hello' }
  const result = { characters: ['Lin'] }

  beforeEach(async () => {
    state.mockCapabilityService = true
    await fs.mkdir(artifactRoot, { recursive: true })
    state.root = await fs.mkdtemp(path.join(artifactRoot, 'public-delivery-'))
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(state.root, 'space'))
    state.submit.mockReset().mockResolvedValue(result)
  })

  afterEach(async () => {
    state.mockCapabilityService = false
    await closeDatabase()
    vi.unstubAllEnvs()
    if (path.dirname(state.root) === artifactRoot) await fs.rm(state.root, { recursive: true, force: true, maxRetries: 3 })
  })

  async function setup(write = false, audio = false) {
    const manager = getExtensionManager()
    const svcDir = path.join(state.root, 'service')
    await fs.mkdir(svcDir)
    const original = characterManifest.extensions['com.hongbaoshu'].contributes.capabilityProviders[0]
    const provider = { ...original, effects: [write ? 'write' : 'read'], ...(audio && { mediaTypes: ['audio/wav'], inputSchema: { type: 'object' } }) }
    await fs.writeFile(path.join(svcDir, 'plugin.json'), JSON.stringify({
      name: characterManifest.name, version: characterManifest.version,
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { capabilityProviders: [provider] } } },
    }))
    await fs.copyFile(path.resolve('examples/extensions/character-service/mcp.json'), path.join(svcDir, 'mcp.json'))
    const producer = await manager.installDirectory(svcDir)
    const clientDir = path.join(state.root, 'reader')
    await fs.cp(reader, clientDir, { recursive: true })
    if (audio) {
      const file = path.join(clientDir, 'plugin.json')
      const client = JSON.parse(await fs.readFile(file, 'utf8'))
      client.extensions['com.hongbaoshu'].contributes.consumesCapabilities[0].mediaTypes = ['audio/wav']
      await fs.writeFile(file, JSON.stringify(client))
    }
    const client = await manager.installDirectory(clientDir)
    const key = producer.id + '/lines'
    const view = await manageCapabilities({ action: 'list' })
    const option = view.options.find((o) => o.key === key)!
    expect(listDiscoverableCapabilities()).toContainEqual(expect.objectContaining({ id: 'character-service:speakers', status: 'needs_config' }))
    await manageCapabilities({ action: 'check', key, revision: option.revision })
    const bind = async (action = 'grant') => {
      const current = await manageCapabilities({ action: 'list' })
      const owner = current.consumers.find((c) => c.installationId === client.id && !c.taskId && c.id === 'cast')!
      return manageCapabilities({ action, key, revision: option.revision, caller: owner.revision, client: owner.key, ...(owner.selected && { previous: owner.selected }) })
    }
    await bind()
    let nextInstance = 0
    const page = async () => {
      const { url } = await manager.readAppDocument(client.id, 'reader', { instanceId: 'reader-' + ++nextInstance })
      return {
        send: (method: string, extra = {}) => manager.advancedRequest(client.id, 'reader', url, { type: 'capability:' + method, id: 'cast', operationId: 'same', ...extra }),
        lease: async (file: string) => (await manager.grantDroppedFileLeases(client.id, 'reader', url, [file], () => {}))[0].leaseId,
        close: () => manager.closeAppDocument(client.id, 'reader', url),
      }
    }
    return { manager, client, producer, clientDir, page, bind, ...(await page()) }
  }

  function defer() {
    let resolve!: (value: unknown) => void
    state.submit.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
    return () => resolve({ characters: ['Late'] })
  }

  it.each([false, true])('cancels exactly once and preserves uncertain writes (write=%s)', async (write) => {
    const { send } = await setup(write)
    const done = defer()
    await expect(send('run', { data, installationId: 'spoof' })).rejects.toThrow('not_authorized')
    await send('run', { data })
    await vi.waitFor(() => expect(state.submit).toHaveBeenCalledOnce())
    const status = write ? 'unknown' : 'cancelled'
    expect(await send('cancel')).toMatchObject({ status })
    expect(state.submit.mock.calls[0][0].aborted).toBe(true)
    done()
    await new Promise((resolve) => setImmediate(resolve))
    expect(await send('run', { data })).toMatchObject({ status })
    await expect(send('run', { data: { text: 'other' } })).rejects.toThrow('request_conflict')
    expect(state.submit).toHaveBeenCalledOnce()
  })

  it('never lets a withdrawn delivery overwrite a later attempt using the same operation id', async () => {
    const { bind, send } = await setup()
    const old = defer()
    await send('run', { data })
    await vi.waitFor(() => expect(state.submit).toHaveBeenCalledOnce())
    await bind('revoke')
    expect(state.submit.mock.calls[0][0].aborted).toBe(true)
    expect(capabilityStore().all('delivery')).toEqual([])
    await bind()
    const newer = defer()
    await send('run', { data })
    await vi.waitFor(() => expect(state.submit).toHaveBeenCalledTimes(2))
    old()
    await new Promise((resolve) => setImmediate(resolve))
    expect(await send('status')).toMatchObject({ status: 'running' })
    expect(await send('cancel')).toMatchObject({ status: 'cancelled' })
    expect(state.submit.mock.calls[1][0].aborted).toBe(true)
    newer()
  })

  it('retires pending calls on provider disable and isolates retained data from a same-id reinstall', async () => {
    const { bind, manager, producer, client, clientDir, page, send } = await setup()
    const release = defer()
    await send('run', { data })
    await vi.waitFor(() => expect(state.submit).toHaveBeenCalledOnce())
    await manager.setEnabled(producer.id, false)
    expect(state.submit.mock.calls[0][0].aborted).toBe(true)
    release()
    await expect(send('status')).rejects.toThrow('unknown_request')
    await manager.setEnabled(producer.id, true)
    const op = { operationId: 'ready' }
    await send('run', { ...op, data })
    await vi.waitFor(async () => expect(await send('status', op)).toMatchObject({ status: 'ready', value: result }))
    await manager.uninstall(client.id, { keepData: true, assertCurrent() {} })
    const again = await manager.installDirectory(clientDir)
    expect(again.id).toBe(client.id)
    const next = await page()
    await expect(next.send('status', op)).rejects.toThrow('unknown_request')
    await expect(next.send('run', { ...op, data })).rejects.toThrow('consumer_changed')
    await bind()
    await expect(next.send('status', op)).rejects.toThrow('unknown_request')
    await next.send('run', { ...op, data })
    await vi.waitFor(async () => expect(await next.send('status', op)).toMatchObject({ status: 'ready' }))
    await manager.uninstall(client.id, { keepData: false, assertCurrent() {} })
    expect(capabilityStore().all('delivery')).toEqual([])
    expect(capabilityStore().all('grant')).toEqual([])
    expect(capabilityStore().all('evidence')).toHaveLength(1)
  })

  it('retains unknown outcomes and malformed receipts without dispatch after reopening SQLite', async () => {
    const { send } = await setup(true)
    const release = defer()
    await send('run', { data })
    await vi.waitFor(() => expect(state.submit).toHaveBeenCalledOnce())
    await closeDatabase()
    release()
    expect(await send('status')).toMatchObject({ status: 'unknown', reason: 'completion_unknown' })
    expect(await send('run', { data })).toMatchObject({ status: 'unknown' })
    getDb().prepare("UPDATE plugin_capability_state SET document='{' WHERE kind='delivery'").run()
    await expect(send('run', { data })).rejects.toThrow('request_conflict')
    expect(getDb().prepare("SELECT document FROM plugin_capability_state WHERE kind='delivery'").pluck().get()).toBe('{')
    expect(state.submit).toHaveBeenCalledOnce()
  })

  it('does not submit stale or foreign leases, and discards a late result after the file is replaced', async () => {
    const { page, send, lease, close } = await setup(false, true)
    const filename = path.join(state.root, 'clip.wav'), bytes = Buffer.from('RIFF1234WAVE1234')
    await fs.writeFile(filename, bytes)
    const id = await lease(filename)
    const another = await page()
    expect(await another.lease(filename)).not.toBe(id)
    await another.send('run', { operationId: 'foreign', data, leaseIds: [id] })
    await vi.waitFor(async () => expect(await another.send('status', { operationId: 'foreign' })).toMatchObject({ status: 'failed', reason: 'lease_expired' }))
    await fs.writeFile(filename, 'replaced')
    await send('run', { operationId: 'stale', data, leaseIds: [id] })
    await vi.waitFor(async () => expect(await send('status', { operationId: 'stale' })).toMatchObject({ reason: 'lease_expired' }))
    expect(state.submit).not.toHaveBeenCalled()
    await fs.writeFile(filename, bytes)
    const release = defer()
    await send('run', { data, leaseIds: [await lease(filename)] })
    await vi.waitFor(() => expect(state.submit).toHaveBeenCalledOnce())
    await fs.writeFile(filename, 'changed in flight')
    release()
    await vi.waitFor(async () => expect(await send('status')).toMatchObject({ status: 'failed', reason: 'lease_expired' }))
    close()
    await expect(send('status')).rejects.toThrow()
  })

  it('does not re-submit a personal capability after an uncertain write, including restart', async () => {
    vi.stubEnv('HBS_PROFILE_ASSET_ROOT', path.join(state.root, 'assets'))
    const { producer } = await setup(true)
    const asset = parsePersonalCommand({
      kind: 'personal-command', schemaVersion: 1, id: 'cast', name: '提取', version: '1', source: 'local', scope: 'global', enabled: true,
      action: { kind: 'capability', name: 'character-service:speakers', version: 1 }, input: 'arguments', output: 'owner',
      placements: ['slash'], parameters: [], aliases: [], triggers: ['manual'],
    })
    await editPersonalCommand({ workspacePath: null, id: asset.id, asset, expectedRevision: null })
    const call = (action: string, extra: Record<string, unknown> = {}) => managePersonalAutomation({ asset, workspacePath: null, action, ...extra })
    const policy = { option: producer.id + '/lines' }
    const first = await call('inspect', { policy })
    await expect(call('run', { policy, revision: first.revision, input: 'test', requestId: 'a' })).rejects.toThrow()
    expect(state.submit).not.toHaveBeenCalled()
    const bound = await call('bind', { policy, revision: first.revision })
    const request = { revision: bound.revision, input: 'test', requestId: 'b' }
    state.submit.mockRejectedValueOnce(new Error('disconnected'))
    expect((await call('run', request)).result).toMatchObject({ status: 'unknown' })
    expect(state.submit).toHaveBeenCalledOnce()
    await closeDatabase()
    expect(await call('inspect')).toMatchObject({ paused: true, receipts: [{ status: 'unknown' }] })
    await expect(call('run', request)).rejects.toThrow()
    expect(state.submit).toHaveBeenCalledOnce()
  })
})
