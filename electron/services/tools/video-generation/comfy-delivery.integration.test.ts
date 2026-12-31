// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComfyWorkflow } from '@shared/contracts/localMedia'
import { validateGeneratedGlb } from '@shared/workspace/scenePreview'
import * as store from '../../config/config-store'
import * as database from '../../persistence/database/app-database'
import { clearAgentUsageInDatabase } from '../../persistence/agent-usage-ledger'
import { CORE_TURN_ID, ONE_PIXEL_PNG_BASE64, useWorkspaceRuntimeToolsHarness } from '../../harness/tool-bindings/test-support/workspace-runtime-tools-harness'
import { storedLocalRuntime } from '../../providers/local/runtime-options'
import * as mediaTools from '../../workspace/media/media-read-source'
import { wrapPcm16AsWav } from '../../voice/runtime-voice-service'
import { resolveAudioRoute } from '../audio-generation/audio-routing'
import { generateAudioArtifact } from '../audio-generation/runtime-audio-generation-service'
import { wavInfo } from '../audio-generation/wav'
import { imageJournal } from '../image-generation/image-journal'
import { resolveModel3dRoute } from '../model3d-generation/model3d-routing'
import { generateModel3dArtifact } from '../model3d-generation/runtime-model3d-generation-service'
import { generateVideoArtifact, resolveVideoRoute } from './runtime-video-generation-service'
import { pendingVideoJobs, videoReceipts } from './video-journal'
import { recoverVideoJobs } from './video-recovery'

const storage = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ app: { getPath: () => storage.root } }).electronMock)
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storage.root }))
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

const baseUrl = 'http://127.0.0.1:8188'
const channelId = 'local-production'
const prompt = 'fixture prompt'
const save = '90'
const id = 'upstream-42'
const formats = ['firstFrame', 'lastFrame', 'reference0', 'reference1']
const ffmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0

function workflow(output: string, roles: string[] = []): ComfyWorkflow {
  const audio = output === 'SaveAudio'
  const files: ComfyWorkflow['files'] = {}
  const graph: ComfyWorkflow['graph'] = { [save]: { class_type: output, inputs: {} } }
  for (const [index, role] of roles.entries()) {
    const key = String(index + 1)
    graph[key] = { class_type: 'LoadImage', inputs: { image: 'old.png' } }
    files[role] = [key, 'image']
  }
  const bindings: ComfyWorkflow['bindings'] = {}
  if (output !== 'SaveGLB') {
    graph['8'] = { class_type: 'CLIPTextEncode', inputs: { text: '' } }
    bindings.prompt = ['8', 'text']
  }
  if (audio) {
    graph['9'] = { class_type: 'EmptyLatentAudio', inputs: { seconds: 8 } }
    graph['10'] = { class_type: 'KSampler', inputs: { seed: 0, steps: 8 } }
    bindings.durationSec = ['9', 'seconds']
    bindings.seed = ['10', 'seed']
    bindings.steps = ['10', 'steps']
  }
  return { protocol: 'comfyui', version: 'v1', graph, bindings, ...(roles.length && { files }), output: { node: save } }
}

function mixedConfig(generationProtocol = 'comfyui'): store.AppConfig {
  const generationModels = {
    'wan-first': { kind: 'video', enabled: true, media: workflow('SaveVideo', ['firstFrame']) },
    'wan-multi': { kind: 'video', enabled: true, media: workflow('SaveVideo', formats) },
    'hunyuan-mesh': { kind: 'model3d', enabled: true, media: workflow('SaveGLB', ['sourceImage']) },
    'ace-step': { kind: 'audio', enabled: true, media: workflow('SaveAudio'), audioKinds: ['instrumental'] },
    foley: { kind: 'audio', enabled: true, media: workflow('SaveAudio'), audioKinds: ['sfx', 'ambience'] },
  }
  const runtime = storedLocalRuntime({ engine: 'generation', generationProtocol, startup: 'connect', generationModels }, baseUrl)
  expect(runtime.localRuntime?.generationModels).toEqual(generationModels)
  return { activeMode: 'api', providers: { [channelId]: { baseUrl, ...runtime } } }
}

function mesh() {
  const xyz = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const json = JSON.stringify({
    asset: { version: '2.0' }, buffers: [{ byteLength: xyz.byteLength }],
    bufferViews: [{ buffer: 0, byteLength: xyz.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], scene: 0,
  })
  const data = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4))
  return Buffer.concat([
    Buffer.from(new Uint32Array([0x46546c67, 2, 28 + data.length + xyz.byteLength, data.length, 0x4e4f534a]).buffer),
    data, Buffer.from(new Uint32Array([xyz.byteLength, 0x004e4942]).buffer), Buffer.from(xyz.buffer),
  ])
}

describe('ComfyUI workflows with host delivery and persistent recovery', () => {
  const harness = useWorkspaceRuntimeToolsHarness()
  const invocation = { turnId: CORE_TURN_ID, callId: 'submit', modelTurn: 1 }
  const notify = vi.fn()
  const send = vi.fn<typeof fetch>()
  const accepted = () => Response.json({ prompt_id: id })
  const signals = () => new AbortController().signal
  let db: Database.Database
  let config: store.AppConfig
  const recover = () => recoverVideoJobs({ db, authority: harness.installedFilesystemAuthority!, config, signal: signals(), fetchImpl: send, notify })
  const receipts = () => videoReceipts(db, harness.sessionId)
  const calls = (suffix: string) => send.mock.calls.filter(([url]) => String(url) === baseUrl + suffix)
  const graph = () => JSON.parse(String(calls('/prompt')[0]![1]?.body)).prompt
  function owner(name: string) {
    db.prepare('UPDATE messages SET tool_calls=?').run(JSON.stringify([{ id: invocation.callId, name }]))
  }
  function output(field: string, filename: string) {
    return Response.json({ [id]: {
      status: { status_str: 'success', completed: true },
      outputs: { [save]: { [field]: [{ filename, subfolder: 'results', type: 'output' }] } },
    } })
  }
  function source(index: number) {
    const name = 'private-' + index + '.png'
    writeFileSync(path.join(harness.workspaceRoot, name), Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'))
    send.mockResolvedValueOnce(Response.json({ name: 'returned-' + index + '.png', type: 'input', subfolder: 'uploads' }))
    return name
  }
  function audio(kind: string) {
    owner('generate_audio')
    return generateAudioArtifact({ prompt, kind, durationSec: 2, seed: 0, steps: 9 }, harness.sessionId,
      harness.executionContext('workspace-write'), harness.installedFilesystemAuthority!, signals(), false, { invocation })
  }

  beforeEach(() => {
    storage.root = harness.createWorkspace()
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(storage.root, 'managed'))
    vi.stubEnv('HBS_DEFAULT_WORKSPACE_PATH', path.join(storage.root, 'managed', 'Workspaces', 'Default'))
    vi.stubEnv('HBS_BOOTSTRAP_ROOT', path.join(storage.root, 'bootstrap'))
    config = mixedConfig()
    const session = harness.sessionId
    const instance = 'd'.repeat(32)
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY, metadata TEXT);
      CREATE TABLE session_security_instances(session_id TEXT PRIMARY KEY, instance_id TEXT);
      CREATE TABLE messages(session_id TEXT, id TEXT, role TEXT, tool_calls TEXT);
      CREATE TABLE hbs_harness_core_turn_outputs(session_id TEXT, turn_id TEXT, message_id TEXT, output_ordinal INTEGER);
    `)
    db.prepare('INSERT INTO sessions(id) VALUES(?)').run(session)
    db.prepare('INSERT INTO session_security_instances VALUES(?,?)').run(session, instance)
    db.prepare('INSERT INTO messages VALUES(?,?,?,?)').run(session, 'm1', 'assistant', '[]')
    db.prepare('INSERT INTO hbs_harness_core_turn_outputs VALUES(?,?,?,?)').run(session, CORE_TURN_ID, 'm1', 0)
    vi.spyOn(database, 'getSessionSecurityInstanceId').mockReturnValue(instance)
    vi.spyOn(database, 'getDb').mockReturnValue(db)
    vi.spyOn(store, 'loadConfig').mockReturnValue(config)
    notify.mockClear()
    send.mockReset().mockRejectedValue(new Error('unexpected request'))
    vi.stubGlobal('fetch', send)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    if (db?.open) db.close()
  })

  it.each(['comfyui', 'openai'])('discovers all workflows on %s and selects by exact input roles', protocol => {
    const service = mixedConfig(protocol)
    expect(resolveVideoRoute(service).reason).toBeUndefined()
    expect(resolveVideoRoute(service, { channelId }, ['firstFrame']).model).toBe('wan-first')
    expect(resolveVideoRoute(service, { channelId }, formats).model).toBe('wan-multi')
    expect(resolveVideoRoute(service, { channelId, model: 'wan-first' }, []).reason).toBe('unsupported_input')
    expect(resolveVideoRoute(service, { channelId, model: 'wan-multi' }, ['firstFrame']).reason).toBe('unsupported_input')
    expect(resolveModel3dRoute(service).model).toBe('hunyuan-mesh')
    expect(resolveModel3dRoute(service, { channelId, model: 'hunyuan-mesh' }, []).reason).toBe('unsupported_input')
    expect(resolveAudioRoute(service, { kind: 'instrumental' }).model).toBe('ace-step')
    expect(resolveAudioRoute(service, { kind: 'sfx' }).model).toBe('foley')
    expect(send).not.toHaveBeenCalled()
  })

  it.each([1, 4])('checks the grant before the first upload and after %i uploads, including the final prompt', async revokedAfter => {
    owner('generate_video')
    const names = formats.map((_, i) => source(i))
    const check = vi.fn()
    const authorize = vi.fn(async () => ({ check, endpoint: 'local', localOnly: true }))
    const generate = () => generateVideoArtifact({ prompt, firstFramePath: names[0], lastFramePath: names[1], referenceImagePaths: names.slice(2) },
      harness.sessionId, harness.executionContext('workspace-write'), harness.installedFilesystemAuthority!, signals(), false,
      { invocation, imageTransfer: () => ({ authorize, journal: imageJournal(db, harness.sessionId, 'd'.repeat(32)) }) })
    authorize.mockRejectedValueOnce(new Error('denied'))
    await expect(generate()).rejects.toThrow('denied')
    expect(send).not.toHaveBeenCalled()
    check.mockImplementation(() => { if (calls('/upload/image').length === revokedAfter) throw new Error('revoked') })
    await expect(generate()).rejects.toThrow('revoked')
    expect(calls('/upload/image')).toHaveLength(revokedAfter)
    expect(calls('/prompt')).toHaveLength(0)
    expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({
      endpoint: baseUrl + '/upload/image', purpose: 'video', channelId, model: 'wan-multi',
    }), expect.any(Array), expect.any(Function))
  })

  it('binds the first frame, last frame and references in order and recovers without the original files', async () => {
    owner('generate_video')
    const names = formats.map((_, i) => source(i))
    send.mockResolvedValueOnce(accepted()).mockRejectedValueOnce(new Error('offline'))
    await expect(generateVideoArtifact({ prompt, firstFramePath: names[0], lastFramePath: names[1], referenceImagePaths: names.slice(2) },
      harness.sessionId, harness.executionContext('workspace-write'), harness.installedFilesystemAuthority!, signals(), false,
      { invocation })).rejects.toMatchObject({ code: 'video_recovery_pending' })
    expect(pendingVideoJobs(db)).toMatchObject([{ upstream: id, model: 'wan-multi' }])
    for (const [i, name] of names.entries()) {
      unlinkSync(path.join(harness.workspaceRoot, name))
      expect(graph()[String(i + 1)].inputs.image).toBe('uploads/returned-' + i + '.png')
    }
    const media = ffmpeg ? execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=16x16:d=0.2', '-an',
      '-c:v', 'mpeg4', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov', 'pipe:1'], { windowsHide: true }) : Buffer.from('0000ftypisom')
    send.mockResolvedValueOnce(output('images', 'video.mp4')).mockResolvedValueOnce(new Response(Uint8Array.from(media)))
    await recover()
    await recover()
    expect(calls('/upload/image')).toHaveLength(4)
    expect(calls('/prompt')).toHaveLength(1)
    expect(calls('/history/' + id)).toHaveLength(2)
    expect(receipts()).toHaveLength(1)
    const file = receipts()[0]!.delivery.artifact.path
    expect(readFileSync(file)).toEqual(media)
    if (ffmpeg) execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-f', 'null', '-'], { windowsHide: true })
    expect(notify).toHaveBeenCalledOnce()
  })

  it('never reuploads a frame or replays a prompt after an ambiguous submission', async () => {
    owner('generate_video')
    const firstFramePath = source(0)
    const invoke = () => generateVideoArtifact({ prompt, firstFramePath }, harness.sessionId,
      harness.executionContext('workspace-write'), harness.installedFilesystemAuthority!, signals(), false, { invocation })
    send.mockRejectedValueOnce(new Error('connection lost'))
    await expect(invoke()).rejects.toMatchObject({ code: 'video_submission_unknown' })
    await recover()
    await expect(invoke()).rejects.toMatchObject({ code: 'video_submission_conflict' })
    expect(calls('/upload/image')).toHaveLength(1)
    expect(calls('/prompt')).toHaveLength(1)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('pins the image-only mesh job for recovery and delivers a self-contained GLB', async () => {
    owner('generate_3d')
    const sourceImage = source(0)
    send.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(output('3d', 'mesh.glb')).mockRejectedValueOnce(new Error('offline'))
    await expect(generateModel3dArtifact({ sourceImage }, harness.sessionId, harness.executionContext('workspace-write'),
      harness.installedFilesystemAuthority!, signals(), false, { invocation })).rejects.toMatchObject({ code: 'model3d_recovery_pending' })
    expect(graph()['1'].inputs.image).toBe('uploads/returned-0.png')
    unlinkSync(path.join(harness.workspaceRoot, sourceImage))
    send.mockResolvedValueOnce(output('3d', 'mesh.glb')).mockResolvedValueOnce(new Response(Uint8Array.from(mesh())))
    await recover()
    await recover()
    expect(calls('/upload/image')).toHaveLength(1)
    expect(calls('/prompt')).toHaveLength(1)
    expect(receipts()).toHaveLength(1)
    const artifact = receipts()[0]!.delivery.artifact
    expect(artifact).toMatchObject({ kind: 'scene', mimeType: 'model/gltf-binary' })
    const glb = readFileSync(artifact.path)
    expect(glb).toEqual(mesh())
    validateGeneratedGlb(glb)
  })

  it.each(['instrumental', 'sfx'])('recovers %s on the original template and meters only the decoded audio', async kind => {
    clearAgentUsageInDatabase(db)
    send.mockResolvedValueOnce(accepted()).mockRejectedValueOnce(new Error('offline'))
    await expect(audio(kind)).rejects.toMatchObject({ code: 'audio_recovery_pending' })
    const model = kind === 'instrumental' ? 'ace-step' : 'foley'
    expect(pendingVideoJobs(db)).toMatchObject([{ upstream: id, kind: 'audio', model }])
    expect(graph()).toMatchObject({ '8': { inputs: { text: prompt } }, '9': { inputs: { seconds: 2 } },
      '10': { inputs: { seed: 0, steps: 9 } } })
    const active = config.providers[channelId]!.localRuntime!.generationModels![model]!.media
    if (active?.protocol !== 'comfyui') throw new Error('workflow missing')
    active.version = 'changed'
    await recover()
    expect(calls('/history/' + id)).toHaveLength(1)
    active.version = 'v1'
    const silence = wrapPcm16AsWav(Buffer.alloc(32000), 16000)
    send.mockResolvedValueOnce(output('audio', 'result.wav')).mockResolvedValueOnce(new Response(Uint8Array.from(silence)))
    await recover()
    await recover()
    expect(calls('/prompt')).toHaveLength(1)
    expect(calls('/history/' + id)).toHaveLength(2)
    expect(receipts()).toHaveLength(1)
    const artifact = receipts()[0]!.delivery.artifact
    expect(artifact).toMatchObject({ kind: 'audio', durationSec: 1, generation: { model, result: { sampleRate: 16000, channels: 1 } } })
    expect(readFileSync(artifact.path)).toEqual(silence)
    expect(db.prepare("SELECT requests, durationMs FROM agent_usage_facts WHERE capability='audio.generate'").all())
      .toEqual([{ requests: 1, durationMs: 1000 }])
    await expect(audio(kind)).rejects.toMatchObject({ code: 'audio_submission_conflict' })
    expect(calls('/prompt')).toHaveLength(1)
  })

  it.runIf(ffmpeg)('decodes a SaveAudio FLAC into a playable stereo WAV before delivery', async () => {
    const input = wrapPcm16AsWav(Buffer.alloc(96000), 48000, 2)
    const flac = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'flac', 'pipe:1'], { input, windowsHide: true })
    send.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(output('audio', 'sound.flac'))
      .mockResolvedValueOnce(new Response(Uint8Array.from(flac), { headers: { 'Content-Type': 'audio/flac' } }))
    const result = await audio('sfx')
    const data = readFileSync(result.artifact.path)
    expect(wavInfo(data)).toEqual({ channels: 2, sampleRate: 48000, durationSec: 0.5 })
    expect(result.artifact).toMatchObject({ kind: 'audio', mimeType: 'audio/wav', durationSec: 0.5 })
    expect(data.subarray(-96000)).toEqual(Buffer.alloc(96000))
  })

  it('preserves a workflow receipt when FFmpeg is missing and never sends another prompt', async () => {
    vi.spyOn(mediaTools, 'decodeLocalMedia').mockRejectedValue(Object.assign(new Error('ffmpeg'), { code: 'ENOENT' }))
    send.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(output('audio', 'sound.flac'))
      .mockResolvedValueOnce(new Response(Buffer.from('fLaC')))
    await expect(audio('sfx')).rejects.toMatchObject({ code: 'audio_decoder_unavailable' })
    expect(pendingVideoJobs(db)).toMatchObject([{ phase: 'accepted', upstream: id }])
    expect(receipts()).toEqual([])
    expect(calls('/prompt')).toHaveLength(1)
  })

  it('takes explicit sampling bindings into account during automatic workflow selection', () => {
    const models = config.providers[channelId]!.localRuntime!.generationModels!
    const sampler = workflow('SaveAudio')
    delete sampler.bindings.steps
    config.providers[channelId]!.localRuntime!.generationModels = { fixed: { kind: 'audio', enabled: true, media: sampler }, ...models }
    expect(resolveAudioRoute(config, { kind: 'sfx' }).model).toBe('fixed')
    expect(resolveAudioRoute(config, { kind: 'sfx', steps: 12 }).model).toBe('foley')
    expect(resolveAudioRoute(config, { kind: 'sfx', steps: 12, model: 'fixed' }).model).toBe('fixed')
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['MOSS-SoundEffect-v2.0', 'audioldm-s-full-v2'])('keeps workflow defaults when the ID matches %s', async model => {
    const saved = workflow('SaveAudio')
    saved.bindings = { prompt: saved.bindings.prompt! }
    config.providers[channelId]!.localRuntime!.generationModels = { [model]: { kind: 'audio', enabled: true, media: saved } }
    owner('generate_audio')
    send.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(output('audio', 'result.wav'))
      .mockResolvedValueOnce(new Response(Uint8Array.from(wrapPcm16AsWav(Buffer.alloc(32000), 16000))))
    const result = await generateAudioArtifact({ prompt, kind: 'sfx' }, harness.sessionId,
      harness.executionContext('workspace-write'), harness.installedFilesystemAuthority!, signals(), false, { invocation })
    expect(result.artifact.kind).toBe('audio')
    expect(graph()['9'].inputs).toEqual({ seconds: 8 })
    expect(graph()['10'].inputs).toEqual({ seed: 0, steps: 8 })
    expect(calls('/prompt')).toHaveLength(1)
  })

  it('respects fixed workflow sampler defaults and rejects unbound overrides before submission', async () => {
    const saved = config.providers[channelId]!.localRuntime!.generationModels!.foley!.media
    if (saved?.protocol !== 'comfyui') throw new Error('workflow missing')
    delete saved.bindings.seed
    delete saved.bindings.steps
    saved.graph['10']!.inputs.seed = 42
    saved.graph['10']!.inputs.steps = 11
    await expect(audio('sfx')).rejects.toMatchObject({ code: 'audio_workflow_invalid' })
    expect(send).not.toHaveBeenCalled()
    send.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(output('audio', 'result.wav'))
      .mockResolvedValueOnce(new Response(Uint8Array.from(wrapPcm16AsWav(Buffer.alloc(32000), 16000))))
    const result = await generateAudioArtifact({ prompt, kind: 'sfx' }, harness.sessionId,
      harness.executionContext('workspace-write'), harness.installedFilesystemAuthority!, signals(), false, { invocation })
    expect(result.artifact.kind).toBe('audio')
    expect(graph()['10'].inputs).toEqual({ seed: 42, steps: 11 })
    expect(calls('/prompt')).toHaveLength(1)
  })

  it('does not persist a corrupt audio result or retry its download forever', async () => {
    send.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(output('audio', 'invalid.wav'))
      .mockResolvedValueOnce(new Response(Buffer.from('RIFF0000WAVE bad data')))
    await expect(audio('sfx')).rejects.toMatchObject({ code: 'audio_invalid_result' })
    await recover()
    expect(receipts()).toEqual([])
    expect(pendingVideoJobs(db)).toEqual([])
    expect(calls('/prompt')).toHaveLength(1)
  })
})
