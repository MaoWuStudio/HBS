// SPDX-License-Identifier: MPL-2.0
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import { readToolCallProgress } from '@shared/tools/toolCallProgress'
import { readToolCallDisplayProgress, withToolCallProgress } from '@shared/runtime/readback/toolCallDisplay'
import * as approvals from '../permissions/human-tool-approval-host'
import * as store from '../../config/config-store'
import * as pool from '../../providers/auth/provider-credential-pool-service'
import { encodeFixture } from '../../providers/assets/test-support/image-fixtures.mts'
import * as database from '../../persistence/database/app-database'
import { CORE_TURN_ID, useWorkspaceRuntimeToolsHarness } from '../../harness/tool-bindings/test-support/workspace-runtime-tools-harness'
import { SEED_AUDIO_MODEL } from '@shared/contracts/modalityRouting'
import * as mediaNetwork from '../mcp/mcp-remote-http'
import { queryAgentModels } from '../../providers/catalog/agent-model-query'
import { generateAudioArtifact } from '../audio-generation/runtime-audio-generation-service'
import { resolveAudioRoute } from '../audio-generation/audio-routing'
import { wrapPcm16AsWav } from '../../voice/runtime-voice-service'
import { generateVideoArtifact } from './runtime-video-generation-service'
import { generateModel3dArtifact, withGeneratedModel3d } from '../model3d-generation/runtime-model3d-generation-service'
import { markVideoStopRequested } from './video-lifecycle'
import { pendingVideoJobs, videoReceipts } from './video-journal'
import { recoverVideoJobs, retryModel3dDownload, startVideoRecovery } from './video-recovery'

const storage = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ app: { getPath: () => storage.root } }).electronMock)
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storage.root }))
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

describe('Harness video delivery and recovery', () => {
  const harness = useWorkspaceRuntimeToolsHarness()
  const instance = 'a'.repeat(32)
  const invocation = { turnId: CORE_TURN_ID, callId: 'vid', modelTurn: 1 }
  const bytes = Uint8Array.from(Buffer.from('000000106674797069736f6d00000000', 'hex'))
  const apiKey = 'mock-video-identity'
  const model = 'doubao-seedance-2-5-260628'
  const config = {
    activeMode: 'api', providers: { volcengine: { apiKeys: [{ id: 'key1', apiKey, name: 'Studio' }] } },
    videoGenerationSettings: { execution: 'volcengine', channelId: 'volcengine', model },
  } as store.AppConfig
  const url = 'https://media.example.com/path?private-signed-url'
  const id = 'cgt-job001'
  const progress = vi.fn()
  const notify = vi.fn()
  const send = vi.fn<typeof fetch>()
  let db: Database.Database
  const options = () => ({ db, authority: harness.installedFilesystemAuthority!, config, signal: new AbortController().signal, fetchImpl: send, notify })
  const response = () => new Response(bytes, { headers: { 'Content-Type': 'video/mp4' } })
  const created = () => Response.json({ id })
  const ready = () => Response.json({ id, status: 'succeeded', content: { video_url: url }, usage: { total_tokens: 140 } })
  const attempts = () => send.mock.calls.filter(([, init]) => init?.method === 'POST').length
  const jobData = () => String(db.prepare('SELECT record FROM generated_video_tasks').pluck().get())
  const generate = (args: Record<string, unknown> = {}) => generateVideoArtifact({ prompt: 'a perfume bottle', durationSec: 8, ...args },
    harness.sessionId, harness.executionContext('workspace-write'), harness.installedFilesystemAuthority!,
    new AbortController().signal, false, { invocation, progress })
  beforeEach(() => {
    storage.root = harness.createWorkspace()
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(storage.root, 'managed'))
    vi.stubEnv('HBS_DEFAULT_WORKSPACE_PATH', path.join(storage.root, 'managed', 'Workspaces', 'Default'))
    vi.stubEnv('HBS_BOOTSTRAP_ROOT', path.join(storage.root, 'bootstrap'))
    db = new Database(path.join(storage.root, 'video.sqlite'))
    db.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY, metadata TEXT);
      CREATE TABLE session_security_instances(session_id TEXT PRIMARY KEY, instance_id TEXT);
      CREATE TABLE messages(session_id TEXT, id TEXT, role TEXT, tool_calls TEXT);
      CREATE TABLE hbs_harness_core_turn_outputs(session_id TEXT, turn_id TEXT, message_id TEXT, output_ordinal INTEGER);
    `)
    const session = harness.sessionId
    db.prepare('INSERT INTO sessions(id) VALUES(?)').run(session)
    db.prepare('INSERT INTO session_security_instances VALUES(?,?)').run(session, instance)
    db.prepare('INSERT INTO messages VALUES(?,?,?,?)').run(session, 'a1', 'assistant', JSON.stringify([{ id: 'vid', name: 'generate_video' }]))
    db.prepare('INSERT INTO hbs_harness_core_turn_outputs VALUES(?,?,?,?)').run(session, CORE_TURN_ID, 'a1', 0)
    vi.spyOn(database, 'getSessionById').mockReturnValue({ id: session, title: 'demo', messageCount: 1, updatedAt: 1, createdAt: 1 })
    vi.spyOn(database, 'getSessionSecurityInstanceId').mockReturnValue(instance)
    vi.spyOn(database, 'getDb').mockImplementation(() => db)
    vi.spyOn(store, 'loadConfig').mockReturnValue(config)
    vi.spyOn(pool, 'selectProviderCredential').mockReturnValue({ credentialId: 'key1', reason: 'fixed' })
    progress.mockClear()
    notify.mockClear()
    send.mockReset().mockRejectedValue(new Error('unexpected request'))
    vi.stubGlobal('fetch', send)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    if (db.open) db.close()
  })

  describe('standalone audio', () => {
    const channelId = 'local-sound'
    const baseUrl = 'http://127.0.0.1:17865/v1'
    const model = 'MOSS-SoundEffect-v2.0'
    const local: store.AppConfig = {
      activeMode: 'api',
      providers: { [channelId]: { baseUrl, localRuntime: { engine: 'generation', generationProtocol: 'audio', startup: 'connect',
        generationModels: { [model]: { kind: 'audio', enabled: true } } } } },
      audioGenerationSettings: { execution: channelId, channelId, model },
    }
    const prompt = '林间小溪，近处清澈的流水不断冲过碎石，远处偶尔传来鸟鸣。'
    const args = { kind: 'ambience', prompt, durationSec: 8, steps: 60, seed: 224 }
    beforeEach(() => {
      db.prepare('UPDATE messages SET tool_calls=?').run(JSON.stringify([{ id: 'vid', name: 'generate_audio' }]))
      vi.mocked(store.loadConfig).mockReturnValue(local)
    })

    async function invoke(request: Record<string, string | number> = args) {
      const { binding } = harness.createBinding(['generate_audio'], undefined, { profileId: ':workspace' })
      const tool = await harness.resolveTool(binding, 'generate_audio')
      return tool.execute(harness.toolExecutionContext(request, { callId: 'vid' }))
    }

    it.skipIf(!process.env.HBS_MOSS_TEST_HOME || !process.env.HBS_MOSS_TEST_WEIGHTS)(
      'provisions and runs managed MOSS without an HTTP server, then unloads it on idle', async () => {
        vi.unstubAllGlobals()
        vi.stubGlobal('fetch', vi.fn(globalThis.fetch))
        const { modelRecipes } = await import('../../providers/local/model-engines')
        const { packagePaths, obtainArtifact } = await import('../../providers/local/model-package-install')
        const managed = await import('../../providers/local/managed-models')
        const { controlLocalRuntime } = await import('../../providers/local/runtime-control')
        const recipe = modelRecipes['moss-sfx-v2']
        const home = path.resolve(process.env.HBS_MOSS_TEST_HOME!)
        const paths = packagePaths(home, path.resolve('examples'), recipe)
        const runtime = new managed.ManagedModel(recipe, paths)
        vi.spyOn(managed, 'managedModel').mockReturnValue(runtime)
        const options = { ...local.providers[channelId]!.localRuntime!, managedPackage: recipe.id, startup: 'on-demand' as const, idleMinutes: 5 }
        vi.mocked(store.loadConfig).mockReturnValue({ ...local, providers: { [channelId]: { baseUrl, localRuntime: options } } })
        const read = () => controlLocalRuntime({ action: 'read', provider: channelId, baseUrl }, vi.fn())
        try {
          // Exercise the real download path on a small file, then import the large verified shards.
          const manifest = recipe.weights.files.find(item => item.file === 'model_index.json')!
          await obtainArtifact(path.join(home, 'network-check'), recipe.weights.origin, manifest, new AbortController().signal, vi.fn(), fetch)
          await runtime.install(channelId, path.resolve(process.env.HBS_MOSS_TEST_WEIGHTS!))
          const state = await read()
          expect(state.modelPackage, JSON.stringify(state)).toMatchObject({ phase: 'ready', imported: true })
          expect(state.owned).toBe(false)
          const result = await invoke()
          const first = readChatArtifactDeliveryResult(result)
          expect(first, JSON.stringify(result)).toMatchObject({ artifact: { kind: 'audio', durationSec: 8, mimeType: 'audio/wav' } })
          expect(await read()).toMatchObject({ owned: true, activeRequests: 0, releaseAt: expect.any(Number) })
          writeFileSync(path.join(home, 'managed-stream.wav'), readFileSync(first!.artifact.path))
          const second = await generateAudioArtifact({ ...args, prompt: '细雨轻轻落在树叶上，雨滴清晰，稳定的自然环境声。',
            durationSec: 5, steps: 45 }, harness.sessionId, harness.executionContext('workspace-write'),
          harness.installedFilesystemAuthority!, new AbortController().signal, false)
          expect(second.artifact).toMatchObject({ kind: 'audio', durationSec: 5 })
          writeFileSync(path.join(home, 'managed-rain.wav'), readFileSync(second.artifact.path))
          options.idleMinutes = 0
          await read()
          await vi.waitFor(() => expect(runtime.busy).toBe(false), { timeout: 30000 })
          expect((await read()).owned).toBe(false)
          expect(vi.mocked(fetch).mock.calls.every(([url]) => !String(url).includes('/audio/generations'))).toBe(true)
        } finally {
          runtime.dispose()
        }
      }, 900000,
    )

    it.skipIf(!process.env.HBS_AUDIOLDM_TEST_HOME)(
      'downloads and runs the AudioLDM adapter through the same local tool and releases its worker', async () => {
        vi.unstubAllGlobals()
        vi.stubGlobal('fetch', vi.fn(globalThis.fetch))
        const { modelRecipes } = await import('../../providers/local/model-engines')
        const { packagePaths } = await import('../../providers/local/model-package-install')
        const managed = await import('../../providers/local/managed-models')
        const { controlLocalRuntime } = await import('../../providers/local/runtime-control')
        const recipe = modelRecipes['audioldm-s-full-v2']
        const baseUrl = 'http://127.0.0.1/hbs-managed/' + recipe.id
        const home = path.resolve(process.env.HBS_AUDIOLDM_TEST_HOME!)
        const runtime = new managed.ManagedModel(recipe, packagePaths(home, path.resolve('examples'), recipe))
        vi.spyOn(managed, 'managedModel').mockReturnValue(runtime)
        const options = { engine: 'generation', generationProtocol: 'audio', managedPackage: recipe.id,
          startup: 'on-demand', idleMinutes: 0, generationModels: { [recipe.model]: { kind: 'audio', enabled: true } } } as const
        vi.mocked(store.loadConfig).mockReturnValue({ ...local, providers: { [channelId]: { baseUrl, localRuntime: options } },
          audioGenerationSettings: { execution: channelId, channelId, model: recipe.model } })
        const read = () => controlLocalRuntime({ action: 'read', provider: channelId, baseUrl }, vi.fn())
        try {
          await controlLocalRuntime({ action: 'installPackage', provider: channelId, baseUrl }, vi.fn())
          await vi.waitFor(() => expect(runtime.busy).toBe(false), { timeout: 850000, interval: 500 })
          const state = await read()
          expect(state.modelPackage, JSON.stringify(state)).toMatchObject({ phase: 'ready', imported: false })
          expect(state.owned).toBe(false)
          const directory = queryAgentModels(harness.sessionId, new Set(['generate_audio']), { purpose: 'audio', details: true })
          expect(directory).toMatchObject({ items: [expect.objectContaining({ model: recipe.model, sampleRate: 16000, maxSeconds: 10 })] })
          const result = await invoke({ kind: 'sfx', prompt: 'A dog barking loudly several times outdoors, high quality recording.',
            durationSec: 5, steps: 30, seed: 224 })
          const delivery = readChatArtifactDeliveryResult(result)
          expect(delivery, JSON.stringify(result)).toMatchObject({ artifact: { kind: 'audio', durationSec: 5, mimeType: 'audio/wav',
            generation: { model: recipe.model, channelId, parameters: { steps: 30 }, result: { sampleRate: 16000, channels: 1 } } } })
          writeFileSync(path.join(home, 'managed-audioldm.wav'), readFileSync(delivery!.artifact.path))
          await vi.waitFor(() => expect(runtime.busy).toBe(false), { timeout: 30000 })
          expect((await read()).owned).toBe(false)
          expect(vi.mocked(fetch).mock.calls.every(([url]) => !String(url).includes('/audio/generations'))).toBe(true)
        } finally { runtime.dispose() }
      }, 900000,
    )

    it.skipIf(!process.env.HBS_AUDIO_VARIANT_HOME)(
      'imports an existing compatible folder under an independent ID, checks tensors and executes via the registered route', async () => {
        vi.unstubAllGlobals()
        vi.stubGlobal('fetch', vi.fn(globalThis.fetch))
        const { resolveRecipe } = await import('../../providers/local/model-engines')
        const { packagePaths } = await import('../../providers/local/model-package-install')
        const { storedLocalRuntime } = await import('../../providers/local/runtime-options')
        const managed = await import('../../providers/local/managed-models')
        const home = path.resolve(process.env.HBS_AUDIO_VARIANT_HOME!)
        const variant = 'custom-lab-effects'
        const id = 'audioldm-s-full-v2'
        const baseUrl = 'http://127.0.0.1/hbs-managed/' + id + '/' + variant
        const settings = storedLocalRuntime({ engine: 'generation', generationProtocol: 'audio', managedPackage: id,
          packageSource: 'local', startup: 'on-demand', idleMinutes: 0, generationModels: { [variant]: { kind: 'audio', enabled: true } } }, baseUrl).localRuntime!
        const recipe = resolveRecipe(id, settings)
        const runtime = new managed.ManagedModel(recipe, packagePaths(home, path.resolve('examples'), recipe))
        vi.spyOn(managed, 'managedModel').mockImplementation((packageId, selected) => {
          expect(resolveRecipe(packageId, selected).id).toBe(recipe.id)
          return runtime
        })
        vi.mocked(store.loadConfig).mockReturnValue({ ...local, providers: { [channelId]: { baseUrl, localRuntime: settings } },
          audioGenerationSettings: { execution: channelId, channelId, model: variant } })
        try {
          const official = packagePaths(home, path.resolve('examples'), resolveRecipe(id))
          await runtime.install(channelId, official.weights)
          const state = runtime.snapshot(channelId, settings)
          expect(state.modelPackage, JSON.stringify(state)).toMatchObject({ phase: 'ready', imported: true })
          const result = await invoke({ kind: 'ambience', prompt: 'Heavy rain falling on a tin roof, high quality field recording',
            durationSec: 6, steps: 25, seed: 13 })
          const delivery = readChatArtifactDeliveryResult(result)
          expect(delivery, JSON.stringify(result)).toMatchObject({ artifact: { kind: 'audio', durationSec: 6,
            generation: { model: variant, channelId, parameters: { steps: 25 }, result: { sampleRate: 16000 } } } })
          writeFileSync(path.join(home, 'managed-variant.wav'), readFileSync(delivery!.artifact.path))
          await vi.waitFor(() => expect(runtime.busy).toBe(false), { timeout: 30000 })
        } finally { runtime.dispose() }
      }, 900000,
    )

    it.skipIf(process.env.HBS_LIVE_MOSS !== '1')('generates a WAV through a live loopback MOSS server and the actual workspace tool', async () => {
      vi.unstubAllGlobals()
      vi.stubGlobal('fetch', vi.fn(globalThis.fetch))
      const result = await invoke()
      const delivery = readChatArtifactDeliveryResult(result)
      expect(delivery, JSON.stringify(result)).not.toBeNull()
      const artifact = delivery!.artifact
      expect(artifact).toMatchObject({ kind: 'audio', mimeType: 'audio/wav', durationSec: 8, generation: {
        model, channelId, parameters: { kind: 'ambience', steps: 60, seed: 224 }, result: { channels: 1, sampleRate: 48000 },
      } })
      expect(videoReceipts(db, harness.sessionId)).toHaveLength(1)
      expect(readFileSync(artifact.path).length).toBe(768044)
      mkdirSync('.tmp/audio-proof', { recursive: true })
      writeFileSync('.tmp/audio-proof/stream.wav', readFileSync(artifact.path))
      writeFileSync('.tmp/audio-proof/receipt.json', JSON.stringify(artifact, null, 2))
    }, 180000)

    it('routes arbitrary IDs by capability and delivers service-specific step counts without a built-in recipe', async () => {
      const custom: store.AppConfig = { activeMode: 'api', audioGenerationSettings: { execution: 'auto' },
        providers: { [channelId]: { baseUrl, localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'audio',
          generationModels: {
            first: { kind: 'audio', enabled: true, audioKinds: ['sfx'] },
            'custom/ambient': { kind: 'audio', enabled: true, audioKinds: ['ambience'] },
          } } } } }
      const selected = { channelId, model: 'custom/ambient' }
      expect(resolveAudioRoute(custom, args)).toEqual(selected)
      expect(resolveAudioRoute(custom, { kind: 'sfx' })).toEqual({ channelId, model: 'first' })
      expect(resolveAudioRoute(custom, { kind: 'instrumental' })).toEqual({ reason: 'unsupported_input' })
      expect(resolveAudioRoute(custom, { kind: 'sfx', ...selected })).toEqual({ reason: 'unsupported_input' })
      vi.mocked(store.loadConfig).mockReturnValue(custom)
      send.mockResolvedValueOnce(new Response(Uint8Array.from(wrapPcm16AsWav(Buffer.alloc(32000), 16000))))
      const result = await invoke({ ...args, steps: 14, durationSec: 36 })
      expect(readChatArtifactDeliveryResult(result)).toMatchObject({ artifact: { generation: { ...selected,
        parameters: { steps: 14, durationSec: 36 }, result: { sampleRate: 16000 } } } })
      expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject({ kind: 'ambience', model: selected.model, steps: 14 })
    })

    it('selects by worker limits even for renamed weights and keeps explicit choices intact', async () => {
      const managed = await import('../../providers/local/managed-models')
      vi.spyOn(managed, 'managedModel').mockReturnValue({ ready: true } as InstanceType<typeof managed.ManagedModel>)
      const service: store.AppConfig = { activeMode: 'api', providers: {
        'local-ldm': { baseUrl, localRuntime: { engine: 'generation', startup: 'on-demand', generationProtocol: 'audio',
          managedPackage: 'audioldm-s-full-v2', packageSource: 'local', generationModels: { renamed: { enabled: true, kind: 'audio' } } } },
        [channelId]: { baseUrl, localRuntime: { ...local.providers[channelId]!.localRuntime!, startup: 'on-demand', managedPackage: 'moss-sfx-v2' } },
      } }
      expect(resolveAudioRoute(service, { durationSec: 15 })).toEqual({ channelId, model })
      expect(resolveAudioRoute(service, { durationSec: 5, steps: 25 })).toEqual({ channelId: 'local-ldm', model: 'renamed' })
      expect(resolveAudioRoute(service, { durationSec: 15, model: 'renamed' })).toEqual({ channelId: 'local-ldm', model: 'renamed' })
      vi.mocked(store.loadConfig).mockReturnValue(service)
      const query = queryAgentModels(harness.sessionId, new Set(['generate_audio']), { purpose: 'audio', model: 'renamed', details: true })
      expect(query).toMatchObject({ items: [{ model: 'renamed', maxSeconds: 10, maxSeed: 2147483647, kindsSource: 'managed_package' }] })
    })

    it('preserves external durations, sampler steps and safe integer seeds even for a built-in model ID', async () => {
      send.mockResolvedValueOnce(new Response(Uint8Array.from(wrapPcm16AsWav(Buffer.alloc(32000), 16000))))
      const result = await invoke({ ...args, durationSec: 31.25, steps: 12, seed: 4294967295 })
      expect(readChatArtifactDeliveryResult(result)).toMatchObject({ artifact: { generation: {
        parameters: { durationSec: 31.25, steps: 12, seed: 4294967295 },
      } } })
      expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({ model, prompt, kind: 'ambience', seconds: 31.25, steps: 12, seed: 4294967295 })
    })

    it('leaves unrequested duration and steps to the external audio server', async () => {
      send.mockResolvedValueOnce(new Response(Uint8Array.from(wrapPcm16AsWav(Buffer.alloc(32000), 16000))))
      const result = await invoke({ prompt, kind: 'sfx', seed: 0 })
      expect(readChatArtifactDeliveryResult(result)?.artifact.generation?.parameters).toEqual({ kind: 'sfx', seed: 0 })
      expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({ model, prompt, kind: 'sfx', seed: 0 })
    })

    it('skips an uninstalled package during local selection without changing a fixed route', async () => {
      const managed = await import('../../providers/local/managed-models')
      vi.spyOn(managed, 'managedModel').mockReturnValue({ ready: false } as InstanceType<typeof managed.ManagedModel>)
      const config: store.AppConfig = { activeMode: 'api', providers: {
        [channelId]: { baseUrl, localRuntime: { ...local.providers[channelId]!.localRuntime!, managedPackage: 'moss-sfx-v2' } },
        'local-other': { baseUrl: 'http://127.0.0.1:9913/v1', localRuntime: { engine: 'generation', generationProtocol: 'audio',
          startup: 'connect', generationModels: { custom: { kind: 'audio', enabled: true } } } },
      } }
      expect(resolveAudioRoute(config, args)).toEqual({ channelId: 'local-other', model: 'custom' })
      expect(resolveAudioRoute({ ...config, audioGenerationSettings: local.audioGenerationSettings }, args))
        .toEqual({ reason: 'model_not_installed' })
      expect(send).not.toHaveBeenCalled()
    })

    it('runs MOSS through the host, saves an audio receipt and never resubmits a duplicate', async () => {
      const { clearAgentUsageInDatabase } = await import('../../persistence/agent-usage-ledger')
      clearAgentUsageInDatabase(db)
      send.mockResolvedValueOnce(new Response(Uint8Array.from(wrapPcm16AsWav(Buffer.alloc(96000), 48000))))
      const result = await invoke()
      const delivery = readChatArtifactDeliveryResult(result)
      expect(delivery, JSON.stringify(result)).not.toBeNull()
      expect(delivery?.artifact).toMatchObject({ kind: 'audio', durationSec: 1, mimeType: 'audio/wav',
        generation: { kind: 'audio', channelId, model, parameters: { seed: 224, steps: 60, durationSec: 8 }, result: { sampleRate: 48000, channels: 1 } } })
      expect(send.mock.calls[0]?.[0]).toBe(baseUrl + '/audio/generations')
      expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({ prompt, kind: 'ambience', seconds: 8, model, steps: 60, seed: 224 })
      expect(videoReceipts(db, harness.sessionId)).toHaveLength(1)
      expect(jobData()).not.toContain(prompt)
      await expect(generateAudioArtifact(args, harness.sessionId, harness.executionContext('workspace-write'),
        harness.installedFilesystemAuthority!, new AbortController().signal, false, { invocation })).rejects.toMatchObject({ code: 'audio_submission_conflict' })
      expect(attempts()).toBe(1)
      expect(db.prepare("SELECT durationMs, requests FROM agent_usage_facts WHERE capability='audio.generate'").all())
        .toEqual([{ durationMs: 1000, requests: 1 }])
    })

    it('respects disabled routes, scope choices, output boundaries and local duration limits before posting', async () => {
      const audio = (patch: Record<string, unknown>) => generateAudioArtifact({ ...args, ...patch }, harness.sessionId,
        harness.executionContext('workspace-write'), harness.installedFilesystemAuthority!, new AbortController().signal, false, { invocation })
      expect(resolveAudioRoute({ ...local, audioGenerationSettings: { execution: 'off' } }).reason).toBe('disabled')
      expect(resolveAudioRoute(local, { kind: 'instrumental' }).reason).toBe('unsupported_input')
      expect(resolveAudioRoute({ ...local, providers: { [channelId]: { ...local.providers[channelId], baseUrl: 'https://example.org/v1' } } }).reason).toBeTruthy()
      await expect(audio({ seed: Number.MAX_SAFE_INTEGER + 1 })).rejects.toMatchObject({ code: 'audio_invalid_parameters' })
      await expect(audio({ saveToPath: 'audio.mp4' })).rejects.toMatchObject({ code: 'audio_invalid_parameters' })
      await expect(audio({ saveToPath: '../other.wav' })).rejects.toThrow()
      const managed = await import('../../providers/local/managed-models')
      vi.spyOn(managed, 'managedModel').mockReturnValue({ ready: true } as InstanceType<typeof managed.ManagedModel>)
      vi.mocked(store.loadConfig).mockReturnValue({ ...local, providers: { [channelId]: { baseUrl,
        localRuntime: { ...local.providers[channelId]!.localRuntime!, startup: 'on-demand', managedPackage: 'moss-sfx-v2' } } } })
      for (const patch of [{ durationSec: 31 }, { steps: 12 }, { seed: 2147483648 }]) {
        await expect(audio(patch)).rejects.toMatchObject({ code: 'audio_invalid_parameters' })
      }
      expect(attempts()).toBe(0)
    })

    it('routes the official Seed Audio model and separates credentials from the download', async () => {
      const cloud: store.AppConfig = { ...config,
        providers: { volcengine: { ...config.providers.volcengine, modelAllowlistMode: 'explicit', modelAllowlist: [SEED_AUDIO_MODEL] } },
        audioGenerationSettings: { execution: 'volcengine', channelId: 'volcengine', model: SEED_AUDIO_MODEL } }
      expect(resolveAudioRoute(cloud)).toEqual({ channelId: 'volcengine', model: SEED_AUDIO_MODEL })
      const download = vi.fn(async (_url: URL, _options?: RequestInit) => new Response(Uint8Array.from(wrapPcm16AsWav(Buffer.alloc(4800), 48000))))
      vi.mocked(store.loadConfig).mockReturnValue(cloud)
      vi.spyOn(mediaNetwork, 'createPinnedHttpFetch').mockReturnValue(download)
      send.mockResolvedValueOnce(Response.json({ content: { audios: [{ url }] }, usage: { duration_ms: 500 } }))
      const result = await invoke({ kind: 'sfx', prompt, durationSec: 2 })
      const receipt = readChatArtifactDeliveryResult(result)
      expect(receipt, JSON.stringify(result)).toMatchObject({ artifact: { kind: 'audio', durationSec: 0.05,
        generation: { model: SEED_AUDIO_MODEL, parameters: { durationSec: 2 }, result: { billableMs: 500, durationSec: 0.05 } } } })
      expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject({ model: SEED_AUDIO_MODEL,
        content: [{ type: 'text', text: expect.stringContaining(prompt) }], output_format: 'wav', audio_config: { sample_rate: 48000 } })
      expect(jobData()).not.toContain(apiKey)
      expect(jobData()).not.toContain('private-signed-url')
      expect(send.mock.calls[0]?.[0]).toBe('https://ark.cn-beijing.volces.com/api/v3/contents/generations')
      expect(send.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer ' + apiKey })
      expect(download).toHaveBeenCalledOnce()
      expect(download.mock.calls[0]?.[1]?.headers).toBeUndefined()
      expect(download.mock.calls[0]?.[1]?.redirect).toBe('error')
      expect(resolveAudioRoute({ ...cloud, providers: { volcengine: { ...cloud.providers.volcengine, baseUrl: 'https://example.org/api/v3' } } }).reason).toBeTruthy()
    })

    it('discovers the local route and projects file-only output without an automatic card', async () => {
      const directory = queryAgentModels(harness.sessionId, new Set(['generate_audio']), { purpose: 'audio', details: true })
      expect(directory).toMatchObject({ items: [{ model, channelId, kinds: ['sfx', 'ambience'], kindsSource: 'default',
        localGeneration: { protocol: 'audio', limitsSource: 'unknown' } }] })
      expect(JSON.stringify(directory)).not.toMatch(/maxSeconds|defaultSteps|maxSeed/u)
      expect(send).not.toHaveBeenCalled()
      send.mockResolvedValueOnce(new Response(Uint8Array.from(wrapPcm16AsWav(Buffer.alloc(9600), 48000))))
      const result = await invoke({ ...args, delivery: 'file_only' })
      expect(result.status).toBe('completed')
      expect(readChatArtifactDeliveryResult(result)).toBeNull()
      expect(videoReceipts(db, harness.sessionId)).toEqual([])
      expect(JSON.stringify(result)).toContain('file_only')
    })

    it('does not accept a corrupt WAV as a completed file', async () => {
      send.mockResolvedValueOnce(new Response('RIFF....WAVE'))
      await expect(generateAudioArtifact(args, harness.sessionId, harness.executionContext('workspace-write'),
        harness.installedFilesystemAuthority!, new AbortController().signal, false, { invocation })).rejects.toThrow()
      expect(videoReceipts(db, harness.sessionId)).toEqual([])
    })
  })

  function allowTransfer() {
    const host = new approvals.HumanToolApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false })
    vi.spyOn(approvals, 'currentHumanToolApprovalHost').mockReturnValue(host)
    return vi.spyOn(host, 'request').mockResolvedValue({ approved: true })
  }

  function configureMuse() {
    vi.mocked(store.loadConfig).mockReturnValue({ activeMode: 'api',
      providers: { meta_muse: { apiKeys: [{ id: 'key1', apiKey, name: 'Studio' }] } },
      videoGenerationSettings: { execution: 'meta_muse', channelId: 'meta_muse', model: 'muse-video-2.0' },
    })
  }

  it('sends a pinned clip to a selected local vLLM model and preserves its sampling receipt', async () => {
    const channelId = 'local-vllm'
    const modelId = 'clip-editor'
    const service = await import('../../providers/local/generation-service')
    vi.spyOn(service, 'ensureGenerationService').mockResolvedValue()
    vi.mocked(store.loadConfig).mockReturnValue({ activeMode: 'api', providers: {
      [channelId]: { baseUrl: 'http://127.0.0.1:17865/v1', localRuntime: { engine: 'generation', startup: 'connect',
        generationProtocol: 'openai', generationModels: {
          [modelId]: { kind: 'video', enabled: true, media: { protocol: 'vllm-videos', mode: 'sync' } },
        } } },
    }, videoGenerationSettings: { execution: 'auto', channelId, model: modelId } })
    writeFileSync(path.join(harness.workspaceRoot, 'sample.mp4'), bytes)
    send.mockResolvedValueOnce(response())
    const tool = await harness.resolveTool(harness.createBinding(['generate_video']).binding, 'generate_video')
    const result = await tool.execute(harness.toolExecutionContext({ prompt: 'test', referenceVideoPaths: ['sample.mp4'],
      numFrames: 129, steps: 25, guidanceScale: 1.5, fps: 24 }, { callId: 'vid' }))
    expect(send, JSON.stringify(result.content)).toHaveBeenCalledOnce()
    expect(String(send.mock.calls[0]![0])).toBe('http://127.0.0.1:17865/v1/videos/sync')
    const form = send.mock.calls[0]![1]!.body as FormData
    expect(form.get('input_reference')).toMatchObject({ type: 'video/mp4', size: bytes.length })
    expect(form.has('input_references')).toBe(false)
    expect(form.get('num_frames')).toBe('129')
    expect(videoReceipts(db, harness.sessionId)[0]?.delivery.artifact.generation).toMatchObject({
      inputs: ['referenceVideo0'], parameters: { numFrames: 129, steps: 25, guidanceScale: 1.5, fps: 24 },
    })
  })

  it('pins and approves all Muse sources, preserving separate numbering and continuation', async () => {
    configureMuse()
    const approve = allowTransfer()
    const clip = Buffer.from(bytes)
    const wav = Buffer.from('RIFF0000WAVEfmt audio')
    const mp3 = Buffer.from('ID3fixture')
    const mov = Buffer.from('0000ftypqt  fixture')
    const file = 'scene.mp4'
    const sources = { [file]: clip, 'segue.mov': mov, 'sound.wav': wav, 'music.mp3': mp3 }
    for (const [name, data] of Object.entries(sources)) writeFileSync(path.join(harness.workspaceRoot, name), data)
    send.mockResolvedValueOnce(Response.json({ id: 'vid-muse', status: 'completed', seconds: '8' })).mockResolvedValueOnce(response())
    const tool = await harness.resolveTool(harness.createBinding(['generate_video']).binding, 'generate_video')
    const result = await tool.execute(harness.toolExecutionContext({
      prompt: 'Continue the previous video with @Video1 and @Audio2', previousVideoPath: 'segue.mov',
      referenceVideoPaths: [file], referenceAudioPaths: ['sound.wav', 'music.mp3'], durationSec: 8,
    }, { callId: 'vid' }))
    expect(approve, JSON.stringify(result.content)).toHaveBeenCalledOnce()
    const event = approve.mock.calls[0]![0].event
    expect(event).toMatchObject({ destination: expect.stringContaining('api.meta.ai') })
    for (const name of Object.keys(sources)) expect(JSON.stringify(event)).toContain(name)
    expect(attempts()).toBe(1)
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toMatchObject({
      previous_video: { video_url: 'data:video/quicktime;base64,' + mov.toString('base64') },
      reference_videos: [{ video_url: 'data:video/mp4;base64,' + clip.toString('base64') }],
      reference_audios: [{ audio_url: 'data:audio/wav;base64,' + wav.toString('base64') },
        { audio_url: 'data:audio/mpeg;base64,' + mp3.toString('base64') }],
    })
    expect(send.mock.calls[1]?.[0]).toBe('https://api.meta.ai/v1/videos/vid-muse/content')
    expect(jobData()).not.toMatch(/scene\.mp4|sound\.wav|base64|segue\.mov/u)
    expect(jobData()).toContain('previousVideo')
    expect(videoReceipts(db, harness.sessionId)).toHaveLength(1)
  })

  it.each([400, 413, 503])('distinguishes Muse rejection from an uncertain POST (HTTP %i)', async status => {
    configureMuse()
    send.mockResolvedValueOnce(new Response('private raw error', { status }))
    await expect(generate()).rejects.toMatchObject({
      code: status === 503 ? 'video_submission_unknown' : 'video_submission_rejected',
    })
    expect(JSON.parse(jobData()).phase).toBe(status === 503 ? 'submitting' : 'failed')
    expect(jobData()).not.toContain('private raw error')
    expect(attempts()).toBe(1)
  })

  it('resumes a Muse continuation by job ID without rereading or uploading the source again', async () => {
    configureMuse()
    const file = path.join(harness.workspaceRoot, 'prior.mp4')
    writeFileSync(file, bytes)
    send.mockResolvedValueOnce(Response.json({ id: 'muse-job' })).mockRejectedValueOnce(new Error('offline'))
    await expect(generate({ previousVideoPath: 'prior.mp4' })).rejects.toThrow()
    expect(pendingVideoJobs(db)[0]).toMatchObject({ phase: 'accepted', upstream: 'muse-job' })
    unlinkSync(file)
    send.mockResolvedValueOnce(Response.json({ id: 'muse-job', status: 'completed', seconds: '8' })).mockResolvedValueOnce(response())
    await recoverVideoJobs({ ...options(), config: store.loadConfig() })
    expect(attempts()).toBe(1)
    expect(videoReceipts(db, harness.sessionId)[0]?.delivery.artifact.generation?.inputs).toEqual(['previousVideo'])
  })

  it('rejects mismatched or changed sources without sending a video request', async () => {
    const filename = path.join(harness.workspaceRoot, 'input.wav')
    writeFileSync(filename, 'RIFF0000WAVEcontent')
    await expect(generate({ referenceAudioPaths: ['input.wav'] })).rejects.toThrow()
    configureMuse()
    await expect(generate({ previousVideoPath: 'input.wav' })).rejects.toThrow()
    await expect(generate({ referenceVideoPaths: [null] })).rejects.toThrow()
    await expect(generate({ referenceAudioPaths: Array(6).fill('input.wav') })).rejects.toThrow()
    const approval = allowTransfer()
    approval.mockImplementationOnce(async () => {
      writeFileSync(filename, 'RIFF0000WAVEchanged')
      return { approved: true }
    })
    const tool = await harness.resolveTool(harness.createBinding(['generate_video']).binding, 'generate_video')
    const result = await tool.execute(harness.toolExecutionContext({ prompt: 'clip', referenceAudioPaths: ['input.wav'] }, { callId: 'vid' }))
    expect(JSON.stringify(result.content)).toContain('image_transfer_source_changed')
    expect(send).not.toHaveBeenCalled()
  })

  it('binds video approval to the final credential endpoint and changes consent when credentials rotate', async () => {
    const approve = allowTransfer()
    const image = await encodeFixture({ create: { width: 32, height: 32, channels: 3, background: { r: 12, g: 23, b: 35 } } })
    writeFileSync(path.join(harness.workspaceRoot, 'clip.png'), image)
    const channel = { baseUrl: 'https://default.example.org/v1', keyRotationMode: 'round_robin', apiKeys: [
      { id: 'key1', name: 'A', apiKey, baseUrl: 'https://studio.example.org/v1' },
      { id: 'key2', name: 'B', apiKey: 'fixture-two', baseUrl: 'https://alternative.example.org/v1' },
    ] }
    vi.mocked(store.loadConfig).mockReturnValue({ activeMode: 'api', providers: { openai: channel },
      videoGenerationSettings: { execution: 'openai', channelId: 'openai', model: 'sora-2' } } as store.AppConfig)
    send.mockResolvedValueOnce(response())
    const tool = await harness.resolveTool(harness.createBinding(['generate_video']).binding, 'generate_video')
    const run = (callId: string) => tool.execute(harness.toolExecutionContext({ prompt: 'clip', firstFramePath: 'clip.png' }, { callId }))
    approve.mockImplementationOnce(async input => { input.onSessionRemember?.(); return { approved: true } })
    const result = await run('vid')
    expect(approve, JSON.stringify(result.content)).toHaveBeenCalledOnce()
    expect(approve.mock.calls[0]![0].event).toMatchObject({ destination: expect.stringContaining('studio.example.org') })
    expect(String(send.mock.calls[0]?.[0])).toContain('studio.example.org')
    vi.mocked(pool.selectProviderCredential).mockReturnValue({ credentialId: 'key2', reason: 'fixed' })
    approve.mockResolvedValue({ approved: false, status: 'denied', message: 'No' })
    const denied = await run('another')
    expect(approve.mock.calls[1]?.[0].event).toMatchObject({ destination: expect.stringContaining('alternative.example.org') })
    expect(JSON.stringify(denied.content)).toContain('image_transfer_denied')
    expect(send).toHaveBeenCalledOnce()
  })

  async function generateManagedFrame() {
    const image = await encodeFixture({ create: { width: 128, height: 128, channels: 3, background: { r: 21, g: 45, b: 86 } } })
    send.mockResolvedValueOnce(Response.json({ data: [{ b64_json: image.toString('base64') }], output_format: 'png' }))
    const current = store.loadConfig()
    vi.mocked(store.loadConfig).mockReturnValue({
      ...current, providers: { ...current.providers, openai: { apiKeys: [{ id: 'key1', apiKey, name: 'demo' }] } },
      imageGenerationSettings: { execution: 'openai', openaiModel: 'gpt-image-2.6-flare' },
    })
    const { binding } = harness.createBinding(['generate_image'])
    const result = await (await harness.resolveTool(binding, 'generate_image')).execute(
      harness.toolExecutionContext({ prompt: 'still', delivery: 'file_only' }, { callId: 'frame' }))
    expect(result.status, JSON.stringify(result)).toBe('completed')
    expect(readChatArtifactDeliveryResult(result)).toBeNull()
    const payload = JSON.parse(result.content[0]?.type === 'text' ? result.content[0].text : '{}')
    expect(payload.data).toMatchObject({ toolName: 'generate_image', data: { delivery: 'file_only', mimeType: 'image/png', path: expect.any(String) } })
    expect(payload.data.data.generation).toMatchObject({ kind: 'image', channelId: 'openai', result: { width: 128, height: 128 } })
    const absolute: string = payload.data.data.path
    expect(path.dirname(absolute)).toBe(path.join(storage.root, 'managed', 'Workspaces', 'Default', 'generated-images'))
    expect(existsSync(path.join(harness.workspaceRoot, 'generated-images'))).toBe(false)
    expect(send).toHaveBeenCalledOnce()
    send.mockClear()
    return { image, absolute, relative: 'generated-images/' + path.basename(absolute) }
  }

  it('checks managed motion limits before launch and records defaults without a cloud credential', async () => {
    const managed = await import('../../providers/local/managed-models')
    const service = await import('../../providers/local/generation-service')
    const runtime = { ready: false }
    vi.spyOn(managed, 'managedModel').mockReturnValue(runtime as InstanceType<typeof managed.ManagedModel>)
    const run = vi.spyOn(service, 'requestManagedGeneration').mockResolvedValue(bytes)
    const channelId = 'local-motion'
    const model = 'my-motion'
    const baseUrl = 'http://127.0.0.1/hbs-managed/test'
    vi.mocked(store.loadConfig).mockReturnValue({ activeMode: 'api', providers: {
      [channelId]: { baseUrl, localRuntime: { engine: 'generation', generationProtocol: 'openai', managedPackage: 'animatediff-lightning',
        startup: 'on-demand', generationModels: { [model]: { kind: 'video', enabled: true } } } },
    }, videoGenerationSettings: { execution: channelId, channelId, model } })
    await expect(generate({ durationSec: 2 })).rejects.toThrow()
    runtime.ready = true
    for (const patch of [{ durationSec: 8 }, { generateAudio: true }, { resolution: '720p' }, { aspectRatio: '4:3' }]) {
      await expect(generate({ durationSec: 2, ...patch })).rejects.toThrow()
    }
    expect(run).not.toHaveBeenCalled()
    const { artifact } = await generate({ durationSec: undefined })
    expect(artifact).toMatchObject({ durationSec: 2, generation: { channelId, model, parameters: {
      fps: 8, durationSec: 2, resolution: '288p', aspectRatio: '16:9',
    } } })
    expect(run).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
  })

  it('applies local video defaults, preserves an explicit zero seed and rejects undeclared targets', async () => {
    const local: store.AppConfig = { activeMode: 'api', providers: {
      'local-art': { baseUrl: 'http://127.0.0.1:8790/v1', localRuntime: {
        engine: 'generation', generationProtocol: 'openai', startup: 'connect', generationModels: {
          clip: { kind: 'video', enabled: true, seed: 31, resolution: '720p', locked: true },
        },
      } },
    }, videoGenerationSettings: { execution: 'local-art', channelId: 'local-art', model: 'clip' } }
    vi.mocked(store.loadConfig).mockReturnValue(local)
    send.mockResolvedValueOnce(response())
    await expect(generate({ model: 'not-registered' })).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    const { artifact } = await generate({ seed: 0 })
    expect(artifact.kind).toBe('video')
    expect(send.mock.calls[0]?.[0]).toBe('http://127.0.0.1:8790/v1/videos')
    const form = send.mock.calls[0]?.[1]?.body as FormData
    expect(form.get('seed')).toBe('0')
    expect(form.get('size')).toBe('720p')
  })

  describe('generated GLB delivery', () => {
    const sceneConfig: store.AppConfig = {
      activeMode: 'api', providers: { tencent_hunyuan: { apiKeys: [{ id: 'key1', apiKey, name: 'Studio' }] } },
      model3dGenerationSettings: { execution: 'tencent_hunyuan', channelId: 'tencent_hunyuan', model: 'hy-3d-3.6' },
    }
    const complete = () => Response.json({ status: 'completed', data: [{ type: 'obj', url: 'file:///wrong' }, { type: 'glb', url }],
      result_credit_consumed: 45, result_credit_details: JSON.stringify({ generate_type_normal: 45, link: url }) })
    const download = (external = false) => {
      const json = JSON.stringify({ asset: { version: '2.0' }, buffers: [{ byteLength: 36 }],
        bufferViews: [{ buffer: 0, byteLength: 36 }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], scene: 0,
        ...(external && { images: [{ uri: 'borrow.png' }] }) })
      const size = Math.ceil(json.length / 4) * 4
      const data = Buffer.alloc(size + 64)
      data.write('glTF')
      data.writeUInt32LE(2, 4)
      data.writeUInt32LE(data.length, 8)
      data.writeUInt32LE(size, 12)
      data.write('JSON', 16)
      data.write(json.padEnd(size), 20)
      data.writeUInt32LE(36, 20 + size)
      data.write('BIN', 24 + size)
      data.writeFloatLE(1, 28 + size + 12)
      data.writeFloatLE(1, 28 + size + 28)
      return new Response(data)
    }
    const scene = (args: Record<string, unknown> = {}, signal = new AbortController().signal) =>
      generateModel3dArtifact({ prompt: 'a camera', ...args }, harness.sessionId,
        harness.executionContext('workspace-write'), harness.installedFilesystemAuthority!, signal, false, { invocation, progress })
    const recovery = () => ({ ...options(), config: sceneConfig })
    const submissions = () => send.mock.calls.filter(([url]) => String(url).endsWith('/submit')).length
    const ageTask = () => db.prepare(`UPDATE generated_video_tasks SET record = json_set(record, '$.acceptedAt', ?)`)
      .run(Date.now() - 24 * 60 * 60 * 1000)
    beforeEach(() => {
      db.prepare('UPDATE messages SET tool_calls=?').run(JSON.stringify([{ id: 'vid', name: 'generate_3d' }]))
      vi.mocked(store.loadConfig).mockReturnValue(sceneConfig)
    })

    it('recovers a local GLB by its accepted id without sending the prompt or creating another task', async () => {
      const endpoint = 'http://127.0.0.1:8888/v1'
      const channelId = 'local-mesh'
      const local: store.AppConfig = { activeMode: 'api', providers: {
        [channelId]: { baseUrl: endpoint, localRuntime: { engine: 'generation', generationProtocol: 'model3d', startup: 'connect',
          generationModels: { mesh: { kind: 'model3d', enabled: true, mode: 'geometry', locked: true } } } },
      }, model3dGenerationSettings: { execution: channelId, channelId, model: 'mesh' } }
      vi.mocked(store.loadConfig).mockReturnValue(local)
      send.mockResolvedValueOnce(Response.json({ id, status: 'completed' })).mockRejectedValueOnce(new Error('offline'))
      await expect(scene()).rejects.toThrow()
      expect(send.mock.calls[0]?.[0]).toBe(endpoint + '/models/3d/generations')
      expect((send.mock.calls[0]?.[1]?.body as FormData).get('mode')).toBe('geometry')
      expect(pendingVideoJobs(db)[0]?.upstream).toBe(id)
      send.mockResolvedValueOnce(Response.json({ id, status: 'completed' })).mockResolvedValueOnce(download())
      await recoverVideoJobs({ ...recovery(), config: local })
      await recoverVideoJobs({ ...recovery(), config: local })
      expect(send.mock.calls[2]?.[0]).toBe(endpoint + '/models/3d/generations/' + id)
      expect(attempts()).toBe(1)
      expect(videoReceipts(db, harness.sessionId)).toHaveLength(1)
    })

    it('saves a verified model under the managed root and returns a single scene receipt', async () => {
      send.mockResolvedValueOnce(created()).mockResolvedValueOnce(complete()).mockResolvedValueOnce(download())
      const { artifact } = await scene()
      expect(artifact).toMatchObject({ kind: 'scene', mimeType: 'model/gltf-binary' })
      expect(path.dirname(artifact.path)).toBe(path.join(storage.root, 'managed', 'Workspaces', 'Default', 'generated-3d'))
      expect(readFileSync(artifact.path)).toEqual(Buffer.from(await download().arrayBuffer()))
      expect(JSON.parse(jobData()).usage).toEqual({ credits: 45, creditDetails: { generate_type_normal: 45 } })
      expect(jobData()).not.toContain(apiKey)
      expect(jobData()).not.toContain('private-signed-url')
      expect(jobData()).not.toContain('a camera')
      expect(progress.mock.calls.map(([p]) => [p.kind, p.phase])).toEqual([
        ['model3d_generation', 'preparing'], ['model3d_generation', 'receiving'], ['model3d_generation', 'saving'],
      ])
      expect(videoReceipts(db, harness.sessionId)).toEqual([{ callId: 'vid', messageIds: ['a1'], delivery: expect.objectContaining({ artifact }) }])
      await expect(scene()).rejects.toMatchObject({ code: 'model3d_submission_conflict' })
      expect(submissions()).toBe(1)
    })

    it('retries a download after reopening only for its original message, without another submission', async () => {
      const { clearAgentUsageInDatabase } = await import('../../persistence/agent-usage-ledger')
      clearAgentUsageInDatabase(db)
      const credits = () => db.prepare("SELECT requests,providerCredits FROM agent_usage_facts WHERE capability='model3d.generate'").all()
      send.mockResolvedValueOnce(created()).mockResolvedValueOnce(complete()).mockRejectedValueOnce(new Error('offline'))
      await expect(scene({ outputPath: 'camera.glb' })).rejects.toMatchObject({ code: 'model3d_recovery_pending' })
      expect(JSON.parse(jobData()).usage).toHaveProperty('credits', 45)
      expect(credits()).toEqual([{ requests: 1, providerCredits: 45 }])
      const location = db.name
      db.close()
      db = new Database(location)
      const stop = startVideoRecovery(notify)
      try {
        await expect(retryModel3dDownload(harness.sessionId, 'other', 'vid')).rejects.toThrow()
        await expect(retryModel3dDownload(harness.sessionId, 'a1', 'other')).rejects.toThrow()
        send.mockResolvedValueOnce(complete()).mockResolvedValueOnce(download())
        await Promise.all([retryModel3dDownload(harness.sessionId, 'a1', 'vid'), recoverVideoJobs(recovery())])
        expect(credits()).toEqual([{ requests: 1, providerCredits: 45 }])
        expect(notify).toHaveBeenCalledExactlyOnceWith(harness.sessionId)
        expect(submissions()).toBe(1)
        expect(send).toHaveBeenCalledTimes(5)
        expect(readFileSync(path.join(harness.workspaceRoot, 'camera.glb'))).toEqual(Buffer.from(await download().arrayBuffer()))
        await expect(retryModel3dDownload(harness.sessionId, 'a1', 'vid')).rejects.toThrow()
      } finally { stop() }
    })

    it('does not resubmit an ambiguous 3D operation', async () => {
      await expect(scene()).rejects.toMatchObject({ code: 'model3d_submission_unknown' })
      expect(await recoverVideoJobs(recovery())).toEqual([])
      await expect(scene()).rejects.toMatchObject({ code: 'model3d_submission_conflict' })
      expect(submissions()).toBe(1)
    })

    it('does not retain multi-view input URLs or send them a second time on recovery', async () => {
      const viewUrls = { front: 'https://images.example.com/front.png', right: 'https://images.example.com/right.png' }
      send.mockResolvedValueOnce(created())
      await expect(scene({ prompt: undefined, viewUrls })).rejects.toMatchObject({ code: 'model3d_recovery_pending' })
      expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toMatchObject({
        image_url: viewUrls.front, multi_view_images: [{ view_type: 'right', view_image_url: viewUrls.right }],
      })
      expect(jobData()).not.toContain('images.example.com')
      send.mockResolvedValueOnce(complete()).mockResolvedValueOnce(download())
      await recoverVideoJobs(recovery())
      expect(JSON.parse(String(send.mock.calls[2]![1]?.body))).toEqual({ id, model: 'hy-3d-3.6' })
      expect(jobData()).not.toContain('images.example.com')
      expect(submissions()).toBe(1)
    })

    it('never forwards multi-view references to a plugin fallback or another channel', async () => {
      const routes = await import('../model3d-generation/model3d-routing')
      const extension = await import('../../extensions/extension-modality-provider')
      vi.spyOn(routes, 'resolveModel3dRoute').mockReturnValue({ channelId: 'plugin:example:mesh', model: 'mesh' })
      const plugin = vi.spyOn(extension, 'callModalityProvider')
      const viewUrls = { front: 'https://images.example.com/f.png', left: 'https://images.example.com/l.png' }
      await expect(withGeneratedModel3d({ viewUrls }, {}, new AbortController().signal, async () => null, sceneConfig, send))
        .rejects.toMatchObject({ code: 'model3d_unsupported_input' })
      expect(plugin).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it('does not query a Hy3D task past its documented lifetime or expire an older record without a known acceptance time', async () => {
      send.mockResolvedValueOnce(created())
      await expect(scene()).rejects.toMatchObject({ code: 'model3d_recovery_pending' })
      expect(pendingVideoJobs(db)[0]?.acceptedAt).toBeGreaterThan(0)
      db.prepare(`UPDATE generated_video_tasks SET record = json_remove(record, '$.acceptedAt')`).run()
      await recoverVideoJobs(recovery())
      expect(pendingVideoJobs(db)).toHaveLength(1)
      expect(send).toHaveBeenCalledTimes(3)
      ageTask()
      await recoverVideoJobs(recovery())
      expect(pendingVideoJobs(db)).toEqual([])
      expect(JSON.parse(jobData()).phase).toBe('expired')
      expect(send).toHaveBeenCalledTimes(3)
    })

    it('never binds an untrusted GLB to neighbouring files or emits a receipt for a rejected file', async () => {
      send.mockResolvedValueOnce(created()).mockResolvedValueOnce(complete()).mockResolvedValueOnce(download(true))
      await expect(scene({ outputPath: 'external.glb' })).rejects.toMatchObject({ code: 'model3d_invalid_result' })
      expect(readdirSync(harness.workspaceRoot)).not.toContain('external.glb')
      expect(videoReceipts(db, harness.sessionId)).toEqual([])
      expect(pendingVideoJobs(db)).toEqual([])
      await recoverVideoJobs(recovery())
      expect(send).toHaveBeenCalledTimes(3)
    })

    it('resumes only an accepted job after stop, protects a new local file and reuses the private stage', async () => {
      const controller = new AbortController()
      send.mockResolvedValueOnce(created()).mockImplementationOnce(async () => {
        markVideoStopRequested(harness.sessionId)
        controller.abort()
        throw controller.signal.reason
      })
      await expect(scene({ outputPath: 'staged.glb' }, controller.signal)).rejects.toHaveProperty('name', 'AbortError')
      expect(pendingVideoJobs(db)).toMatchObject([{ kind: 'model3d', phase: 'accepted', upstream: id }])
      const unrelated = { ...sceneConfig, providers: { tencent_hunyuan: { apiKeys: [{ id: 'key1', apiKey: 'changed', name: 'Studio' }] } } }
      await recoverVideoJobs({ ...recovery(), config: unrelated })
      expect(send).toHaveBeenCalledTimes(2)
      const dest = path.join(harness.workspaceRoot, 'staged.glb')
      writeFileSync(dest, 'existing')
      send.mockResolvedValueOnce(complete()).mockResolvedValueOnce(download())
      await recoverVideoJobs(recovery())
      expect(readFileSync(dest, 'utf8')).toBe('existing')
      expect(pendingVideoJobs(db)).toMatchObject([{ phase: 'staged' }])
      ageTask()
      const { renameSync } = await import('node:fs')
      renameSync(dest, dest + '.bak')
      await recoverVideoJobs(recovery())
      expect(readFileSync(dest)).toEqual(Buffer.from(await download().arrayBuffer()))
      expect(submissions()).toBe(1)
      expect(send).toHaveBeenCalledTimes(4)
      expect(notify).toHaveBeenCalledOnce()
    })

    it('passes the pinned source image through the Harness, saves one GLB and auto-delivers it', async () => {
      allowTransfer()
      const image = readFileSync(path.resolve('src/assets/brand/hongbaoshu-mark.png'))
      writeFileSync(path.join(harness.workspaceRoot, 'camera.png'), image)
      send.mockResolvedValueOnce(created()).mockResolvedValueOnce(complete()).mockResolvedValueOnce(download())
      const { binding } = harness.createBinding(['generate_3d'])
      const tool = await harness.resolveTool(binding, 'generate_3d')
      const result = await tool.execute(harness.toolExecutionContext({
        sourceImage: 'camera.png', mode: 'geometry', title: 'Camera', delivery: 'auto',
      }, { callId: 'vid' }))
      expect(result.status, JSON.stringify(result)).toBe('completed')
      const artifact = readChatArtifactDeliveryResult(result)?.artifact
      expect(artifact).toMatchObject({ kind: 'scene', name: 'Camera', mimeType: 'model/gltf-binary' })
      expect(readFileSync(artifact!.path)).toEqual(Buffer.from(await download().arrayBuffer()))
      expect(videoReceipts(db, harness.sessionId)).toHaveLength(1)
      expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toEqual({
        model: 'hy-3d-3.6', generate_type: 'Geometry', image_base64: image.toString('base64'),
      })
      expect(submissions()).toBe(1)
    })

    it.each([':read-only', ':danger-full-access'] as const)('accepts a file-only image as a 3D source in a %s Git session', async profileId => {
      const approval = allowTransfer()
      const { image, absolute } = await generateManagedFrame()
      send.mockResolvedValueOnce(created()).mockResolvedValueOnce(complete()).mockResolvedValueOnce(download())
      const { binding } = harness.createBinding(['generate_3d'], undefined, { profileId })
      const tool = await harness.resolveTool(binding, 'generate_3d')
      const result = await tool.execute(harness.toolExecutionContext({ sourceImage: absolute }, { callId: 'vid' }))
      expect(result.status, JSON.stringify(result)).toBe('completed')
      expect(readChatArtifactDeliveryResult(result)?.artifact.kind).toBe('scene')
      if (profileId === ':danger-full-access') expect(approval).not.toHaveBeenCalled()
      else expect(approval.mock.calls[0]?.[0].event).toMatchObject({ requestKind: 'image_transfer', source: expect.stringContaining('openai'), purpose: 'model3d' })
      expect(JSON.parse(String(send.mock.calls[0]![1]?.body)).image_base64).toBe(image.toString('base64'))
      expect(submissions()).toBe(1)
      expect(videoReceipts(db, harness.sessionId)).toHaveLength(1)
      expect(existsSync(path.join(harness.workspaceRoot, 'generated-images'))).toBe(false)
    })

    it('rejects unapproved paths and invalid request combinations before submission', async () => {
      await expect(scene({ outputPath: '../escape.glb' })).rejects.toThrow()
      await expect(scene({ outputPath: 'camera.gltf' })).rejects.toThrow()
      await expect(scene({ sourceImage: 'extra.png' })).rejects.toThrow()
      await expect(scene({ prompt: undefined, sourceImage: '../private.png' })).rejects.toThrow()
      await expect(scene({ mode: 'geometry', pbr: true })).rejects.toThrow()
      expect(send).not.toHaveBeenCalled()
    })

    it('allows an explicit delivery after file-only model generation through the Harness', async () => {
      send.mockResolvedValueOnce(created()).mockResolvedValueOnce(complete()).mockResolvedValueOnce(download())
      const { binding } = harness.createBinding(['generate_3d', 'deliver_artifact'])
      const tool = await harness.resolveTool(binding, 'generate_3d')
      const result = await tool.execute(harness.toolExecutionContext({ prompt: 'camera', delivery: 'file_only' }, { callId: 'vid' }))
      expect(result.status, JSON.stringify(result)).toBe('completed')
      expect(readChatArtifactDeliveryResult(result)).toBeNull()
      expect(videoReceipts(db, harness.sessionId)).toEqual([])
      const record = JSON.parse(jobData())
      const target = path.join(record.workspaceRoot, record.target)
      const explicit = await harness.resolveTool(binding, 'deliver_artifact')
      const replay = await explicit.execute(harness.toolExecutionContext({ path: target }, { callId: 'explicit' }))
      expect(readChatArtifactDeliveryResult(replay)?.artifact, JSON.stringify(replay)).toMatchObject({ path: target, kind: 'scene' })
    })
  })

  it.each([':read-only', ':danger-full-access'] as const)('rechecks absolute and relative managed video frames and releases snapshots in %s', async profileId => {
    const approval = allowTransfer()
    const { image, absolute, relative } = await generateManagedFrame()
    const current = store.loadConfig()
    vi.mocked(store.loadConfig).mockReturnValue({ ...current, videoGenerationSettings: {
      ...current.videoGenerationSettings, parameters: [{ channelId: 'volcengine', model, values: { aspectRatio: '16:9', durationSec: 7 } }],
    } })
    const authority = harness.installedFilesystemAuthority!
    const snapshots = vi.spyOn(authority, 'createHostReadableFileSnapshot')
    send.mockResolvedValueOnce(created()).mockResolvedValueOnce(ready()).mockResolvedValueOnce(response())
    const { binding } = harness.createBinding(['generate_video'], undefined, { profileId })
    const tool = await harness.resolveTool(binding, 'generate_video')
    const result = await tool.execute(harness.toolExecutionContext({
      prompt: 'loop', firstFramePath: absolute, lastFramePath: relative,
    }, { callId: 'vid' }))
    expect(result.status, JSON.stringify(result)).toBe('completed')
    const artifact = readChatArtifactDeliveryResult(result)?.artifact
    expect(artifact?.kind).toBe('video')
    expect(artifact?.generation?.parameters).toEqual({ durationSec: 7 })
    expect(artifact?.generation?.inputs).toEqual(['firstFrame', 'lastFrame'])
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body)).ratio).toBeUndefined()
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body)).content.slice(1)).toEqual(
      ['first_frame', 'last_frame'].map(role => ({ type: 'image_url', role, image_url: { url: 'data:image/png;base64,' + image.toString('base64') } })))
    expect(attempts()).toBe(1)
    expect(videoReceipts(db, harness.sessionId)).toHaveLength(1)
    expect(approval).toHaveBeenCalledTimes(profileId === ':danger-full-access' ? 0 : 1)
    expect(snapshots).toHaveBeenCalledTimes(4) // Recheck each source even without a prompt.
    for (const [input] of snapshots.mock.calls) expect(authority.isCurrentContext(input.context)).toBe(false)
    for (const result of snapshots.mock.results) expect(existsSync((await result.value).absolutePath)).toBe(false)
    expect(existsSync(path.join(harness.workspaceRoot, 'generated-images'))).toBe(false)
  })

  it('keeps a workspace namesake ahead of managed images in mixed reference lists', async () => {
    const { image, absolute, relative } = await generateManagedFrame()
    const other = await encodeFixture({ create: { width: 128, height: 128, channels: 3, background: { r: 72, g: 15, b: 45 } } })
    mkdirSync(path.join(harness.workspaceRoot, 'generated-images'))
    writeFileSync(path.join(harness.workspaceRoot, relative), other)
    send.mockResolvedValueOnce(created()).mockResolvedValueOnce(ready()).mockResolvedValueOnce(response())
    await generate({ referenceImagePaths: [relative, absolute] })
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body)).content.slice(1)).toEqual(
      [other, image].map(source => ({ type: 'image_url', role: 'reference_image', image_url: { url: 'data:image/png;base64,' + source.toString('base64') } })))
  })

  it('does not upload a managed image replaced between format validation and snapshotting', async () => {
    const { absolute, relative } = await generateManagedFrame()
    const authority = harness.installedFilesystemAuthority!
    const createSnapshot = authority.createHostReadableFileSnapshot
    const snapshot = vi.spyOn(authority, 'createHostReadableFileSnapshot').mockImplementationOnce(input => {
      writeFileSync(absolute, 'changed')
      return createSnapshot(input)
    })
    await expect(generate({ referenceImagePaths: [relative] })).rejects.toThrow()
    expect(snapshot).toHaveBeenCalledOnce()
    expect(snapshot.mock.calls[0]![0].source.absolutePath).toBe(absolute)
    expect(authority.isCurrentContext(snapshot.mock.calls[0]![0].context)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('rejects escapes, links and invalid references without submitting or leaving snapshots behind', async () => {
    const { image, absolute, relative } = await generateManagedFrame()
    const root = path.dirname(absolute)
    mkdirSync(path.join(harness.workspaceRoot, 'generated-images'))
    writeFileSync(path.join(harness.workspaceRoot, relative), 'invalid')
    const secretDir = path.join(storage.root, 'private')
    mkdirSync(secretDir)
    const outside = path.join(secretDir, 'private.png')
    writeFileSync(outside, image)
    const linked = path.join(root, 'linked.png')
    linkSync(outside, linked)
    const gif = path.join(root, 'still.gif')
    writeFileSync(gif, 'GIF89a')
    const authority = harness.installedFilesystemAuthority!
    const snapshots = vi.spyOn(authority, 'createHostReadableFileSnapshot')
    const alias = path.join(root, 'alias')
    symlinkSync(secretDir, alias, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      for (const filename of [outside, linked, path.join(alias, 'private.png'), 'generated-images/../private.png', gif, relative]) {
        await expect(generate({ firstFramePath: filename })).rejects.toThrow()
      }
    } finally {
      unlinkSync(alias)
    }
    expect(snapshots).not.toHaveBeenCalled()
    await expect(generate({ referenceImagePaths: [absolute, relative] })).rejects.toThrow()
    expect(snapshots).toHaveBeenCalledOnce()
    expect(authority.isCurrentContext(snapshots.mock.calls[0]![0].context)).toBe(false)
    expect(existsSync((await snapshots.mock.results[0]!.value).absolutePath)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('combines preferences, records the protocol duration separately and recovers the original values only', async () => {
    const target = { channelId: 'volcengine', model }
    const values = { resolution: '1080p', durationSec: 12, generateAudio: true }
    vi.mocked(store.loadConfig).mockReturnValue({ ...config, videoGenerationSettings: {
      ...config.videoGenerationSettings, parameters: [{ ...target, values }],
    } })
    send.mockResolvedValueOnce(created()).mockResolvedValueOnce(ready()).mockRejectedValueOnce(new Error('network'))
    await expect(generate({ generateAudio: false })).rejects.toThrow()
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject({ duration: 8, generate_audio: false, resolution: '1080p' })
    values.resolution = '720p'
    send.mockResolvedValueOnce(Response.json({ id, status: 'succeeded', duration: 7.5, content: { video_url: url } })).mockResolvedValueOnce(response())
    await recoverVideoJobs(options())
    const saved = videoReceipts(db, harness.sessionId)[0]?.delivery.artifact
    expect(saved?.generation).toMatchObject({
      ...target, parameters: { durationSec: 8, generateAudio: false, resolution: '1080p' },
      sources: { durationSec: 'call', generateAudio: 'call', resolution: 'global' }, result: { durationSec: 7.5 },
    })
    expect(attempts()).toBe(1)
    expect(jobData()).not.toContain('private-signed-url')
  })

  it('submits once, streams a local result to the managed folder and retains a typed delivery receipt', async () => {
    send.mockResolvedValueOnce(created()).mockResolvedValueOnce(ready()).mockResolvedValueOnce(response())
    const { artifact } = await generate()
    expect(artifact).toMatchObject({ kind: 'video', mimeType: 'video/mp4', generation: {
      model, parameters: { durationSec: 8 }, sources: { durationSec: 'call' }, result: { mimeType: 'video/mp4' },
    } })
    expect(artifact.durationSec).toBeUndefined()
    expect(artifact.generation?.result?.durationSec).toBeUndefined()
    expect(path.dirname(artifact.path)).toBe(path.join(artifact.workspacePath!, 'generated-videos'))
    expect(artifact.workspacePath).not.toBe(harness.workspaceRoot)
    expect(readFileSync(artifact.path)).toEqual(Buffer.from(bytes))
    expect(progress.mock.calls.map(([item]) => item.phase)).toEqual(['preparing', 'receiving', 'saving'])
    expect(jobData()).not.toContain(apiKey)
    expect(jobData()).not.toContain('private-signed-url')
    expect(jobData()).not.toContain('perfume bottle')
    expect(pendingVideoJobs(db)).toEqual([])
    expect(videoReceipts(db, harness.sessionId)).toMatchObject([{ callId: 'vid', messageIds: ['a1'], delivery: { artifact } }])
    await expect(generate()).rejects.toThrow(/已存在/)
    expect(attempts()).toBe(1)
  })

  it('recovers by upstream ID across database reopen and prevents duplicate delivery on concurrent wake-ups', async () => {
    send.mockResolvedValueOnce(created()).mockResolvedValueOnce(ready()).mockRejectedValueOnce(new Error('network'))
    await expect(generate({ saveToPath: 'product.mp4' })).rejects.toThrow()
    expect(pendingVideoJobs(db)[0]).toMatchObject({ upstream: id, phase: 'accepted' })
    const location = db.name
    db.close()
    db = new Database(location)
    send.mockResolvedValueOnce(ready()).mockResolvedValueOnce(response())
    await Promise.all([recoverVideoJobs(options()), recoverVideoJobs(options())])
    expect(send.mock.calls[3]![0]).toContain('/' + id)
    expect(attempts()).toBe(1)
    expect(notify).toHaveBeenCalledExactlyOnceWith(harness.sessionId)
    expect(readFileSync(path.join(harness.workspaceRoot, 'product.mp4'))).toEqual(Buffer.from(bytes))
    const saved = videoReceipts(db, harness.sessionId)[0]?.delivery.artifact
    expect(saved?.generation?.parameters.durationSec).toBe(8)
    expect(saved?.durationSec).toBeUndefined()
    expect(await recoverVideoJobs(options())).toEqual([])
    expect(send).toHaveBeenCalledTimes(5)
  })

  it('never repeats an ambiguous submission or switches credentials on recovery', async () => {
    await expect(generate()).rejects.toThrow()
    expect(jobData()).toContain('submitting')
    expect(await recoverVideoJobs(options())).toEqual([])
    expect(attempts()).toBe(1)
    expect(notify).not.toHaveBeenCalled()
  })

  it('will not send a poll to a replacement account or recover into a replaced session', async () => {
    send.mockResolvedValueOnce(created())
    await expect(generate()).rejects.toThrow()
    const changed = { ...config, providers: { volcengine: { apiKeys: [{ id: 'key1', apiKey: 'other', name: 'other' }] } } }
    await recoverVideoJobs({ ...options(), config: changed })
    db.prepare('UPDATE session_security_instances SET instance_id=?').run('b'.repeat(32))
    await recoverVideoJobs(options())
    expect(send).toHaveBeenCalledTimes(2)
    expect(notify).not.toHaveBeenCalled()
  })

  it('resumes a verified staged file without redownloading and protects a later user edit', async () => {
    const dest = path.join(harness.workspaceRoot, 'out.mp4')
    send.mockResolvedValueOnce(created()).mockResolvedValueOnce(ready()).mockImplementationOnce(async () => {
      writeFileSync(dest, 'new user content')
      return response()
    })
    await expect(generate({ saveToPath: 'out.mp4' })).rejects.toThrow(/未覆盖/)
    expect(pendingVideoJobs(db)[0]?.phase).toBe('staged')
    await recoverVideoJobs(options())
    expect(readFileSync(dest,'utf8')).toBe('new user content')
    const { renameSync } = await import('node:fs')
    renameSync(dest, dest + '.bak')
    await recoverVideoJobs(options())
    expect(readFileSync(dest)).toEqual(Buffer.from(bytes))
    expect(send).toHaveBeenCalledTimes(3)
    expect(notify).toHaveBeenCalledOnce()
  })

  it('keeps a file_only generation out of the transcript but accepts explicit delivery of its verified path', async () => {
    send.mockResolvedValueOnce(created()).mockResolvedValueOnce(ready()).mockResolvedValueOnce(response())
    const { binding } = harness.createBinding(['generate_video','deliver_artifact'])
    const tool = await harness.resolveTool(binding, 'generate_video')
    const result = await tool.execute(harness.toolExecutionContext({ prompt: 'bottle', delivery: 'file_only' }, { callId: 'vid' }))
    expect(result.status, JSON.stringify(result)).toBe('completed')
    expect(readChatArtifactDeliveryResult(result)).toBeNull()
    expect(videoReceipts(db, harness.sessionId)).toEqual([])
    const job = pendingVideoJobs(db)
    expect(job).toEqual([])
    const output = JSON.parse(jobData()) as { workspaceRoot: string; target: string }
    const target = path.join(output.workspaceRoot, output.target)
    expect(JSON.stringify(result).replaceAll('\\\\', '/')).toContain(path.basename(target))
    expect(readdirSync(path.dirname(target))).toContain(path.basename(target))
    const explicit = await harness.resolveTool(binding, 'deliver_artifact')
    const replay = await explicit.execute(harness.toolExecutionContext({ path: target }, { callId: 'explicit' }))
    expect(readChatArtifactDeliveryResult(replay)?.artifact.path, JSON.stringify(replay)).toBe(target)
  })

  it('keeps auto generation live until the result is persisted, and allows the composer stop to cancel only a queued job', async () => {
    const queued = () => Response.json({ id, status: 'queued' })
    send.mockResolvedValueOnce(created()).mockResolvedValueOnce(queued()).mockResolvedValueOnce(queued())
      .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ id, status: 'cancelled' }))
    const controller = new AbortController()
    const generation = generateVideoArtifact({ prompt: 'bottle' }, harness.sessionId, harness.executionContext('workspace-write'),
      harness.installedFilesystemAuthority!, controller.signal, false, { invocation, progress(update) {
        if (update.phase !== 'queued') return
        markVideoStopRequested(harness.sessionId)
        controller.abort()
      } })
    await expect(generation).rejects.toMatchObject({ name: 'AbortError' })
    expect(send.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['POST', 'GET', 'GET', 'DELETE', 'GET'])
    expect(pendingVideoJobs(db)).toEqual([])
    expect(JSON.parse(jobData()).phase).toBe('cancelled')
  })

  it('returns only the local image file when file_only is set, even in a managed Git workspace', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"></svg>')
    send.mockResolvedValueOnce(Response.json({ data: [{ b64_json: svg.toString('base64'), output_format: 'svg' }] }))
    const images = { ...config, providers: { openai: { baseUrl: 'https://api.openai.com/v1', apiKeys: [{id: 'key1', apiKey, name: 'demo'}] } },
      imageGenerationSettings: { execution: 'openai', openaiModel: 'gpt-image-2.6-sunburst' } } as store.AppConfig
    vi.spyOn(store, 'loadConfig').mockReturnValue(images)
    const { binding } = harness.createBinding(['generate_image'])
    const tool = await harness.resolveTool(binding, 'generate_image')
    const result = await tool.execute(harness.toolExecutionContext(
      { prompt: 'badge', provider: 'openai', quality: 'xhigh', outputFormat: 'svg', delivery: 'file_only' }, { callId: 'image' }))
    expect(result.status, JSON.stringify(result)).toBe('completed')
    expect(readChatArtifactDeliveryResult(result)).toBeNull()
    expect(JSON.stringify(result)).toContain('generated-images')
  })

  it('retains only reported, valid progress and never invents a percentage', () => {
    const current = { kind: 'video_generation', phase: 'generating', percent: 38 } as const
    expect(readToolCallDisplayProgress(withToolCallProgress(undefined,current))).toEqual(current)
    expect(readToolCallProgress({ ...current, percent: 102 })).toEqual({ kind: 'video_generation', phase: 'generating' })
    expect(readToolCallProgress({ ...current, phase: 'pretend' })).toBeUndefined()
  })
})
