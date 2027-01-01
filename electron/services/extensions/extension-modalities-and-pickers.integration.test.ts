// SPDX-License-Identifier: MPL-2.0
import fsSync, { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { HbsModelOption, HbsModelSelection } from '@hongbaoshu/frontend-api/plugin'
import { DEFAULT_OPENAI_LIVE_MODEL, DEFAULT_OPENAI_TTS_MODEL } from '@shared/contracts/voiceRouting'
import type { ModelPickerMenu } from '@shared/extensions/modelPicker'
import { parseAuxiliarySettings, updateCapabilityBinding } from '@shared/providers/auxiliaryRouting'
import { closeDatabase, createSession, getDb } from '../persistence/database/app-database'
import { loadConfig, updateConfig, type AppConfig } from '../config/config-store'
import { modalitySnapshot } from './background-modality-routing'
import { projectExtensionContributions } from './extension-manifest'
import { ExtensionManager } from './extension-manager'
import { getExtensionManager } from './extension-manager-instance'
import { ExtensionModalityBridge } from './extension-modality-bridge'
import { modalityProviderCandidates } from './extension-modality-provider'
import { ExtensionCommandPicker } from './extension-command-picker'
import { bindExtensionAgentDispatch } from './extension-agent-runtime'
import { extensionModelRoute } from './extension-agent-inference'
import { requestExtensionPrediction, type InstructionPredictionDependencies } from '../prediction/instruction-prediction-service'
import { extensionPredictionProfile, installInstructionPredictionStorageRoot, withPredictionStore } from '../prediction/instruction-prediction-store'
import { generateVideoArtifact, resolveVideoRoute, withGeneratedVideo } from '../tools/video-generation/runtime-video-generation-service'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../workspace/files/workspace-filesystem-authority-composition'
import { releaseMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'

const mocks = vi.hoisted(() => ({
  root: '',
  mode: 'default' as 'default' | 'modality-provider' | 'command-picker',
  configOverride: undefined as AppConfig | undefined,
  // Modality & prediction stubs
  tts: vi.fn(),
  stt: vi.fn(),
  image: vi.fn(),
  live: vi.fn(),
  audio: vi.fn(),
  endInput: vi.fn(),
  close: vi.fn(),
  // Modality-provider stubs
  mcpCall: vi.fn(),
  server: 'renderer',
  selected: 'plugin:hbs.test:studio',
  routes: [] as unknown[],
  videoBytes: Buffer.from('000000106674797069736f6d00000000', 'hex'),
  // Command-picker stubs
  safe: false,
  shared: true,
  revision: 'a',
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
  net: { fetch: globalThis.fetch },
}).electronMock)
vi.mock('../persistence/app-storage-paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../persistence/app-storage-paths')>()),
  resolveAppStorageBaseDir: () => mocks.root,
  resolveAppStorageBaseDirAsync: async () => mocks.root,
}))
vi.mock('../voice/runtime-voice-service', async (original) => ({
  ...(await original<typeof import('../voice/runtime-voice-service')>()),
  synthesizeSpeech: mocks.tts,
  transcribeSpeech: mocks.stt,
}))
vi.mock('../tools/image-generation/runtime-image-generation-service', async (original) => ({
  ...(await original<typeof import('../tools/image-generation/runtime-image-generation-service')>()),
  runRuntimeImageGeneration: mocks.image,
}))
vi.mock('../voice/live-voice-session-service', () => ({
  LiveVoiceSessionManager: class {
    startSession = mocks.live
    sendAudioChunk = mocks.audio
    sendAudioStreamEnd = mocks.endInput
    shutdownAll = mocks.close
  },
}))
vi.mock('../config/config-store', async (original) => {
  const actual = await original<typeof import('../config/config-store')>()
  return {
    ...actual,
    loadConfig: () => {
      if (mocks.configOverride) return mocks.configOverride
      if (mocks.mode === 'modality-provider') {
        return {
          providers: {},
          videoGenerationSettings: { execution: mocks.selected },
          model3dGenerationSettings: { execution: mocks.selected },
          auxiliaryRouting: { groups: [], tasks: {}, routes: mocks.routes },
        } as unknown as AppConfig
      }
      if (mocks.mode === 'command-picker') {
        return { appearance: { customizationSafeMode: mocks.safe } } as unknown as AppConfig
      }
      return actual.loadConfig()
    },
  }
})
vi.mock('./extension-manager-instance', () => {
  let cached: { root: string; owner: ExtensionManager } | undefined
  return {
    getExtensionManager: () => {
      if (mocks.mode === 'modality-provider') {
        return {
          readWorkbenchInstallations: () => [{
            id: 'i', installed: true, enabled: true,
            manifest: {
              id: 'hbs.test',
              contributes: {
                modalityProviders: [{
                  id: 'studio', label: 'Local studio', mcpServer: mocks.server, modalities: ['video', 'model3d'],
                  models: [{ id: 'v', label: 'V' }], capabilities: { imageReferences: false, firstLastFrameVideo: false },
                }],
              },
            },
          }],
          ownedServiceKeys: () => ['renderer'],
        } as unknown as ExtensionManager
      }
      const extRoot = path.join(mocks.root, 'extensions')
      if (!cached || cached.root !== extRoot) cached = { root: extRoot, owner: new ExtensionManager(extRoot) }
      return cached.owner
    },
  }
})
vi.mock('../harness/mcp/mcp-host-asset-registry', async (original) => {
  const actual = await original<typeof import('../harness/mcp/mcp-host-asset-registry')>()
  return {
    ...actual,
    resolveHostMcpServerToolBinding: (...args: Parameters<typeof actual.resolveHostMcpServerToolBinding>) =>
      mocks.mode === 'modality-provider'
        ? ({ asset: { enabled: true, transport: 'stdio', metadata: { extensionId: 'i' } } } as unknown as ReturnType<typeof actual.resolveHostMcpServerToolBinding>)
        : actual.resolveHostMcpServerToolBinding(...args),
    revalidateHostMcpServerToolBinding: (...args: Parameters<typeof actual.revalidateHostMcpServerToolBinding>) =>
      mocks.mode === 'modality-provider' ? true : actual.revalidateHostMcpServerToolBinding(...args),
    createHostMcpAssetProvenance: (...args: Parameters<typeof actual.createHostMcpAssetProvenance>) =>
      mocks.mode === 'modality-provider'
        ? ({} as ReturnType<typeof actual.createHostMcpAssetProvenance>)
        : actual.createHostMcpAssetProvenance(...args),
  }
})
vi.mock('../tools/mcp/mcp-server-lifecycle', async (original) => {
  const actual = await original<typeof import('../tools/mcp/mcp-server-lifecycle')>()
  return {
    ...actual,
    callManagedMcpTool: (...args: Parameters<typeof actual.callManagedMcpTool>) =>
      mocks.mode === 'modality-provider' ? mocks.mcpCall(...args) : actual.callManagedMcpTool(...args),
  }
})
vi.mock('../assets/personal-command-store', async (original) => {
  const actual = await original<typeof import('../assets/personal-command-store')>()
  return {
    ...actual,
    listPersonalCommands: async (...args: Parameters<typeof actual.listPersonalCommands>) => {
      if (mocks.mode !== 'command-picker') return actual.listPersonalCommands(...args)
      return {
        items: [{
          revision: mocks.revision,
          asset: {
            kind: 'personal-command', schemaVersion: 1, id: 'polish', version: '1', source: 'local', scope: 'global',
            aliases: [], enabled: true, parameters: [], name: '润色', input: 'arguments', output: 'draft',
            shareable: mocks.shared, action: { kind: 'template', template: '写作 $ARGUMENTS' }, placements: ['slash'], triggers: ['manual'],
          },
        }],
      } as unknown as Awaited<ReturnType<typeof actual.listPersonalCommands>>
    },
  }
})

const parent = path.resolve('.tmp/test-artifacts')

describe('extension model picker integration', () => {
  const source = path.resolve('examples/extensions/model-picker')
  const model = 'deepseek-chat', provider = 'private-channel'
  const channel = { localRuntime: { engine: 'compatible', startup: 'connect' } as const, defaultModel: model, modelAllowlist: [model], openaiProtocol: 'chat_completions' as const, baseUrl: 'http://127.0.0.1:5157/private/v1' }
  const scope = { purpose: 'dialogue', objectId: 'story', roleId: 'guide', inputTarget: 'reply', stateVersion: '1' }
  const query = { scope, parameters: ['thinkingTier'] }
  const open = { type: 'host-model:open', query, persist: true }
  const read = { type: 'model-picker:read', query }
  const list = { type: 'model-picker:list', query }
  const commit = (menu: ModelPickerMenu, mode = 'fixed') => ({ type: 'host-model:commit', token: menu.token, mode, candidate: menu.items[0]?.candidate })

  function configure(config: typeof channel & { modelPolicy?: { disabled?: boolean; hidden?: string[]; manualOnly?: string[] } } = channel) {
    updateConfig({ providers: { [provider]: config } })
  }

  beforeEach(() => {
    mocks.mode = 'default'
    vi.clearAllMocks()
    fsSync.mkdirSync(parent, { recursive: true })
    mocks.root = fsSync.mkdtempSync(path.join(parent, 'model-picker-'))
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(mocks.root, 'local-space'))
    configure()
  })

  afterEach(async () => {
    await closeDatabase()
    vi.unstubAllEnvs()
    if (path.dirname(mocks.root) !== parent) throw new Error('Invalid fixture')
    fsSync.rmSync(mocks.root, { recursive: true, force: true })
  })

  async function fixture() {
    const manager = getExtensionManager()
    const owner = await manager.installDirectory(source)
    const page = async (app = 'plain', instanceId?: string) => {
      const doc = await manager.readAppDocument(owner.id, app, { instanceId })
      const send = (input: unknown) => manager.advancedRequest(owner.id, app, doc.url, input)
      return {
        send, close: () => manager.closeAppDocument(owner.id, app, doc.url),
        menu: async (request: unknown = open) => await send(request) as ModelPickerMenu,
        turn: (modelBinding: unknown, extra = {}) => send({
          type: 'agent-runtime:run-turn',
          request: { modelBinding, inputText: 'fixture', roleInstructions: 'fixture', sessionKey: scope.objectId, ephemeral: true, ...extra },
        }),
      }
    }
    return { page, manager, owner }
  }

  it('separates chooser, restricted catalog, cancellation, local preferences and per-document execution', async () => {
    const { page } = await fixture()
    const main = await page(), custom = await page('custom')
    await expect(main.send(list)).rejects.toThrow()
    await expect(main.send({ type: 'model-picker:open', query })).rejects.toThrow()
    const options = await custom.send(list) as HbsModelOption[]
    expect(options).toMatchObject([{ source: 'local', available: true }])
    expect(JSON.stringify(options)).not.toMatch(/private-channel|127\.0\.0\.1|apiKey|credential|identity/u)
    await expect(main.send({ ...open, candidate: options[0].candidate })).rejects.toThrow()
    const preview = await custom.menu({ ...open, candidate: options[0].candidate })
    expect(preview.selected).toBe(options[0].candidate)
    await custom.send({ type: 'host-model:cancel', token: preview.token })
    await expect(custom.send(commit(preview))).rejects.toThrow()
    expect(await custom.send(read)).toBeNull()
    const binding = await main.send(commit(await main.menu())) as HbsModelSelection
    expect(binding).toMatchObject({ persistent: true, mode: 'fixed', available: true })
    expect(await custom.send(read)).toBeNull()
    await expect(custom.turn(binding)).rejects.toThrow()
    await expect(main.turn(binding, { modelId: 'api_other::any' })).rejects.toThrow('conflicts')
    await expect(main.turn(undefined)).rejects.toThrow()
    await expect(main.turn(binding, { sessionKey: 'other' })).rejects.toThrow('conflicts')
    await expect(main.turn({ ...binding, scope: { ...scope, roleId: 'other' } })).rejects.toThrow()
    await expect(main.turn({ ...binding, scope: { ...scope, stateVersion: '2' } })).rejects.toThrow()
    const events: string[] = []
    bindExtensionAgentDispatch(async (_id, _turn, request) => { events.push(extensionModelRoute(request).selectionId); return 'done' }, async () => {})
    await main.turn(binding); await main.turn(binding, { ephemeral: false })
    await vi.waitFor(() => expect(events).toEqual(['api_private-channel::deepseek-chat', 'api_private-channel::deepseek-chat']))
    await main.send({ type: 'model-picker:invalidate', inputTarget: scope.inputTarget })
    await expect(main.turn(binding)).rejects.toThrow()
    main.close()
    await expect(main.send(read)).rejects.toThrow()
    await closeDatabase()
    const again = await page()
    const restored = await again.send(read) as HbsModelSelection
    expect(restored.available).toBe(true); expect(restored.ref).not.toBe(binding.ref)
    await expect(again.turn(binding)).rejects.toThrow()
    expect(await again.send(commit(await again.menu({ ...open, persist: false }), 'match'))).toMatchObject({ mode: 'match', persistent: false })
    expect(await again.send(read)).toMatchObject({ mode: 'fixed', persistent: true })
  })

  it('blocks stale edits, disabled channels, changed endpoint and old installation grants', async () => {
    const { page, manager, owner } = await fixture()
    const first = await page(), second = await page('plain', 'second')
    const old = await first.menu()
    const binding = await second.send(commit(await second.menu()))
    await expect(first.send(commit(old))).rejects.toThrow()
    const pending = await first.menu()
    configure({ ...channel, modelPolicy: { disabled: true } })
    await expect(first.send(commit(pending))).rejects.toThrow()
    await expect(second.turn(binding)).rejects.toThrow()
    expect(await first.send(read)).toMatchObject({ available: false })
    configure()
    expect(await first.send(read)).toMatchObject({ available: true })
    configure({ ...channel, baseUrl: 'http://127.0.0.1:5359/v1' })
    expect(await first.send(read)).toMatchObject({ available: false })
    const replacement = await first.send(commit(await first.menu()))
    await manager.setEnabled(owner.id, false)
    await expect(first.turn(replacement)).rejects.toThrow()
    await manager.setEnabled(owner.id, true)
    const revived = await page()
    expect(await revived.send(read)).toBeNull()
    const fresh = await revived.send(commit(await revived.menu()))
    expect(fresh).toMatchObject({ persistent: true, available: true })
    await manager.uninstall(owner.id)
    const reinstalled = await manager.installDirectory(source)
    const doc = await manager.readAppDocument(reinstalled.id, 'plain')
    expect(await manager.advancedRequest(reinstalled.id, 'plain', doc.url, read)).toBeNull()
    await expect(manager.advancedRequest(reinstalled.id, 'plain', doc.url, {
      type: 'agent-runtime:run-turn', request: { modelBinding: fresh, sessionKey: scope.objectId, inputText: 'test', ephemeral: true },
    })).rejects.toThrow()
  })

  it('identifies fixed picker, role and routing dependencies without collecting plugin context', async () => {
    const { modelDependencies } = await import('../providers/catalog/model-dependencies')
    const { readModelDirectory } = await import('../providers/catalog/model-directory')
    const { page } = await fixture()
    const plain = await page()
    await plain.send(commit(await plain.menu()))
    const config = loadConfig()
    const identity = readModelDirectory(config, provider).find(item => item.model === model)?.targetId
    expect(identity).toBeTruthy()
    const auxiliaryRouting = parseAuxiliarySettings({ groups: [], tasks: {}, default: { mode: 'model', target: { provider, modelId: model } } })
    createSession({ id: 'bound', title: 'private', createdAt: 1, updatedAt: 1,
      metadata: { preferredModelId: 'api_' + provider + '::' + model } })
    getDb().exec('CREATE TABLE IF NOT EXISTS scheduled_tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, request_key TEXT UNIQUE NOT NULL, document_json TEXT NOT NULL)')
    getDb().prepare('INSERT INTO scheduled_tasks VALUES (?,?,?,?)').run('scheduled', 'bound', 'test', JSON.stringify({ status: 'active' }))
    const refs = modelDependencies(provider, new Map([[model, identity!]]), { ...config, auxiliaryRouting }, getDb, 'api_' + provider + '::' + model)
    expect(refs).toEqual([{ id: model, kinds: expect.arrayContaining(['plugin', 'profile', 'route', 'session', 'task']) }])
  })

  it('shares confirmed purpose routes, binds native live/TTS separately, and enforces route & tier separation', async () => {
    const { page, owner, manager } = await fixture()
    const plain = await page()
    const menu = await plain.menu()
    expect(menu.canSetPurpose).toBe(true)
    const binding = await plain.send({ ...commit(menu), savePurpose: true })
    expect(binding).toMatchObject({ mode: 'route', available: true })
    const config = loadConfig(), settings = parseAuxiliarySettings(config.auxiliaryRouting)
    const purposes = (modalitySnapshot(config)?.['text.generate']?.installations ?? []).filter((row) => row.installationId === owner.id && row.purposeId)
    expect(purposes).toHaveLength(2)
    const route = settings.routes?.find((item) => item.purposeId === purposes.find((p) => p.label.includes('宿主模型选择'))?.purposeId)
    expect(route).toMatchObject({ mode: 'model', target: { provider, modelId: model }, installationId: owner.id })
    expect(settings.routes).toHaveLength(1)
    expect(await page('custom').then((c) => c.send(read))).toBeNull()
    updateConfig({ auxiliaryRouting: updateCapabilityBinding(settings, { ...route!, mode: 'off' }) })
    await expect(plain.turn(binding)).rejects.toThrow()
    expect(await plain.send(read)).toMatchObject({ mode: 'route', available: false })
    expect((await plain.menu()).items).toHaveLength(0)

    // Declared requirements & authorized routes without starting model calls
    const target = await page('custom')
    const calls = vi.spyOn(globalThis, 'fetch')
    try {
      await expect(target.menu({ ...open, query: { ...query, requires: ['video'] } })).rejects.toThrow()
      await expect(target.menu({ ...open, query: { scope: { ...scope, purpose: 'foreign' } } })).rejects.toThrow()
      await expect(target.menu({ ...open, query: { scope: { ...scope, workspaceSlotId: 'other', workspaceCollectionId: 'app' } } })).rejects.toThrow()
      updateConfig({ auxiliaryRouting: parseAuxiliarySettings({ groups: [], tasks: {}, default: { mode: 'model', target: { provider, modelId: model } }, modelTiers: { fast: { provider, modelId: model } } }) })
      const tierMenu = await target.menu()
      expect(tierMenu.modes).toEqual(expect.arrayContaining(['fixed', 'match', 'route', 'fast']))
      expect(await target.send(commit(tierMenu, 'fast'))).toMatchObject({ mode: 'fast', available: true })
      expect(JSON.stringify(getDb().prepare('SELECT value FROM extension_model_preferences').all())).not.toMatch(/127\.0\.0\.1|private-channel|deepseek-chat|credential|token/u)
      configure({ ...channel, modelPolicy: { hidden: [model], manualOnly: [model] } })
      const direct = { sessionKey: 's', inputText: '', modelId: 'api_' + provider + '::' + model }
      expect(() => extensionModelRoute(direct, loadConfig())).toThrow('unavailable')
      expect(extensionModelRoute(direct, loadConfig(), owner.id, true).model).toBe(model)
      expect(extensionModelRoute({ ...direct, modelId: undefined, modelTier: 'fast' }, loadConfig()).model).toBe(model)
      expect(await target.send(list)).toEqual([])
      expect((await target.menu()).modes).not.toContain('match')
      expect(await target.send(read)).toMatchObject({ mode: 'fast', available: true })
      configure({ ...channel, modelPolicy: { disabled: true } })
      expect(() => extensionModelRoute(direct, loadConfig(), owner.id, true)).toThrow('unavailable')
      expect(() => extensionModelRoute({ modelTier: 'fast', sessionKey: 's', inputText: '' }, loadConfig())).toThrow()
      expect(calls).not.toHaveBeenCalled()
    } finally { calls.mockRestore() }

    // Distinct native live & TTS purposes and live revocation on scene change
    const folder = path.join(mocks.root, 'voice-panel')
    fsSync.mkdirSync(folder)
    fsSync.writeFileSync(path.join(folder, 'index.html'), '<main>voice</main>')
    fsSync.writeFileSync(path.join(folder, 'plugin.json'), JSON.stringify({
      name: 'voice-panel', version: '1',
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: {
            apps: [{
              id: 'voice', entry: 'index.html', title: 'Voice',
              requirements: [
                { capability: 'modelPickerV1', access: 'request', purposes: [{ id: 'call', label: 'Call', capabilities: ['live'] }, { id: 'speak', label: 'Speak', capabilities: ['tts'] }] },
                { capability: 'modalityV1', access: 'read-write', modalities: ['live-voice', 'tts'] },
              ],
            }],
          },
        },
      },
    }))
    const voiceOwner = await manager.installDirectory(folder)
    const doc = await manager.readAppDocument(voiceOwner.id, 'voice')
    const send = (message: unknown) => manager.advancedRequest(voiceOwner.id, 'voice', doc.url, message)
    const voiceCfg = {
      ...loadConfig(),
      providers: {
        ...loadConfig().providers,
        openai: { apiKey: 'fixture', baseUrl: 'https://api.openai.com/v1', modelAllowlist: [DEFAULT_OPENAI_LIVE_MODEL, DEFAULT_OPENAI_TTS_MODEL], modelAllowlistMode: 'explicit' as const },
      },
    }
    mocks.configOverride = voiceCfg
    const choose = async (purpose: string, localOnly = false) => await send({ ...open, persist: false, query: { localOnly, scope: { ...scope, purpose } } }) as ModelPickerMenu
    try {
      const live = { type: 'modality:live-voice-open', operationId: 'call-test' }
      await expect(send(live)).rejects.toThrow()
      expect((await choose('call', true)).items).toHaveLength(0)
      const first = await choose('call')
      expect(first.items.length).toBeGreaterThan(0); expect(first.canSetPurpose).toBe(false)
      const callBinding = await send(commit(first))
      mocks.live.mockResolvedValue({ ok: true, callId: 'private', inputSampleRate: 24000, outputSampleRate: 24000 })
      expect(await send({ ...live, modelBinding: callBinding })).toEqual({ operationId: 'call-test', inputSampleRate: 24000, outputSampleRate: 24000 })
      expect(mocks.live).toHaveBeenCalledWith({ provider: 'openai', model: expect.any(String) }, expect.objectContaining({ configSnapshot: expect.objectContaining({ providers: { openai: voiceCfg.providers.openai } }), disableTools: true }))
      const speech = { type: 'modality:tts-synthesize', request: { text: 'hello', modelBinding: callBinding } }
      await expect(send(speech)).rejects.toThrow()
      const ttsBinding = await send(commit(await choose('speak')))
      expect(mocks.close).toHaveBeenCalledOnce()
      const audio = Buffer.from('RIFF1234WAVE1234')
      mocks.tts.mockResolvedValue({ ok: true, audioBase64: audio.toString('base64'), mimeType: 'audio/wav', cached: true })
      expect(await send({ ...speech, request: { text: 'hello', modelBinding: ttsBinding } })).toMatchObject({ byteLength: audio.length })
      const meta = { apiKey: 'fixture', modelAllowlist: ['muse-realtime-voice-1.0'], modelAllowlistMode: 'explicit' as const }
      mocks.configOverride = { ...voiceCfg, providers: { meta_muse: meta } }
      const muse = await choose('call')
      expect(muse.items).toHaveLength(1)
      const binding = await send(commit(muse))
      await send({ ...live, operationId: 'muse-call', modelBinding: binding })
      expect(mocks.live).toHaveBeenLastCalledWith({ provider: 'meta_muse', model: 'muse-realtime-voice-1.0' },
        expect.objectContaining({ configSnapshot: expect.objectContaining({ providers: { meta_muse: meta } }), disableTools: true }))
      const local = 'local-calls'
      const model = 'my-custom-voice-v1'
      const service = { baseUrl: 'http://localhost:9123/v1', localRuntime: { engine: 'generation', startup: 'connect',
        generationProtocol: 'live', generationModels: { [model]: { kind: 'live', enabled: true } } } } as const
      mocks.configOverride = { ...voiceCfg, providers: { [local]: service }, voiceSettings: { live: {
        execution: local, localRoutes: { [local]: { model, protocol: 'server_vad', video: true } },
      } } }
      expect(await send({ type: 'modality:get-capabilities' })).toMatchObject({ liveVoice: true })
      const loopback = await choose('call', true)
      expect(loopback.items).toHaveLength(1)
      await send({ ...live, operationId: 'local-call', modelBinding: await send(commit(loopback)) })
      expect(mocks.live).toHaveBeenLastCalledWith({ provider: local, model },
        expect.objectContaining({ configSnapshot: expect.objectContaining({ providers: { [local]: service } }), disableTools: true }))
      mocks.configOverride.providers[local] = { ...service, baseUrl: 'https://example.org/v1' }
      expect(await send({ type: 'modality:get-capabilities' })).toMatchObject({ liveVoice: false })
      expect((await choose('call')).items).toHaveLength(0)
      mocks.configOverride = { ...voiceCfg, voiceSettings: { live: { execution: 'off' } } }
      expect((await choose('call')).items).toHaveLength(0)
    } finally { mocks.configOverride = undefined; manager.closeAppDocument(voiceOwner.id, 'voice', doc.url) }
  })
})

describe('extension prediction scenes and modality bridge integration', () => {
  beforeEach(async () => {
    mocks.mode = 'default'
    vi.clearAllMocks()
    await fs.mkdir(parent, { recursive: true })
    mocks.root = await fs.mkdtemp(path.join(parent, 'atomic-'))
  })

  afterEach(async () => {
    installInstructionPredictionStorageRoot(null)
    vi.clearAllMocks()
    if (path.dirname(mocks.root) === parent) await fs.rm(mocks.root, { recursive: true, force: true, maxRetries: 5 })
  })

  async function install() {
    const manager = new ExtensionManager(path.join(mocks.root, 'extensions'))
    const dir = path.join(mocks.root, 'plugin')
    await fs.mkdir(dir)
    const grant = (modalities: string[]) => ({ capability: 'modalityV1', access: 'read-write', modalities })
    const app = (id: string, requirements: object[]) => ({ id, title: id, entry: 'page.html', requirements })
    const apps = [
      app('full', [grant(['tts', 'stt', 'image', 'live-voice', 'video']), { capability: 'predictionV1', access: 'read-write' }, { capability: 'pluginServiceV1', access: 'read-write' }, { capability: 'workspaceSlotsV1', access: 'read' }]),
      app('limited', [grant(['stt']), { capability: 'predictionV1', access: 'read' }]),
      app('invalid', [grant(['unsupported'])]),
    ]
    await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'atomic', extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { apps, workspaceSlots: [{ id: 'stage', name: 'Stage' }] } } } }))
    await fs.writeFile(path.join(dir, 'page.html'), '<main>Scene</main>')
    const owner = await manager.installDirectory(dir)
    expect(owner.contributes.apps.map((item) => item.id)).toEqual(['full', 'limited'])
    expect(owner.diagnostics).toContainEqual(expect.objectContaining({ component: 'apps:invalid' }))
    const full = await manager.readAppDocument(owner.id, 'full'), limited = await manager.readAppDocument(owner.id, 'limited')
    return { manager, owner, full, limited, send: (raw: unknown, doc = full) => manager.advancedRequest(owner.id, doc.appId, doc.url, raw) }
  }

  function sceneFixture() {
    const live = new AbortController()
    const scope = { root: path.join(mocks.root, 'extensions'), installationId: 'local-instance', access: 'read-write' as const, appId: 'screen', pending: new Map<string, AbortController>(), signal: live.signal, hasProfile: (id: string) => id === 'stage-actor', assertCurrent: vi.fn() }
    const samples: HarnessModelRequest[] = []
    const permission = { enabled: true, learningEnabled: true, pluginEnabled: true, localOnly: false, configured: true }
    const model = { provider: 'local', model: 'fixture' }
    const config = loadConfig()
    let block: Promise<void> | undefined
    const deps: Partial<InstructionPredictionDependencies> = {
      loadConfig: () => ({
        ...config,
        instructionPrediction: { ...config.instructionPrediction!, enabled: permission.enabled, modelSelection: permission.configured ? model : null, policy: { learningEnabled: permission.learningEnabled, pluginEnabled: permission.pluginEnabled, localOnly: permission.localOnly } },
        providers: { local: { apiKey: '', defaultModel: 'fixture', baseUrl: '' } },
      }),
      resolveApiProviderConfig: () => ({ provider: 'local', model: 'fixture', localRuntime: { engine: 'compatible', startup: 'connect' } as const, baseUrl: 'http://127.0.0.1:3999/v1' }),
      createProviderManager: () => ({
        configureForExecutionRoute: () => true, destroyAll() {},
        acquireHarnessCoreSessionModelLease: () => ({
          release() {},
          model: { async *stream(sample) { samples.push(sample); if (block) await block; yield { type: 'text_delta', delta: '{"candidates":["我来帮你撑伞","问问渡船何时到","点亮灯笼","等雨停"]}' }; yield { type: 'done' } } },
        }),
      }),
      getSessionById: () => { throw new Error('Unexpected session lookup') },
      readWorkspaceContextSummary: async () => { throw new Error('Unexpected workspace lookup') },
    }
    const scene = { objectId: 'book', instanceId: 'first', participantId: 'player', inputTarget: 'draft', sessionProfileId: 'stage-actor', stateVersion: 'epoch:1', rolePlay: true }
    const base = { mode: 'next_turn', draftText: '', profileScopeKey: 'player', scene, sceneContext: '渡口下雨', count: 4 }
    const suggest = async (overrides: object = {}, patch: object = {}) => {
      const reply = await requestExtensionPrediction({ ...scope, ...patch }, { type: 'prediction:suggest', request: { ...base, ...overrides } }, deps)
      if (!reply || !('candidates' in reply)) throw new Error('Expected scene candidates')
      return reply
    }
    const feedback = (receiptId?: string, overrides: object = {}) => requestExtensionPrediction(scope, {
      type: 'prediction:record-feedback', request: { ...base, receiptId, candidates: ['等雨停'], adoptedText: '等会儿，先问问老船工。', wasEdited: true, ...overrides },
    }, deps)
    return { live, scope, deps, scene, permission, samples, suggest, feedback, hold(wait?: Promise<void>) { block = wait } }
  }

  it.each(['document', 'host', 'already closing'])('drains only the retiring Live operations on %s shutdown', async mode => {
    const { manager, owner, full, send } = await install()
    mocks.live.mockResolvedValue({ ok: true, callId: 'live', inputSampleRate: 24000, outputSampleRate: 24000 })
    await send({ type: 'modality:live-voice-open', operationId: 'voice' })
    let release!: () => void
    mocks.close.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve }))
    const drained = vi.fn()
    if (mode === 'already closing') manager.closeAppDocument(owner.id, full.appId, full.url)
    const exit = (mode === 'document' ? manager.retireAppDocuments() : manager.shutdownLiveCalls()).then(drained)
    try {
      await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledOnce())
      await new Promise(resolve => setImmediate(resolve))
      expect(drained).not.toHaveBeenCalled()
      expect(mocks.live.mock.lastCall?.[1].signal.aborted).toBe(true)
      expect(manager.matchesAppDocument(full.url, owner.id, full.appId)).toBe(mode === 'host')
    } finally { release(); await exit }
    await manager.shutdownLiveCalls()
    expect(mocks.close).toHaveBeenCalledOnce()
  })

  it('binds dictation review, grants per-document modalities, and streams revocable private media without channel leaks', async () => {
    const { owner, manager, full, limited, send } = await install()
    const scene = { inputTarget: 'draft', objectId: 'scene', instanceId: 'save', stateVersion: '1' }
    const check = { type: 'prediction:dictation-check', scene }, ask = { type: 'prediction:dictation', scene, text: '先别提交。', predictionRequestId: 'test' }
    expect(await send(check)).toEqual({ enabled: false })
    expect(await send(ask)).toEqual({ status: 'original', text: ask.text })
    await expect(send({ ...ask, sessionId: 'another' })).rejects.toThrow()
    await expect(send({ ...check, scene: { ...scene, stateVersion: '' } })).rejects.toThrow()
    await expect(send({ ...check, scene: { ...scene, sessionProfileId: 'another' } })).rejects.toThrow()

    expect(await send({ type: 'modality:get-capabilities' }, limited)).toEqual({ tts: false, stt: expect.any(Boolean), image: false, liveVoice: false, video: false })
    await expect(send({ type: 'modality:tts-synthesize', request: { text: 'hello' } }, limited)).rejects.toThrow('not granted')
    mocks.configOverride = { ...loadConfig(), providers: { openai: { apiKey: 'private-fixture', baseUrl: 'https://api.openai.com/v1', defaultModel: 'fixture',
      modelAllowlist: ['fixture', 'sora-2', 'gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-transcribe', 'gpt-image-2.6-flare'] } } }
    try { expect(await send({ type: 'modality:get-capabilities' })).toEqual({ tts: true, stt: true, image: true, liveVoice: true, video: true }) }
    finally { mocks.configOverride = undefined }

    const audio = Buffer.from('RIFF1234WAVE1234'), secret = 'private-provider-details'
    mocks.tts.mockResolvedValue({ ok: true, audioBase64: audio.toString('base64'), mimeType: 'audio/wav', cached: true, provider: secret })
    const voice = await send({ type: 'modality:tts-synthesize', request: { text: 'hello', language: 'en', speed: 1.2, styleHint: 'warm' } }) as { mediaUrl: string }
    expect(voice).toEqual({ mediaUrl: expect.stringMatching(/\/__host-media\//u), mimeType: 'audio/wav', byteLength: audio.length, cached: true })
    const read = (url: string, range?: string) => manager.readResource(new Request(url, range ? { headers: { range } } : {}))
    const slice = await read(voice.mediaUrl, 'bytes=-4')
    expect([slice.status, await slice.text()]).toEqual([206, '1234'])
    expect((await read(new URL(new URL(voice.mediaUrl).pathname, limited.url).href)).status).toBe(404)

    const filename = await send({ type: 'plugin-service:store-media', name: 'hello.wav', mimeType: 'audio/wav', base64: audio.toString('base64') }) as { fileName: string }
    mocks.stt.mockResolvedValue({ ok: true, text: 'hello', provider: secret })
    expect(await send({ type: 'modality:stt-transcribe', request: { mediaFile: filename.fileName, vocabulary: ['HBS'] } }, limited)).toEqual({ text: 'hello' })
    await expect(send({ type: 'modality:stt-transcribe', request: { mediaFile: '../outside' } })).rejects.toThrow()
    await expect(send({ type: 'modality:stt-transcribe', request: { base64Audio: Buffer.from('text').toString('base64'), mimeType: 'audio/wav' } })).rejects.toThrow()

    const image = Buffer.from('89504e470d0a1a0a', 'hex')
    mocks.image.mockResolvedValue({ status: 'media', generated: { bytes: image, mimeType: 'image/png', revisedPrompt: 'night' }, channel: secret })
    const picture = await send({ type: 'modality:image-generate', request: { prompt: 'night' } }) as { mediaUrl: string }
    expect(Buffer.from(await (await read(picture.mediaUrl)).arrayBuffer())).toEqual(image)
    expect(JSON.stringify(picture)).not.toContain(secret)
    // A different credential behind the same channel is a new destination.
    // The page's host-mediated provider path must run the guard too.
    const original = loadConfig()
    const pinned = (apiKey: string): AppConfig => ({ ...original,
      providers: { openai: { apiKey, modelAllowlist: ['gpt-image-2.6-flare'] } },
      imageGenerationSettings: { execution: 'openai', openaiModel: 'gpt-image-2.6-flare' },
    })
    mocks.configOverride = pinned('fixture-one')
    try {
      const submitted = vi.fn()
      mocks.image.mockImplementationOnce(async ({ beforePluginSubmit }: { beforePluginSubmit: () => void }) => {
        mocks.configOverride = pinned('fixture-two')
        beforePluginSubmit()
        submitted()
        return { status: 'media', generated: { bytes: image, mimeType: 'image/png' } }
      })
      await expect(send({ type: 'modality:image-generate', request: { prompt: 'change before submit' } })).rejects.toThrow()
      expect(submitted).not.toHaveBeenCalled()
      expect(mocks.image.mock.lastCall?.[0].signal.aborted).toBe(true)
    } finally { mocks.configOverride = undefined }
    const imageOptions = { prompt: 'coast', aspectRatio: '16:9', quality: 'high', background: 'opaque', outputFormat: 'png', seed: 0 }
    await send({ type: 'modality:image-generate', request: { ...imageOptions, size: '2K', outputPath: 'not-a-lease', apiKey: secret } })
    expect(mocks.image.mock.lastCall?.[0].args).toStrictEqual({ ...imageOptions, imageSize: '2K' })
    for (const invalid of [{ outputFormat: 'webm' }, { seed: '0' }, { imageSize: '2K', size: '4K' }, { background: {} }]) {
      await expect(send({ type: 'modality:image-generate', request: { prompt: 'invalid', ...invalid } })).rejects.toThrow()
    }
    expect(mocks.image.mock.lastCall?.[0].args.prompt).toBe('coast')
    await expect(send({ type: 'modality:image-generate', request: { prompt: 'x', referenceMediaFiles: [filename.fileName] } })).rejects.toThrow()

    mocks.live.mockResolvedValue({ ok: false, reasonCode: 'live_voice_no_channel_configured', error: secret })
    await expect(send({ type: 'modality:live-voice-open', operationId: 'voice' })).rejects.toMatchObject({ code: 'not_configured' })
    const events = vi.fn(), release = manager.onAdvancedChanged(events)
    mocks.live.mockResolvedValue({ ok: true, callId: 'private-call', inputSampleRate: 24000, outputSampleRate: 24000, provider: secret })
    expect(await send({ type: 'modality:live-voice-open', operationId: 'voice' })).toEqual({ operationId: 'voice', inputSampleRate: 24000, outputSampleRate: 24000 })
    mocks.audio.mockReturnValue(true)
    expect(await send({ type: 'modality:live-voice-audio', operationId: 'voice', sampleRate: 24000, base64Audio: 'AAAAAA==' })).toBe(true)
    mocks.live.mock.calls.at(-1)![1].onEvent({ type: 'audio_out', pcmBase64: 'AAAAAA==', sampleRate: 24000 })
    expect(events.mock.calls.map((c) => c[0].documentUrl)).toEqual([full.url])
    let releaseClose!: () => void
    const closing = new Promise<void>(resolve => { releaseClose = resolve })
    const previousCloseCount = mocks.close.mock.calls.length
    mocks.close.mockReturnValueOnce(closing)
    const cancelledVoice = vi.fn()
    const stopping = send({ type: 'modality:cancel', operationId: 'voice' }).then(cancelledVoice)
    try {
      await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(previousCloseCount + 1))
      expect(cancelledVoice).not.toHaveBeenCalled()
    } finally { releaseClose() }
    await stopping
    await expect(send({ type: 'modality:live-voice-end-input', operationId: 'voice' })).rejects.toThrow()
    release()

    mocks.stt.mockImplementation(async (_: unknown, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error(secret)), { once: true })))
    const pending = send({ type: 'modality:stt-transcribe', request: { operationId: 'dictate', base64Audio: audio.toString('base64') } })
    const cancelled = expect(pending).rejects.toThrow('cancelled')
    await vi.waitFor(() => expect(mocks.stt).toHaveBeenCalledTimes(2))
    await send({ type: 'modality:cancel', operationId: 'dictate' }, limited)
    expect(mocks.stt.mock.calls[1][1].signal.aborted).toBe(false)
    await send({ type: 'modality:cancel', operationId: 'dictate' })
    await cancelled

    manager.closeAppDocument(owner.id, full.appId, full.url)
    await expect(send(ask)).rejects.toThrow()
    expect((await read(voice.mediaUrl)).status).toBe(404)
    expect((await read(picture.mediaUrl)).status).toBe(404)
    await vi.waitFor(async () => expect(await fs.readdir(path.join(mocks.root, 'extensions', 'host-media'))).toEqual([]))
    const replacement = await manager.readAppDocument(owner.id, full.appId)
    expect(await send(check, replacement)).toEqual({ enabled: false })
    await manager.uninstall(owner.id)
    await expect(send(ask, replacement)).rejects.toThrow()
  })

  it('isolates feedback, exclusions, active predictions, workspace mounts, and example scenes', async () => {
    const { send, limited, owner,manager } = await install()
    installInstructionPredictionStorageRoot(path.join(mocks.root, 'global'))
    await withPredictionStore((store) => store.savePredictionProfileContent('Global coding only'))
    const feedback = { mode: 'next_turn', profileScopeKey: 'scene/1', draftText: '', candidates: ['Old phrasing'], adoptedText: 'Preferred phrasing', wasEdited: true }
    await expect(send({ type: 'prediction:record-feedback', request: feedback }, limited)).rejects.toThrow('write access')
    await send({ type: 'prediction:record-feedback', request: feedback })
    const root = path.join(mocks.root, 'extensions')
    expect(await extensionPredictionProfile(root, 'another', feedback.profileScopeKey)).toEqual({ phrasing: [], corrections: [] })
    expect(await extensionPredictionProfile(root, owner.id, 'scene/2')).toEqual({ phrasing: [], corrections: [] })
    const scope = { root, installationId: owner.id,appId:'full',binding:JSON.stringify([null,null]),
      installedAt:manager.readWorkbenchInstallations().find(item=>item.id===owner.id)!.installedAt, access: 'read' as const, pending: new Map<string, AbortController>(), signal: new AbortController().signal, assertCurrent() {} }
    const samples: HarnessModelRequest[] = []
    let waiting = false
    const deps: Partial<InstructionPredictionDependencies> = {
      loadConfig: () => ({ ...loadConfig(), instructionPrediction: { ...loadConfig().instructionPrediction!, modelSelection: { provider: 'local', model: 'fixture' } }, providers: { local: { apiKey: '', defaultModel: 'fixture', baseUrl: '' } } }),
      resolveApiProviderConfig: () => ({ provider: 'local', model: 'fixture', localRuntime: { engine: 'compatible', startup: 'connect' } as const, baseUrl: 'http://127.0.0.1:3999/v1' }),
      createProviderManager: () => ({
        configureForExecutionRoute: () => true, destroyAll() {},
        acquireHarnessCoreSessionModelLease: () => ({
          release() {},
          model: {
            async *stream(sample) {
              samples.push(sample)
              if (waiting) await new Promise<void>((done) => sample.signal.addEventListener('abort', () => done(), { once: true }))
              yield { type: 'text_delta', delta: '{"candidates":["old","one","two","three","four"]}' }
              yield { type: 'done' }
            },
          },
        }),
      }),
      getSessionById: () => { throw new Error('Unexpected session lookup') },
      readWorkspaceContextSummary: async () => { throw new Error('Unexpected workspace lookup') },
    }
    const raw = { type: 'prediction:suggest', request: { mode: 'next_turn', draftText: '', predictionRequestId: 'same', profileScopeKey: 'scene/1', sceneContext: 'theatre', directionHint: 'new scene', excludeCandidates: ['old'], count: 4, recentTurns: [{ role: 'user', text: 'Curtain up' }] } }
    expect(await requestExtensionPrediction(scope, raw, deps)).toEqual({ predictionRequestId: 'same', candidates: ['one', 'two', 'three', 'four'] })
    expect(JSON.stringify(samples[0].messages)).toContain('Preferred phrasing')
    expect(JSON.stringify(samples[0])).not.toMatch(/Global coding only|git status|AI coding workbench/u)
    waiting = true
    const pending = requestExtensionPrediction(scope, raw, deps)
    const rejected = expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(samples).toHaveLength(2))
    await requestExtensionPrediction({ ...scope, pending: new Map() }, { type: 'prediction:cancel', predictionRequestId: 'same' }, deps)
    expect(samples[1].signal.aborted).toBe(false)
    await requestExtensionPrediction(scope, { type: 'prediction:cancel', predictionRequestId: 'same' }, deps)
    await rejected
    await send({ type: 'prediction:reset-profile', profileScopeKey: 'scene/1' })
    expect(await extensionPredictionProfile(root, owner.id, 'scene/1')).toEqual({ phrasing: [], corrections: [] })
    expect((await withPredictionStore((store) => store.readPredictionProfileSnapshot())).content).toBe('Global coding only')

    // Workspace mounts & unmounted scene rejection
    const workspacePath = path.join(mocks.root, 'project')
    await fs.mkdir(workspacePath)
    const collection = { id: 'book', name: 'Novel', workspaceIds: ['root'], slots: ['stage'] }
    updateConfig({ workspaces: [{ id: 'root', path: workspacePath, name: 'Project', branch: 'main' }], workspaceCollections: { schemaVersion: 1, collections: [collection] } })
    const wsScene = { workspaceSlotId: 'stage', workspaceCollectionId: 'book' }
    const reset = { type: 'prediction:reset-profile', profileScopeKey: 'author', scene: wsScene }
    await expect(send(reset)).resolves.toBeNull()
    await expect(send({ ...reset, scene: { ...wsScene, workspaceSlotId: 'foreign' } })).rejects.toThrow('not mounted')
    await expect(send({ type: 'prediction:suggest', request: { mode: 'next_turn', draftText: '', scene: wsScene } }, limited)).rejects.toThrow('Invalid prediction scene')
    updateConfig({ workspaceCollections: { schemaVersion: 1, collections: [] } })
    await expect(send(reset)).rejects.toThrow('not mounted')

    // Plain HTML prediction-scenes example
    const exampleMgr = new ExtensionManager(path.join(mocks.root, 'example-extensions'))
    const example = await exampleMgr.installDirectory(path.resolve('examples/extensions/prediction-scenes'))
    expect(example.diagnostics).toEqual([])
    expect(example.contributes.assistantExtensions?.predictionDirections).toEqual([expect.objectContaining({ title: '补问遗漏' })])
    const page = await exampleMgr.readAppDocument(example.id, 'story')
    expect(page.capabilities).toEqual({ predictionV1: 'read', uiEnvironmentV1: 'read' })
    await expect(exampleMgr.advancedRequest(example.id, 'story', page.url, { type: 'prediction:dictation-check', scene: { inputTarget: 'draft', objectId: 'scene', instanceId: 'save', stateVersion: '1' } })).rejects.toThrow('Dictation scene unavailable')
    const query = (doc = page) => exampleMgr.advancedRequest(example.id, 'story', doc.url, { type: 'prediction:cancel', predictionRequestId: 'local' })
    await expect(query()).resolves.toBeNull()
    await exampleMgr.setEnabled(example.id, false); await expect(query()).rejects.toThrow()
    await exampleMgr.setEnabled(example.id, true)
    const next = await exampleMgr.readAppDocument(example.id, 'story')
    await exampleMgr.uninstall(example.id); await expect(query(next)).rejects.toThrow()
  })

  it('enforces scene facts, feedback scoping, local-only isolation, opt-out aborts and late-activity rejection', async () => {
    const f1 = sceneFixture()
    const readEnv = (fields: unknown, version = f1.scene.stateVersion) => requestExtensionPrediction(f1.scope, {
      type: 'prediction:environment', scene: { ...f1.scene, stateVersion: version, simulationTime: '第三天' }, fields,
    }, f1.deps)
    expect(await readEnv(['simulation'])).toMatchObject({ historyEnabled: false, facts: [{ kind: 'simulation', value: '第三天' }] })
    await expect(readEnv(['workbench'])).rejects.toThrow('Unknown prediction field')
    await expect(requestExtensionPrediction(f1.scope, { type: 'prediction:history', scene: f1.scene }, f1.deps)).rejects.toThrow('history unavailable')
    const former = await f1.suggest()
    await readEnv([], 'new-save')
    await expect(requestExtensionPrediction(f1.scope, { type: 'prediction:observe', receiptId: former.receiptId, event: 'accepted' }, f1.deps)).rejects.toThrow('expired')
    f1.live.abort()

    const f2 = sceneFixture()
    installInstructionPredictionStorageRoot(path.join(mocks.root,'real-profile'))
    await withPredictionStore(store=>store.savePredictionProfileContent('Real-world writing preferences'))
    const first = await f2.suggest()
    expect(first.candidates).toEqual(['我来帮你撑伞', '问问渡船何时到', '点亮灯笼', '等雨停'])
    await expect(f2.feedback(first.receiptId, { scene: { ...f2.scene, stateVersion: 'new' } })).rejects.toThrow('scene changed')
    await f2.feedback(first.receiptId)
    const last = () => JSON.stringify(f2.samples.at(-1)?.messages)
    await f2.suggest({ scene: { ...f2.scene, stateVersion: 'epoch:2' } })
    expect(last()).toContain('等会儿，先问问老船工。')
    expect(last()).not.toMatch(/epoch:2|stage-actor|local-instance|Real-world writing preferences/u)
    expect((await withPredictionStore(store=>store.readPredictionProfileSnapshot())).content).toBe('Real-world writing preferences')
    await expect(f2.feedback(first.receiptId)).rejects.toThrow('expired')
    for (const seg of [{ participantId: 'other' }, { timelineId:'restored' }, {rolePlay:false}, { instanceId: 'other' }, { objectId: 'other' }]) { await f2.suggest({ scene: { ...f2.scene, ...seg } }); expect(last()).not.toContain('等会儿，先问问老船工。') }
    for (const owner of [{ installationId: 'other' }, { installedAt:'reinstalled' }, { appId: 'other' }, { binding: 'another project' }]) { await f2.suggest({}, { ...owner, pending: new Map() }); expect(last()).not.toContain('等会儿，先问问老船工。') }
    await f2.suggest({ scene: undefined }); expect(last()).not.toContain('等会儿，先问问老船工。')
    await requestExtensionPrediction(f2.scope, { type: 'prediction:reset-profile', scene: f2.scene, profileScopeKey: 'player' }, f2.deps)
    await f2.suggest(); expect(last()).not.toContain('等会儿，先问问老船工。')
    f2.permission.localOnly = true
    const localOrig = await f2.suggest(); await f2.feedback(localOrig.receiptId); await f2.suggest()
    expect(last()).toContain('等会儿，先问问老船工。')
    f2.permission.localOnly = false; await f2.suggest(); expect(last()).not.toContain('等会儿，先问问老船工。')
    f2.live.abort()

    const f3 = sceneFixture()
    f3.permission.enabled = false; await expect(f3.suggest()).rejects.toThrow(); f3.permission.enabled = true
    f3.permission.pluginEnabled = false; await expect(f3.suggest()).rejects.toThrow(); f3.permission.pluginEnabled = true
    await expect(f3.suggest({ scene: { ...f3.scene, sessionProfileId: 'other' } })).rejects.toThrow('Invalid prediction scene')
    await expect(f3.suggest({ scene: { ...f3.scene, token: 'never' } })).rejects.toThrow('Invalid prediction scene')
    await expect(f3.suggest({ contextBlocks: [{ id: 'director', title: 'Hidden', content: 'Secret' }] })).rejects.toThrow('Invalid extension context block')
    await expect(f3.suggest({ assistantDirection: { installationId: 'another', id: 'review' } })).rejects.toThrow('unavailable')
    f3.permission.configured = false; await expect(f3.suggest()).rejects.toThrow('unavailable')
    expect(f3.samples).toHaveLength(0)
    f3.permission.configured = true
    let resume!: () => void
    f3.hold(new Promise<void>((resolve) => { resume = resolve }))
    const pendingOptOut = expect(f3.suggest({ contextBlocks: [{ id: 'opaque-id', title: '天气', content: '大雨', visibility: 'user', token: 'private-token' }] })).rejects.toThrow('cancelled')
    await vi.waitFor(() => expect(f3.samples).toHaveLength(1))
    expect(JSON.stringify(f3.samples[0].messages)).toContain('大雨')
    expect(JSON.stringify(f3.samples[0].messages)).not.toMatch(/opaque-id|private-token/u)
    f3.permission.enabled = false
    updateConfig({ instructionPrediction: { ...loadConfig().instructionPrediction!, enabled: false } })
    const aborted = f3.samples[0].signal.aborted
    resume(); await pendingOptOut; expect(aborted).toBe(true); f3.live.abort()

    const f4 = sceneFixture()
    const direction = { directionHint: '先核对时间', count: 2, generation: 1 }
    const args = { assistantDirection: { installationId: 'another', id: 'review' } }
    const onExpired = vi.fn()
    const source = { onExpired, direction: (installationId: string) => installationId === 'another' ? direction : { directionHint: '另一种口吻' } }
    const one = await f4.suggest(args, source)
    expect(one.candidates).toHaveLength(2)
    const action = { type: 'prediction:observe', receiptId: one.receiptId, event: 'accepted' }
    await expect(requestExtensionPrediction({ ...f4.scope, pending: new Map() }, action, f4.deps)).rejects.toThrow('expired')
    direction.generation++
    await expect(requestExtensionPrediction(f4.scope, action, f4.deps)).rejects.toThrow('direction changed')
    expect(onExpired).toHaveBeenCalledWith(one.receiptId)
    await f4.suggest({ assistantDirection: { installationId: 'second', id: 'review' } }, source)
    expect(JSON.stringify(f4.samples[1].messages)).toContain('另一种口吻')
    for (const event of ['restore', 'revoke', 'contributor', 'reset', 'close']) {
      let unhold!: () => void
      f4.hold(new Promise<void>((resolve) => { unhold = resolve }))
      const start = f4.samples.length
      const pending = expect(f4.suggest(args, source)).rejects.toThrow()
      await vi.waitFor(() => expect(f4.samples).toHaveLength(start + 1))
      f4.hold()
      if (event === 'restore') await f4.suggest({ scene: { ...f4.scene, stateVersion: 'second' } })
      if (event === 'revoke') f4.permission.enabled = false
      if (event === 'contributor') direction.generation++
      if (event === 'reset') await requestExtensionPrediction(f4.scope, { type: 'prediction:reset-profile', scene: f4.scene, profileScopeKey: 'player' }, f4.deps)
      if (event === 'close') f4.live.abort()
      unhold(); await pending; f4.permission.enabled = true
    }
    expect(f4.scope.pending.size).toBe(0)
  })
})

describe('extension modality providers and video generation routing', () => {
  beforeEach(async () => {
    mocks.mode = 'modality-provider'
    await fs.mkdir(parent, { recursive: true })
    mocks.root = await fs.mkdtemp(path.join(parent, 'modality-provider-'))
    mocks.server = 'renderer'
    mocks.selected = 'plugin:hbs.test:studio'
    mocks.routes = []
    mocks.mcpCall.mockReset().mockImplementation(async (_asset, tool, args, { requestMeta, signal }) => {
      expect(tool).toBe('hbs_modality_video')
      expect(args).toMatchObject({ prompt: 'clouds' })
      expect(args).not.toHaveProperty('outputPath')
      signal.throwIfAborted()
      await fs.writeFile(requestMeta.hbsModalityIo.outputPath, mocks.videoBytes, { flag: 'wx' })
      return { ok: true, result: { structuredContent: { mimeType: 'video/mp4', durationSec: 2 } } }
    })
  })

  afterEach(async () => {
    mocks.mode = 'default'
    if (path.dirname(mocks.root) === parent) await fs.rm(mocks.root, { recursive: true, force: true })
  })

  it('applies installation overrides, guards pinned video providers, and parses same-package modality providers', async () => {
    const controller = new AbortController()
    const bridge = new ExtensionModalityBridge(mocks.root, 'consumer', 'doc', ['video'], controller.signal, () => {})
    const other = new ExtensionModalityBridge(mocks.root, 'other', 'other-doc', ['video'], controller.signal, () => {})
    const binding = { capability: 'video.generate', installationId: 'consumer', mode: 'model', target: { provider: 'plugin:hbs.test:studio', modelId: 'v' } }
    mocks.selected = 'plugin:hbs.test:missing'; mocks.routes = [binding]
    expect(await other.request({ type: 'modality:get-capabilities' })).toMatchObject({ video: false })
    expect(await bridge.request({ type: 'modality:get-capabilities' })).toMatchObject({ video: true })
    await expect(bridge.request({ type: 'modality:video-generate', request: { prompt: 'clouds' } })).resolves.toMatchObject({ mimeType: 'video/mp4' })
    expect(mocks.mcpCall.mock.calls[0][2]).toMatchObject({ model: 'v' })
    mocks.routes = [{ ...binding, localOnly: true }]
    expect(await bridge.request({ type: 'modality:get-capabilities' })).toMatchObject({ video: false })
    await expect(bridge.request({ type: 'modality:video-generate', request: { prompt: 'clouds' } })).rejects.toMatchObject({ code: 'not_configured' })
    expect(mocks.mcpCall).toHaveBeenCalledTimes(1)

    mocks.routes = []
    const pinned = new ExtensionModalityBridge(mocks.root, 'i', 'doc', ['video'], controller.signal, () => {})
    for (const sel of ['plugin:hbs.test:missing', 'off']) {
      mocks.selected = sel
      expect(await pinned.request({ type: 'modality:get-capabilities' })).toMatchObject({ video: false })
      await expect(pinned.request({ type: 'modality:video-generate', request: { prompt: 'clouds' } })).rejects.toMatchObject({ code: 'not_configured' })
    }
    mocks.selected = 'auto'; expect(await pinned.request({ type: 'modality:get-capabilities' })).toMatchObject({ video: true })
    expect(await new ExtensionModalityBridge(mocks.root, 'i', 'doc2', [], controller.signal, () => {}).request({ type: 'modality:get-capabilities' })).toMatchObject({ video: false })
    mocks.selected = 'plugin:hbs.test:studio'
    expect(resolveVideoRoute(loadConfig(), { model: 'removed' }).reason).toBe('missing_model')
    expect(resolveVideoRoute(loadConfig(), {}, ['firstFrame']).reason).toBe('unsupported_input')
    await expect(withGeneratedVideo({ prompt: 'clouds' }, { reference0: 'never-open' }, controller.signal, async () => {})).rejects.toThrow()
    expect(mocks.mcpCall).toHaveBeenCalledTimes(1)
    mocks.server = 'revoked'
    expect(await pinned.request({ type: 'modality:get-capabilities' })).toMatchObject({ video: false })

    const provider = { id: 'studio', label: 'Local studio', local: true, mcpServer: 'renderer', modalities: ['tts', 'video'], models: [{ id: 'v', label: 'V', modalities: ['video'] }], capabilities: { firstLastFrameVideo: true } }
    expect(projectExtensionContributions({ schemaVersion: 1, contributes: { modalityProviders: [provider] } }, []).modalityProviders).toEqual([provider])
    mocks.server = 'foreign'
    expect(modalityProviderCandidates('video')).toEqual([])
    controller.abort()
  })

  it('grants checked GLB results to the original document only and blocks unsafe plugin output', async () => {
    const controller = new AbortController()
    const create = (grants: ('model3d' | 'video')[]) =>
      new ExtensionModalityBridge(mocks.root, 'consumer', 'doc', grants, controller.signal, () => {})
    const request = { type: 'modality:model3d-generate', request: { prompt: 'camera', faceCount: 1024 } }
    const model = create(['model3d'])
    const glb = (uri?: string) => {
      const doc = JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], buffers: [{ byteLength: 36, uri }],
        bufferViews: [{ buffer: 0, byteLength: 36 }], accessors: [{ bufferView: 0, componentType: 5126, count: 3,
          type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }] })
      const length = (doc.length + 3) & ~3
      const bytes = Buffer.alloc(28 + length + 36)
      bytes.write('glTF')
      bytes.writeUInt32LE(2, 4)
      bytes.writeUInt32LE(bytes.length, 8)
      bytes.writeUInt32LE(length, 12)
      bytes.write('JSON' + doc.padEnd(length), 16)
      bytes.writeUInt32LE(36, length + 20)
      bytes.write('BIN', length + 24)
      bytes.writeFloatLE(1, length + 40)
      bytes.writeFloatLE(1, length + 56)
      return bytes
    }
    let bytes = glb()
    const valid = bytes
    mocks.mcpCall.mockImplementation(async (_asset, tool, args, { requestMeta }) => {
      expect(tool).toBe('hbs_modality_model3d')
      expect(args).toEqual({ model: 'v', prompt: 'camera', faceCount: 1024 })
      await fs.writeFile(requestMeta.hbsModalityIo.outputPath, bytes, { flag: 'wx' })
      return { ok: true, result: { structuredContent: { mimeType: 'model/gltf-binary' } } }
    })
    await expect(create(['video']).request(request)).rejects.toThrow('not granted')
    await expect(model.request({ ...request, request: { ...request.request, outputPath: 'outside.glb' } })).rejects.toThrow()
    await expect(model.request({ ...request, request: { ...request.request, mode: 'geometry', pbr: true } })).rejects.toThrow()
    expect(mocks.mcpCall).not.toHaveBeenCalled()
    expect(await model.request({ type: 'modality:get-capabilities' })).toMatchObject({ model3d: true })
    const result = await model.request(request) as { mediaUrl: string }
    expect(result).toMatchObject({ mimeType: 'model/gltf-binary', byteLength: bytes.length })
    const id = new URL(result.mediaUrl).pathname.split('/').at(-1)!
    const media = await model.openMedia(id)
    try { expect(await media.handle.readFile()).toEqual(valid) } finally { await media.handle.close() }
    for (bytes of [glb('nearby.bin'), glb('../outside.bin'), glb('https://example.test/file'), valid.subarray(0, 34), mocks.videoBytes]) {
      await expect(model.request(request)).rejects.toThrow()
    }
    controller.abort()
    await expect(model.openMedia(id)).rejects.toThrow()
  })

  it('delivers verified video to authorized workspace, validates signatures, and revokes document leases on abort', async () => {
    const sessionId = 's', workspaceRoot = await fs.realpath(mocks.root)
    const deps = { loadWorkspaces: () => [{ id: sessionId, name: 'Video', path: workspaceRoot, branch: '', sessionId }] }
    const ctx = issueMainOwnedWorkspaceContext(deps, { workspaceId: sessionId, folderPath: workspaceRoot, accessMode: 'workspace-write', sessionId, actor: 'user', persistence: 'runtime' })
    try {
      const result = await generateVideoArtifact({ prompt: 'clouds', saveToPath: 'result.mp4' }, sessionId, ctx, createMainOwnedWorkspaceFilesystemAuthorityPort(deps), new AbortController().signal, false)
      expect(result.artifact).toMatchObject({ kind: 'video', durationSec: 2, mimeType: 'video/mp4', byteLength: mocks.videoBytes.length })
      expect(await fs.readFile(path.join(workspaceRoot, 'result.mp4'))).toEqual(mocks.videoBytes)
    } finally { releaseMainWorkspaceToolExecutionContext(ctx) }

    const config = { activeMode: 'api', providers: { api_local: { baseUrl: 'http://127.0.0.1:8300/v1' } }, videoGenerationSettings: { execution: 'api_local' } } as AppConfig
    const generate = (bytes: Buffer) => withGeneratedVideo({ prompt: 'clouds', model: 'v', durationSec: 2 }, {}, new AbortController().signal,
      async (file) => ({ length: file.byteLength, bytes: await fs.readFile(file.path) }), config, async (url, init) => {
        expect(String(url)).toBe('http://127.0.0.1:8300/v1/videos')
        expect(new Headers(init?.headers).has('Authorization')).toBe(false)
        expect((init?.body as FormData).get('seconds')).toBe('2')
        return new Response(Uint8Array.from(bytes), { headers: { 'Content-Type': 'video/mp4' } })
      })
    expect(await generate(mocks.videoBytes)).toMatchObject({ length: mocks.videoBytes.length, bytes: mocks.videoBytes })
    await expect(generate(Buffer.from('wrong signature'))).rejects.toThrow()

    const controller = new AbortController()
    const bridge = new ExtensionModalityBridge(mocks.root, 'i', 'doc', ['video'], controller.signal, () => {})
    const result = await bridge.request({ type: 'modality:video-generate', request: { prompt: 'clouds', durationSec: 2 } }) as { mediaUrl: string }
    expect(result).toMatchObject({ mediaUrl: expect.stringMatching(/^hbs-extension:\/\/doc\//u), mimeType: 'video/mp4', durationSec: 2 })
    const id = new URL(result.mediaUrl).pathname.split('/').at(-1)!
    const media = await bridge.openMedia(id)
    try { expect(await media.handle.readFile()).toEqual(mocks.videoBytes) } finally { await media.handle.close() }
    controller.abort()
    await expect(bridge.openMedia(id)).rejects.toThrow()
  })
})

describe('extension command picker confirmation and safe mode', () => {
  beforeEach(() => {
    mocks.mode = 'command-picker'
    mocks.safe = false
    mocks.shared = true
    mocks.revision = 'a'
  })

  afterEach(() => { mocks.mode = 'default' })

  it('separates read and request, rechecks shared declarations and scopes a single confirmation to its document', async () => {
    const target = { objectId: 'p', revision: '1', inputTarget: 'reply' }
    const query = { target, type: 'command-picker:list' }
    const scope = { extensionId: 'e', packageId: 'pkg', appId: 'a', secretary: false, access: 'read' as const, assertCurrent: () => {}, actions: [] }
    const picker = new ExtensionCommandPicker()
    await expect(picker.request({ ...scope, access: 'request' }, query)).rejects.toThrow()
    const list = await picker.request(scope, query)
    if (!list || !('items' in list)) throw Error()
    expect(Object.keys(list.items[0]).sort()).toEqual(['candidate', 'label', 'place', 'source'])
    const request = { type: 'host-command:open', target, candidate: list.items[0].candidate }
    await expect(new ExtensionCommandPicker().request(scope, request)).rejects.toThrow()
    const menu = await picker.request(scope, request)
    if (!menu || !('token' in menu)) throw Error()
    const submit = { type: 'host-command:commit', target, candidate: menu.selected, token: menu.token, args: '$1' }
    await expect(picker.request(scope, submit)).resolves.toEqual({ kind: 'draft', text: '写作 $1' })
    await expect(picker.request(scope, submit)).rejects.toThrow()
    for (const invalidate of ['state', 'document', 'revision', 'sharing']) {
      const next = await picker.request(scope, { type: 'host-command:open', target })
      if (!next || !('token' in next)) throw Error()
      const args = { ...submit, token: next.token, candidate: next.items[0].candidate }
      if (invalidate === 'state') args.target = { ...target, revision: '2' }
      if (invalidate === 'document') await picker.request(scope, { type: 'command-picker:invalidate' })
      if (invalidate === 'revision') mocks.revision = 'b'
      if (invalidate === 'sharing') mocks.shared = false
      await expect(picker.request(scope, args)).rejects.toThrow()
    }
    mocks.shared = true; mocks.safe = true
    await expect(picker.request(scope, query)).resolves.toEqual({ items: [] })
  })
})
