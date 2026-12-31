// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { writeFileSync, readFileSync } from 'node:fs'
import * as approvals from '../../tools/permissions/human-tool-approval-host'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HBS_PERMISSION_MODE_DEFINITIONS } from '@shared/permissions/permissionProfiles'
import { createHbsTurnPermissionState } from '../../tools/permissions/test-support/create-turn-permission-state'
import { notebookFixtureBytes } from '../../workspace/files/test-support/notebook-fixture'
import * as attachments from '../../persistence/database/session-file-attachments'
import { createChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import type { HarnessTool, JsonObject } from '@hongbaoshu/harness-core'
import { createHarnessCore, createInMemoryHarnessStorage, CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR, type HarnessModel } from '@hongbaoshu/harness-core'
import { createHbsHarnessProgrammaticTools } from '../../harness/tool-bindings/programmatic-tools'
import { useWorkspaceRuntimeToolsHarness } from '../../harness/tool-bindings/test-support/workspace-runtime-tools-harness'
import { encodeFixture } from '../assets/test-support/image-fixtures.mts'
import * as database from '../../persistence/database/app-database'
import * as store from '../../config/config-store'
import * as credentials from '../auth/provider-credential-pool-service'
import { ProviderModelCatalogService, installProviderModelCatalogService } from './provider-model-catalog'
import { buildProviderModelSources } from './provider-model-catalog-sources'
import { queryAgentModels, resolveAgentModelReference } from './agent-model-query'

vi.mock('electron', async () => (await import('../../../test-support/electron-mock')).createElectronMock().electronMock)
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

describe('session model discovery through the native catalog', () => {
  const harness = useWorkspaceRuntimeToolsHarness()
  const flare = 'gpt-image-2.6-flare', sun = 'gpt-image-2.6-sunburst', nano = 'gemini-nano-banana-3'
  const chat = 'gpt-6.3-astra'
  const key = 'fixture-credential'
  const send = vi.fn<typeof fetch>()
  const read = vi.fn(async (provider: string) => (provider === 'openai' ? [flare, sun, chat, 'gpt-transcribe', 'gpt-realtime-2.1',
    'gpt-realtime-2.1-mini', 'sora-2', 'gpt-6.2-sol', 'gpt-6-luna'] : [nano]).map(id => ({
    provider, id, displayName: 'private label', supportsThinking: false, modelVersion: version,
  })))
  let version: string
  let config: store.AppConfig
  let metadata: Record<string, unknown>
  let instance: string
  let catalog: ProviderModelCatalogService
  let cleanup: () => void
  const grant = new Set(['generate_image'])
  const leaf: HarnessTool = { name: 'generate_image', inputSchema: { type: 'object', properties: {} },
    modelVisibility: 'programmatic', execute: () => ({ status: 'completed', content: [] }) }
  const query = (input: unknown, tools = grant) => queryAgentModels(harness.sessionId, tools, input, { provider: 'openai', model: chat })
  const readImages = () => {
    const response = query({ purpose: 'image' })
    if (!response || !('items' in response) || !response.items) throw new Error('Missing image results')
    return response.items
  }
  const imageRef = () => readImages().find(row => row.model === sun)!.modelRef!
  const refresh = (provider: string) => catalog.read(provider, buildProviderModelSources(provider, config.providers[provider]!), { force: true })

  let db: Database.Database
  beforeEach(async () => {
    db = new Database(':memory:')
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY)')
    db.prepare('INSERT INTO sessions VALUES(?)').run(harness.sessionId)
    vi.spyOn(database, 'getDb').mockReturnValue(db)
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(harness.workspaceRoot, '.managed'))
    vi.stubEnv('HBS_DEFAULT_WORKSPACE_PATH', path.join(harness.workspaceRoot, '.managed', 'Workspaces', 'Default'))
    vi.stubEnv('HBS_BOOTSTRAP_ROOT', path.join(harness.workspaceRoot, '.bootstrap'))
    instance = 'a'.repeat(32)
    metadata = { apiProvider: 'openai', model: chat }
    version = 'one'
    config = { activeMode: 'api', providers: {
      openai: { apiKeys: [{ id: 'key1', name: 'private account', apiKey: key }], defaultModel: chat,
        modelPolicy: { selection: { preset: 'current' }, hidden: ['gpt-6-luna'], manualOnly: ['gpt-6.2-sol'] } },
      google: { apiKeys: [{ id: 'key1', name: 'google', apiKey: key }], modelPolicy: { selection: { preset: 'current' } } },
    }, imageGenerationSettings: { execution: 'openai', openaiModel: flare } }
    vi.spyOn(store, 'loadConfig').mockImplementation(() => config)
    vi.spyOn(database, 'getSessionById').mockImplementation(id => ({ id, title: 'private title', metadata, createdAt: 1, updatedAt: 1, messageCount: 1 }))
    vi.spyOn(database, 'getSessionSecurityInstanceId').mockImplementation(() => instance)
    vi.spyOn(credentials, 'selectProviderCredential').mockReturnValue({ credentialId: 'key1', reason: 'fixed' })
    vi.stubGlobal('fetch', send.mockReset().mockRejectedValue(new Error('unexpected network request')))
    catalog = new ProviderModelCatalogService({ fetchModels: read })
    cleanup = installProviderModelCatalogService(catalog)
    await refresh('openai')
    await refresh('google')
    read.mockClear()
  })
  afterEach(() => { db?.close(); cleanup?.(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('distinguishes fixed arguments, defaults, optional protocol fields and workflow bindings in local details', () => {
    const channelId = 'local-studio'
    config.providers[channelId] = { baseUrl: 'http://127.0.0.1:8100/v1', localRuntime: {
      engine: 'generation', startup: 'connect', generationProtocol: 'openai', generationModels: {
        canvas: { enabled: true, kind: 'image', size: '2048x896', locked: true, seed: 0 },
        movie: { enabled: true, kind: 'video', resolution: '1152x704', media: { protocol: 'vllm-videos', mode: 'async' } },
        music: { enabled: true, kind: 'audio', audioKinds: ['instrumental'], media: {
          protocol: 'comfyui', version: 'fixture', graph: { '1': { class_type: 'SaveAudio', inputs: { prompt: 'private prompt', path: 'private output' } } },
          bindings: { prompt: ['1', 'prompt'], privateSlot: ['1', 'path'] }, output: { node: '1' },
        } },
      },
    } }
    const grants = new Set(['generate_image', 'generate_video', 'generate_audio'])
    const lookup = (purpose: string) => query({ channelId, purpose, details: true }, grants)
    expect(lookup('image')).toMatchObject({ items: [{ model: 'canvas', localGeneration: {
      protocol: 'openai', limitsSource: 'unknown', fixed: { size: '2048x896' }, configuredDefaults: { seed: 0 },
      optionalExtensions: expect.arrayContaining(['n', 'steps']),
    } }] })
    expect(lookup('video')).toMatchObject({ items: [{ model: 'movie', localGeneration: {
      protocol: 'vllm-videos', mode: 'async', configuredDefaults: { resolution: '1152x704' },
      optionalExtensions: expect.arrayContaining(['numFrames', 'referenceVideoPaths']),
    } }] })
    const audio = lookup('audio')
    expect(audio).toMatchObject({ items: [{ model: 'music', kinds: ['instrumental'], kindsSource: 'configured',
      durationMode: 'workflow', localGeneration: { protocol: 'comfyui', boundParameters: ['prompt'] } }] })
    expect(JSON.stringify(audio)).not.toMatch(/private|SaveAudio|127\.0\.0\.1/u)
    expect(send).not.toHaveBeenCalled()
  })

  it('accepts a video-native Live model when the explicit scope omits standalone speech transcription', async () => {
    const models = ['gpt-live-1.2', 'gpt-live-transcribe']
    config.providers.openai = { apiKey: key, modelAllowlistMode: 'explicit', modelAllowlist: models }
    config.voiceSettings = { live: { execution: 'openai', videoModel: models[0]! } }
    read.mockResolvedValueOnce(models.map(id => ({ provider: 'openai', id, displayName: id, supportsThinking: false, modelVersion: version })))
    await refresh('openai')
    const result = query({ purpose: 'live' }, new Set(['configure_provider']))
    expect(result).toMatchObject({ default: { model: 'gpt-live-1.2' }, ready: true })
    expect(JSON.stringify(result)).not.toContain('missing_model')
  })

  it('keeps ordinary serialized declarations independent of the directory, and matches the live turn grant', async () => {
    let requests = 0
    const prefix: string[] = []
    const tools = createHbsHarnessProgrammaticTools([leaf], false)
    const core = createHarnessCore({ tools: [leaf, ...tools], model: { async *stream(request) {
      requests++
      prefix.push(JSON.stringify([request.tools, request.systemPrompt, request.context]))
      yield { type: 'text_delta', delta: 'ok' }
      yield { type: 'done' }
    } } })
    await harness.runCoreTurn(core, 'hello', { turnId: 'a' })
    config.providers.openai!.modelPolicy!.selection!.excluded = [sun]
    await harness.runCoreTurn(core, 'hello again', { turnId: 'b' })
    expect(requests).toBe(2)
    expect(prefix[0]).toBe(prefix[1])
    expect(prefix[0]).toContain('@models')
    expect(prefix[0]).not.toContain(sun)
    expect(store.loadConfig).not.toHaveBeenCalled()
    const request = harness.toolExecutionContext({ query: '@models', arguments_json: '{"purpose":"image"}' })
    const blocked = await tools[0]!.execute({ ...request, availableToolNames: [] })
    expect(JSON.stringify(blocked.content)).toContain('tool_unavailable')
    expect(query({ purpose: 'chat' })).toMatchObject({ reason: 'tool_unavailable' })
    expect(read).not.toHaveBeenCalled()
    expect(credentials.selectProviderCredential).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('restores compacted history as evidence without carrying forward execution authority', async () => {
    const storage = createInMemoryHarnessStorage()
    const sessionId = harness.sessionId
    let round = 0, original = ''
    const model: HarnessModel = { async *stream(request) {
      if (round++ === 0) {
        const args = { query: '@models', arguments_json: JSON.stringify({ purpose: 'image', model: sun }) }
        yield { type: 'tool_call', call: { id: 'prior', name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      const result = request.messages.find(item => item.toolResult?.callId === 'prior')?.content[0]
      if (!original && result?.type === 'text') original = result.text
      yield { type: 'text_delta', delta: 'Checked. '.repeat(100) }
      yield { type: 'done' }
    } }
    const options = { storage, model, tools: [leaf, ...createHbsHarnessProgrammaticTools([leaf], false)],
      inputTokenEstimator: CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
      compactor: { async compact() { return { summary: [{ type: 'text' as const, text: 'Previous model check: ' + original }] } } } }
    const core = createHarnessCore(options)
    await harness.runCoreTurn(core, 'Check image options. '.repeat(60), { turnId: 'first' })
    expect(original).toContain(sun)
    const old = JSON.parse(original).items[0].modelRef
    await harness.runCoreTurn(core, 'Continue discussion. '.repeat(60), { turnId: 'second' })
    expect((await core.compactSession({ sessionId, inputCapacityTokens: 8000 })).status).toBe('compacted')
    config.providers.openai!.modelPolicy!.selection!.excluded = [sun]
    const restored = createHarnessCore(options)
    await restored.recoverSession(sessionId)
    const snapshot = await restored.getSession(sessionId)
    expect(JSON.stringify(snapshot?.contextCheckpoints)).toContain(old)
    expect(resolveAgentModelReference(sessionId, 'generate_image', { modelRef: old }, config, metadata)).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('projects public facts only, pages deterministically and isolates unsupported or cross-channel steps', () => {
    const tools = new Set(['configure_provider', 'generate_image', 'transcribe_media', 'generate_video'])
    const result = query({ steps: [
      { purpose: 'image', channelId: 'openai', model: sun, details: true },
      { purpose: 'image-edit', channelId: 'google', inputFrom: 1 },
      { purpose: 'upscale', inputFrom: 1 }, { purpose: 'chat' }, { purpose: 'live' },
      { purpose: 'stt' }, { purpose: 'video' }, { purpose: 'image', requires: ['video'] },
    ] }, tools)
    expect(result).toMatchObject({ steps: [
      { default: { model: flare }, items: [{ model: sun, modelRef: expect.any(String), cost: 'unknown' }] },
      { ready: false, requiresConfirmation: true, items: [{ model: nano, modelRef: expect.any(String) }] },
      { operation: 'upscale', ready: false, requiresConfirmation: true, items: [{ model: nano }] }, { default: { model: chat }, total: 1 },
      { default: { model: 'gpt-realtime-2.1' } }, { default: { model: 'gpt-transcribe' } },
      { default: { model: 'sora-2' } }, { reason: 'no_eligible_model' },
    ] })
    expect(JSON.stringify(result)).not.toMatch(/fixture-credential|private|gpt-6-luna|gpt-6.2-sol|https?:|key1/u)
    expect(query({ purpose: 'image', limit: 1 })).toMatchObject({ nextOffset: 1, total: 3, items: [{ model: flare }] })
    expect(query({ purpose: 'image', offset: 1, limit: 1 })).toMatchObject({ nextOffset: 2 })
    expect(query({ purpose: 'image', modelRef: imageRef() })).toMatchObject({ items: [{ model: sun, evidence: 'local_snapshot' }] })
    expect(read).not.toHaveBeenCalled()
    expect(credentials.selectProviderCredential).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('checks actual handoff types before suggesting a reference and keeps independent steps available', () => {
    const result = query({ steps: [
      { purpose: 'layer_decomposition' }, { purpose: 'upscale', inputFrom: 1 },
      { purpose: 'svg_layering' }, { purpose: 'image-edit', inputFrom: 3 },
      { purpose: 'upscale', sourceCount: 2 }, { purpose: 'layer_decomposition', inputFrom: 5 },
      { purpose: 'upscale', sourceCount: 1 }, { purpose: 'layer_decomposition', inputFrom: 7 },
      { purpose: 'image', model: sun, outputFormat: 'svg' }, { purpose: 'upscale', inputFrom: 9 },
      { purpose: 'layer_decomposition', sourceCount: 2 }, { purpose: 'upscale', inputFrom: 2 },
    ] })
    const zip = { ready: true, output: 'zip' }
    const split = { ready: false, reason: 'extract_image_required', hint: expect.stringContaining('ZIP') }
    expect(result).toMatchObject({ steps: [
      zip, split, zip, split, zip, split, { ready: true, output: 'png' }, zip,
      { output: 'svg' }, { ready: false, reason: 'unsupported_input' },
      { reason: 'invalid_or_unsupported_operation' }, { ready: false, reason: 'unresolved_input' },
    ] })
    if (!result || !('steps' in result) || !result.steps) throw new Error('Missing steps')
    expect(JSON.stringify(result.steps[1])).not.toContain('modelRef')
    const svg = query({ purpose: 'svg_layering', sourceCount: 1 })
    if (!svg || !('items' in svg) || !svg.items?.[0]?.modelRef) throw new Error('Missing edit reference')
    expect(resolveAgentModelReference(harness.sessionId, 'generate_image', {
      operation: 'svg_layering', sourceImages: ['source.png'], modelRef: svg.items[0].modelRef,
    }, config, metadata)).toMatchObject({ channelId: 'google', model: nano })
    expect(send).not.toHaveBeenCalled()
  })

  it('revalidates session, revision, purpose, preference, local restriction and revocation even for old history', async () => {
    const ref = imageRef()
    const resolve = (extra = {}, session = harness.sessionId) =>
      resolveAgentModelReference(session, 'generate_image', { modelRef: ref, ...extra }, config, metadata)
    expect(resolve()).toEqual({ channelId: 'openai', model: sun })
    expect(resolve({}, 'other')).toBeUndefined()
    expect(resolve({ model: sun })).toBeUndefined()
    expect(resolve({ sourceImages: ['original.png'] })).toBeUndefined()
    instance = 'b'.repeat(32)
    expect(resolve()).toBeUndefined()
    instance = 'a'.repeat(32)
    metadata.generationDefaults = { image: 'auto' }
    expect(resolve()).toBeUndefined()
    delete metadata.generationDefaults
    config.auxiliaryRouting = { groups: [], tasks: {}, routes: [{ capability: 'image.generate', mode: 'inherit', localOnly: true }] }
    expect(resolve()).toBeUndefined()
    delete config.auxiliaryRouting
    config.providers.openai!.modelPolicy!.manualOnly = [sun]
    expect(resolve()).toBeUndefined()
    config.providers.openai!.modelPolicy!.manualOnly = []
    expect(resolve()).toBeDefined()
    version = 'two'
    await refresh('openai')
    expect(resolve()).toBeUndefined()
    expect(query({ purpose: 'image', modelRef: ref })).toMatchObject({ reason: 'stale_or_unavailable_reference' })
    config.imageGenerationSettings = { execution: 'off' }
    expect(query({ purpose: 'image' })).toMatchObject({ reason: 'disabled', total: 0 })
    expect(send).not.toHaveBeenCalled()
  })

  it('enforces hard routing restrictions for ordinary calls and direct model strings too', async () => {
    const { binding } = harness.createBinding(['generate_image'])
    const image = await harness.resolveTool(binding, 'generate_image')
    for (const rule of [{ mode: 'off' }, { mode: 'inherit', localOnly: true }]) {
      config.auxiliaryRouting = { groups: [], tasks: {}, routes: [{ capability: 'image.generate', ...rule }] }
      const expected = rule.mode === 'off' ? 'model_operation_disabled' : 'local_only'
      for (const explicit of [false, true]) {
        const args = { prompt: 'picture', ...(explicit && { model: sun, channelId: 'openai' }) }
        const result = await image.execute(harness.toolExecutionContext(args, { callId: rule.mode + String(explicit) }))
        expect(JSON.stringify(result)).toContain(expected)
      }
    }
    expect(credentials.selectProviderCredential).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it.each([':read-only', ':workspace'] as const)('checks generation inputs after selection and approval without sending changed files in %s', async profileId => {
    const { binding } = harness.createBinding(['generate_image'], undefined, { profileId })
    const image = await harness.resolveTool(binding, 'generate_image')
    const run = (args: JsonObject, callId: string) => image.execute(harness.toolExecutionContext(args, { callId }))
    const pixels = await encodeFixture({ create: { width: 64, height: 64, channels: 4, background: { r: 5, g: 25, b: 50 } } })
    const scaled = await encodeFixture({ create: { width: 128, height: 128, channels: 4, background: { r: 5, g: 25, b: 50 } } })
    const block = { type: 'image', data: scaled.toString('base64') }
    const reply = () => Response.json({ steps: [{ type: 'model_output', content: [block] }] })
    const host = new approvals.HumanToolApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false })
    vi.spyOn(approvals, 'currentHumanToolApprovalHost').mockReturnValue(host)
    const approve = vi.spyOn(host, 'request').mockResolvedValue({ approved: false, status: 'denied', message: 'no' })
    const src = path.join(harness.workspaceRoot, 'base.png')
    writeFileSync(src, pixels)
    const preflight = query({ purpose: 'upscale' })
    if (!preflight || !('items' in preflight) || !preflight.items?.[0]?.modelRef) throw new Error(JSON.stringify(preflight))
    const args = { sourceImages: ['base.png'], operation: 'upscale', imageSize: '2K', modelRef: preflight.items[0].modelRef, delivery: 'file_only' }
    const denied = await run(args, 'deny')
    expect(JSON.stringify(denied)).toContain('image_transfer_denied')
    approve.mockImplementationOnce(async () => {
      writeFileSync(src, Buffer.concat([pixels, Buffer.from('changed')]))
      return { approved: true }
    })
    expect(JSON.stringify(await run(args, 'changed'))).toContain('image_transfer_source_changed')
    writeFileSync(src, pixels)
    approve.mockImplementationOnce(async () => {
      config.providers.google!.baseUrl = 'https://example.org/v1'
      return { approved: true }
    })
    expect(JSON.stringify(await run(args, 'target'))).toContain('image_transfer_context_changed')
    delete config.providers.google!.baseUrl
    expect(send).not.toHaveBeenCalled()
    approve.mockImplementationOnce(async input => { input.onSessionRemember?.(); return { approved: true } })
    send.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply())
    const success = await run(args, 'first')
    expect(success.status, JSON.stringify(success)).toBe('completed')
    expect((await run(args, 'second')).status).toBe('completed')
    expect(approve).toHaveBeenCalledTimes(4)
    expect(send).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(approve.mock.calls.map(([x]) => x.event))).not.toContain(key)
  })

  it('requires image-specific consent for preview, keeps the receipt on denial and rechecks later explicit reads', async () => {
    const { binding } = harness.createBinding(['generate_image','view_image'], undefined, { apiProvider: 'openai' })
    const tool = await harness.resolveTool(binding, 'generate_image')
    const view = await harness.resolveTool(binding, 'view_image')
    const pixels = await encodeFixture({ create: { width: 96, height: 96, channels: 4, background: { r: 3, g: 4, b: 5 } } })
    const host = new approvals.HumanToolApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false })
    vi.spyOn(approvals, 'currentHumanToolApprovalHost').mockReturnValue(host)
    const decide = vi.spyOn(host, 'request').mockResolvedValue({ approved: false, status: 'denied', message: 'no' })
    send.mockResolvedValueOnce(Response.json({ steps: [{ type: 'model_output', content: [{ type: 'image', data: pixels.toString('base64') }] }] }))
    const generated = await tool.execute(harness.toolExecutionContext({ prompt: 'still', provider: 'google', model: nano }, { callId: 'art' }))
    expect(generated.status, JSON.stringify(generated)).toBe('completed')
    expect(generated.content.map(x => x.type)).toEqual(['text'])
    expect(decide.mock.calls[0]?.[0].event).toMatchObject({ source: expect.stringContaining('google'), destination: expect.stringContaining('openai') })
    const file = JSON.parse((generated.content[0] as { text: string }).text).data.data.artifact.path
    const readFile = (callId: string) => view.execute(harness.toolExecutionContext({ path: file }, { callId }))
    const denied = await readFile('denied')
    expect(denied.content.some(x => x.type === 'image')).toBe(false)
    decide.mockImplementationOnce(async input => { input.onPersistentRemember?.(); return { approved: true } })
    const allowed = await readFile('persist')
    expect(allowed.content.some(x => x.type === 'image'), JSON.stringify(allowed)).toBe(true)
    expect((await readFile('again')).content.some(x => x.type === 'image')).toBe(true)
    expect(decide).toHaveBeenCalledTimes(3)
    const { imageJournal } = await import('../../tools/image-generation/image-journal')
    const journal = imageJournal(db, harness.sessionId, instance)
    const grants = journal.permissions()
    expect(grants).toMatchObject([{ source: expect.stringContaining('google'), destination: expect.stringContaining('openai') }])
    expect(JSON.stringify(grants)).not.toContain(key)
    journal.revoke(grants[0]!.id)
    expect(journal.permissions()).toEqual([])
    expect((await readFile('revoked')).content.some(part => part.type === 'image')).toBe(false)
    expect(decide).toHaveBeenCalledTimes(4)
    expect(send).toHaveBeenCalledOnce()
  })

  const fixtureImage = () => encodeFixture({ create: { width: 64, height: 64, channels: 4, background: { r: 15, g: 65, b: 22 } } })
  it.each(['full_access', 'request', 'approve_for_me'] as const)('checks local, external, attached and cross-channel images in %s', async mode => {
    const { profileId, approvalPolicy, reviewer } = HBS_PERMISSION_MODE_DEFINITIONS[mode]
    const state = createHbsTurnPermissionState({
      sessionId: harness.sessionId, turnId: 'image-read', workspaceBinding: harness.workspaceBinding(),
      selection: { schemaVersion: 1, sessionId: harness.sessionId, profileId, approvalPolicy, approvalReviewer: reviewer,
        revision: 1, source: 'session-metadata' },
      platform: process.platform, sourceEnvironment: {},
    })
    if (state.status !== 'ready') throw new Error(state.reasonCode)
    vi.spyOn(harness, 'permissionState').mockReturnValue(state.state)
    const [catalogTool] = createHbsHarnessProgrammaticTools([leaf], false, false, undefined,
      { provider: 'openai', model: chat }, false, () => state.state)
    const preflight = await catalogTool!.execute(harness.toolExecutionContext({ query: '@models', arguments_json: JSON.stringify({
      steps: [{ purpose: 'image', channelId: 'openai', model: sun }, { purpose: 'image-edit', channelId: 'google', inputFrom: 1 }],
    }) }))
    const response = preflight.content[0]
    if (response?.type !== 'text') throw new Error('Missing model preflight')
    const planned = JSON.parse(response.text).steps[1]
    expect(planned.ready).toBe(mode === 'full_access')
    expect(planned.requiresConfirmation).toBe(mode === 'full_access' ? undefined : true)
    expect(planned.items[0].requiresConfirmation).toBe(planned.requiresConfirmation)
    const host = new approvals.HumanToolApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false })
    vi.spyOn(approvals, 'currentHumanToolApprovalHost').mockReturnValue(host)
    const decide = vi.spyOn(host, 'request').mockResolvedValue({ approved: false, status: 'denied', message: 'no' })
    const { binding } = harness.createBinding(['view_image', 'file_read', 'generate_image', 'file_write'], undefined, { apiProvider: 'openai', profileId })
    const view = await harness.resolveTool(binding, 'view_image')
    const read = await harness.resolveTool(binding, 'read')
    const file = path.join(harness.workspaceRoot, 'plot.png')
    writeFileSync(file, await fixtureImage())
    writeFileSync(path.join(harness.workspaceRoot, 'plot.ipynb'), notebookFixtureBytes)
    const image = await view.execute(harness.toolExecutionContext({ path: file }, { callId: 'plot' }))
    const output = await read.execute(harness.toolExecutionContext({
      path: 'plot.ipynb', format: 'notebook', notebook_image: { cell: 1, output: 1 },
    }, { callId: 'notebook' }))
    const generate = await harness.resolveTool(binding, 'generate_image')
    const pixels = await fixtureImage()
    send.mockResolvedValueOnce(Response.json({ steps: [{ type: 'model_output', content: [{ type: 'image', data: pixels.toString('base64') }] }] }))
    const preview = await generate.execute(harness.toolExecutionContext({
      prompt: 'chart', provider: 'google', model: nano, outputPath: 'chart.png',
    }, { callId: 'generate' }))
    expect(preview.status, JSON.stringify(preview.content)).toBe('completed')
    const saved = await view.execute(harness.toolExecutionContext({ path: 'chart.png' }, { callId: 'saved' }))
    const outside = path.join(harness.createWorkspace(), 'outside.png')
    writeFileSync(outside, pixels)
    const external = await view.execute(harness.toolExecutionContext({ path: outside }, { callId: 'outside' }))
    vi.spyOn(attachments, 'readSessionViewImageBytes').mockResolvedValue(pixels)
    const attachment = await view.execute(harness.toolExecutionContext({
      path: createChatAttachmentReadAddress('image-1'),
    }, { callId: 'attachment' }))
    expect(decide).toHaveBeenCalledTimes(mode === 'full_access' ? 0 : 6)
    for (const result of [image, output, preview, saved, external, attachment]) {
      expect(result.content.some(part => part.type === 'image')).toBe(mode === 'full_access')
    }
    for (const [input] of decide.mock.calls) {
      expect(input).toMatchObject({ requireDecision: true, event: { requestKind: 'image_transfer', purpose: '主模型视觉检查' } })
    }
    if (mode !== 'full_access') {
      expect(decide.mock.calls[3]?.[0].event).toMatchObject({ source: expect.stringContaining('google'), destination: expect.stringContaining('openai') })
    }
    expect(db.prepare('SELECT count(*) FROM image_transfer_permissions').pluck().get()).toBe(0)
    expect(send).toHaveBeenCalledOnce()
  })

  it('forwards a workspace image through access_tool_catalog without an approval host in full access', async () => {
    const { binding } = harness.createBinding(['view_image'], undefined, { apiProvider: 'openai', profileId: ':danger-full-access' })
    const view = await harness.resolveTool(binding, 'view_image')
    const tools: HarnessTool[] = [{ ...view, modelVisibility: 'programmatic' }]
    vi.spyOn(approvals, 'currentHumanToolApprovalHost').mockReturnValue(undefined)
    writeFileSync(path.join(harness.workspaceRoot, 'local.png'), await fixtureImage())
    let requested = false, received = false
    const core = createHarnessCore({
      tools: [...tools, ...createHbsHarnessProgrammaticTools(tools, false)],
      model: { async *stream(request) {
        if (!requested) {
          requested = true
          const args = { name: 'view_image', arguments_json: JSON.stringify({ path: 'local.png', detail: 'high' }) }
          yield { type: 'tool_call', call: { id: 'inspect', name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        received = request.messages.some(message => message.toolResult?.callId === 'inspect' && message.content.some(part => part.type === 'image'))
        yield { type: 'text_delta', delta: 'Checked.' }
        yield { type: 'done' }
      } },
    })
    await harness.runCoreTurn(core, 'Inspect local.png.')
    expect(received).toBe(true)
    expect(approvals.currentHumanToolApprovalHost).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('sends reference images in full access without an approval host or a saved grant', async () => {
    const { binding } = harness.createBinding(['generate_image'], undefined, { apiProvider: 'openai', profileId: ':danger-full-access' })
    const image = await harness.resolveTool(binding, 'generate_image')
    vi.spyOn(approvals, 'currentHumanToolApprovalHost').mockReturnValue(undefined)
    const pixels = await fixtureImage()
    writeFileSync(path.join(harness.workspaceRoot, 'reference.png'), pixels)
    send.mockResolvedValueOnce(Response.json({ steps: [{ type: 'model_output', content: [{ type: 'image', data: pixels.toString('base64') }] }] }))
    const result = await image.execute(harness.toolExecutionContext({
      prompt: 'edit', provider: 'google', model: nano, sourceImages: ['reference.png'], delivery: 'file_only',
    }, { callId: 'edit' }))
    expect(result.status, JSON.stringify(result.content)).toBe('completed')
    expect(result.content.some(part => part.type === 'image')).toBe(false)
    expect(approvals.currentHumanToolApprovalHost).not.toHaveBeenCalled()
    expect(db.prepare('SELECT count(*) FROM image_transfer_permissions').pluck().get()).toBe(0)
    expect(send).toHaveBeenCalledOnce()
  })

  const imageTool = () => harness.resolveTool(harness.createBinding(['generate_image'], undefined,
    { apiProvider: 'openai', providerImageMediaTypes: ['image/png'] }).binding, 'generate_image')

  it('withholds pixels when rereading a retained result with a different active channel', async () => {
    const tool = await imageTool()
    send.mockResolvedValueOnce(Response.json({ data: [{ b64_json: (await fixtureImage()).toString('base64') }] }))
    const made = await tool.execute(harness.toolExecutionContext({ prompt: 'image', provider: 'openai' }, { callId: 'preview' }))
    expect(made.status).toBe('completed')
    expect(made.content.some(x => x.type === 'image')).toBe(true)
    metadata.apiProvider = 'google'
    const read = createHbsHarnessProgrammaticTools([leaf], true, false, undefined, { provider: 'google', model: nano })
      .find(t => t.name === 'read_tool_result')!
    const reread = await read.execute({ ...harness.toolExecutionContext({ resultRef: 'tool-result:preview' }),
      readToolResult: () => ({ ...made, toolName: 'generate_image' }) })
    expect(reread.content.some(x => x.type === 'image')).toBe(false)
    expect(JSON.stringify(reread.content)).toContain('view_image')
    expect(send).toHaveBeenCalledOnce()
  })

  it.each(['off', 'local_only'])('recovers locally with generation routing %s', async mode => {
    const tool = await imageTool()
    send.mockResolvedValueOnce(Response.json({ data: [{ b64_json: (await fixtureImage()).toString('base64') }] }))
    const made = await tool.execute(harness.toolExecutionContext({ prompt: 'stored', delivery: 'file_only' }, { callId: 'generate' }))
    expect(made.status).toBe('completed')
    if (mode === 'off') config.imageGenerationSettings = { execution: 'off' }
    else config.auxiliaryRouting = { groups: [], tasks: {}, routes: [{ capability: 'image.generate', mode: 'inherit', localOnly: true }] }
    const recovered = await tool.execute(harness.toolExecutionContext({ recoverStep: 'latest' }, { callId: 'recover' }))
    expect(recovered.status, JSON.stringify(recovered)).toBe('completed')
    expect(send).toHaveBeenCalledOnce()
  })

  it.each(['sse-eof', 'accepted'])('prevents retry after inconclusive HTTP success (%s)', async mode => {
    const tool = await imageTool()
    const partial = 'data: ' + JSON.stringify({ type: 'image_generation.partial_image', partial_image_index: 0,
      partial_image_b64: (await fixtureImage()).toString('base64') }) + '\n\n'
    send.mockResolvedValueOnce(mode === 'accepted' ? Response.json({ id: 'pendingdemo', status: 'in_progress', steps: [] })
      : new Response(partial, { headers: { 'Content-Type': 'text/event-stream', 'x-request-id': 'partial-only' } }))
    const args = mode === 'accepted' ? { provider: 'google', model: nano } : { provider: 'openai', model: sun }
    const result = await tool.execute(harness.toolExecutionContext({ ...args, prompt: 'test' }, { callId: 'pending' }))
    expect(result.status).toBe('indeterminate')
    expect(db.prepare('SELECT phase, upstream FROM generated_image_steps').get()).toEqual({
      phase: mode === 'accepted' ? 'accepted' : 'partial_output', upstream: mode === 'accepted' ? 'pendingdemo' : 'partial-only',
    })
    expect(send).toHaveBeenCalledOnce()
  })

  it('keeps valid layers on upstream failure through file-only delivery and local recovery', async () => {
    const image = await imageTool()
    const run = (args: JsonObject, callId: string) => image.execute(harness.toolExecutionContext(args, { callId }))
    const pixels = await encodeFixture({ create: { width: 64, height: 64, channels: 4, background: { r: 1, g: 2, b: 3 } } })
    writeFileSync(path.join(harness.workspaceRoot, 'source.png'), pixels)
    const host = new approvals.HumanToolApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false })
    vi.spyOn(approvals, 'currentHumanToolApprovalHost').mockReturnValue(host)
    vi.spyOn(host, 'request').mockResolvedValue({ approved: true })
    const block = { type: 'image', data: pixels.toString('base64') }
    send.mockResolvedValueOnce(Response.json({ status: 'failed', error: { code: 429, message: 'private upstream error' },
      steps: [{ type: 'model_output', content: [block, { type: 'image', data: 'bad' }, block] }] }))
    const made = await run({ provider: 'google', model: nano, sourceImages: ['source.png'], delivery: 'file_only',
      operation: 'layer_decomposition', layerCount: 3 }, 'layers')
    expect(made.status, JSON.stringify(made)).toBe('completed')
    expect(JSON.stringify(made)).not.toContain('private upstream error')
    expect(made.content.some(c => c.type === 'image')).toBe(false)
    const stepId = db.prepare('SELECT id FROM generated_image_steps WHERE phase=?').pluck().get('partial')
    expect(typeof stepId).toBe('string')
    const report = { stepId, partial: true, upstreamError: true, missing: ['layer-1.png'],
      files: [{ name: 'layer-0.png' }, { name: 'layer-2.png' }] }
    expect(JSON.parse((made.content[0] as { text: string }).text).data.data).toMatchObject({
      partial: true, files: ['layer-0.png','layer-2.png'], generation: { result: report },
    })
    const recovered = await run({ recoverStep: 'latest' }, 'restore')
    expect(JSON.parse((recovered.content[0] as { text: string }).text)).toMatchObject({
      evidence: { delivery: 'confirmed' },
      data: { data: { stepId, partial: true, artifact: { generation: { result: { ...report, recovered: true } } } } },
    })
    expect(send).toHaveBeenCalledOnce()
  })

  it('keeps a failed native response with unusable files unresolved and never resubmits on recovery', async () => {
    const image = await imageTool()
    const run = (args: JsonObject, callId: string) => image.execute(harness.toolExecutionContext(args, { callId }))
    send.mockResolvedValueOnce(Response.json({ status: 'failed', error: { code: 429 },
      outputs: [{ type: 'image', data: 'bad' }] }, { status: 429 }))
    const result = await run({ provider: 'google', model: nano, operation: 'svg_layering', prompt: 'sign' }, 'unusable')
    expect(result.status).toBe('indeterminate')
    expect(db.prepare('SELECT phase, staged FROM generated_image_steps').get()).toEqual({ phase: 'partial_output', staged: null })
    expect(JSON.stringify((await run({ recoverStep: 'latest' }, 'check')).content)).toContain('image_step_outcome_unknown')
    expect(send).toHaveBeenCalledOnce()
  })

  it('recovers a staged managed output after interruption without another generation or overwriting edits', async () => {
    const { binding } = harness.createBinding(['generate_image'])
    const image = await harness.resolveTool(binding, 'generate_image')
    const run = (args: JsonObject, callId: string) => image.execute(harness.toolExecutionContext(args, { callId }))
    const bytes = await encodeFixture({ create: { width: 128, height: 128, channels: 3, background: { r: 0, g: 1, b: 2 } } })
    send.mockResolvedValueOnce(Response.json({ data: [{ b64_json: bytes.toString('base64') }] }))
    const write = vi.spyOn(harness.installedFilesystemAuthority!, 'writeHostAuthorizedFile')
    write.mockImplementationOnce(() => { throw new Error('disk unavailable') })
    const failed = await run({ prompt: 'still', delivery: 'file_only' }, 'submit')
    expect(JSON.stringify(failed)).toContain('image_delivery_pending')
    expect(db.prepare('SELECT phase FROM generated_image_steps').pluck().get()).toBe('staged')
    send.mockResolvedValueOnce(Response.json({ message: 'reject' }, { status: 400 }))
    await run({ prompt: 'later' }, 'second')
    const pending = await run({ recoverStep: 'pending' }, 'list')
    expect(JSON.stringify(pending.content)).toContain('staged')
    const restored = await run({ recoverStep: 'latest_pending' }, 'retry-delivery')
    expect(restored.status, JSON.stringify(restored)).toBe('completed')
    const file = JSON.parse((restored.content[0] as { text: string }).text).data.data.artifact.path
    expect(readFileSync(file)).toEqual(bytes)
    expect(db.prepare('SELECT phase, staged FROM generated_image_steps').get()).toEqual({ phase: 'delivered', staged: null })
    writeFileSync(file, 'user edit')
    const stepId = JSON.parse((restored.content[0] as { text: string }).text).data.data.stepId
    expect(JSON.stringify(await run({ recoverStep: stepId }, 'changed'))).toContain('image_step_output_changed')
    expect(readFileSync(file, 'utf8')).toBe('user edit')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('blocks external edits of local-only material even with a valid channel and keeps policies current during approval', async () => {
    const { binding } = harness.createBinding(['generate_image'])
    const image = await harness.resolveTool(binding, 'generate_image')
    const pixels = await encodeFixture({ create: { width: 64, height: 64, channels: 3, background: { r: 5, g: 25, b: 50 } } })
    writeFileSync(path.join(harness.workspaceRoot, 'base.png'), pixels)
    const host = new approvals.HumanToolApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false })
    vi.spyOn(approvals, 'currentHumanToolApprovalHost').mockReturnValue(host)
    const approve = vi.spyOn(host, 'request').mockImplementation(async () => {
      config.auxiliaryRouting = { groups: [], tasks: {}, routes: [{ capability: 'image.edit', mode: 'inherit', localOnly: true }] }
      return { approved: true }
    })
    const args = { prompt: 'edit', sourceImages: ['base.png'] }
    const run = (callId: string) => image.execute(harness.toolExecutionContext(args, { callId }))
    expect(JSON.stringify(await run('mutate'))).toContain('image_transfer_context_changed')
    expect(JSON.stringify(await run('restricted'))).toContain('local_only')
    delete config.auxiliaryRouting
    const { imageJournal, fingerprint } = await import('../../tools/image-generation/image-journal')
    const journal = imageJournal(db, harness.sessionId, instance)
    const step = journal.begin({ callId: 'local', turnId: 'earlier', modelTurn: 1 },
      { channelId: 'local-source', endpoint: 'local', localOnly: true, model: 'local-image' }, {})
    journal.stage(step, { managed: false, destination: fingerprint(path.join(harness.workspaceRoot,'base.png')),
      target: 'base.png', partial: false }, pixels)
    journal.delivered(step, false)
    expect(JSON.stringify(await run('local-input'))).toContain('image_transfer_local_only')
    const full = harness.createBinding(['view_image'], undefined, { apiProvider: 'openai', profileId: ':danger-full-access' })
    const view = await harness.resolveTool(full.binding, 'view_image')
    const blocked = await view.execute(harness.toolExecutionContext({ path: 'base.png' }, { callId: 'local-only-view' }))
    expect(blocked.status).toBe('failed')
    expect(blocked.content.some(part => part.type === 'image')).toBe(false)
    expect(approve).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
  })

  it('recovers an existing image locally and marks a disconnected submission unknown without replay', async () => {
    const { binding } = harness.createBinding(['generate_image'])
    const image = await harness.resolveTool(binding, 'generate_image')
    const run = (args: JsonObject, callId: string) => image.execute(harness.toolExecutionContext(args, { callId }))
    const pixels = await encodeFixture({ create: { width: 64, height: 64, channels: 3, background: { r: 5, g: 25, b: 50 } } })
    send.mockResolvedValueOnce(Response.json({ data: [{ b64_json: pixels.toString('base64') }] }, { headers: { 'x-request-id': 'requestabc' } }))
    const done = await run({ prompt: 'still', delivery: 'file_only' }, 'paid')
    expect(done.status, JSON.stringify(done)).toBe('completed')
    const step = JSON.parse((done.content[0] as { text: string }).text).data.data.stepId
    expect(step).toMatch(/^[a-f0-9]{64}$/u)
    const restored = await run({ recoverStep: step }, 'restore')
    expect(restored.status, JSON.stringify(restored)).toBe('completed')
    expect(readFileSync(JSON.parse((done.content[0] as { text: string }).text).data.data.path)).toEqual(pixels)
    const unknown = await run({ prompt: 'again' }, 'disconnected')
    expect(unknown.status, JSON.stringify(unknown)).toBe('indeterminate')
    expect(JSON.stringify(await run({ recoverStep: 'latest' }, 'check'))).toContain('outcome_unknown')
    expect(db.prepare('SELECT phase, upstream FROM generated_image_steps ORDER BY rowid').all()).toMatchObject([
      { phase: 'delivered', upstream: 'requestabc' }, { phase: 'unknown' },
    ])
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('uses the exact sibling for one real tool invocation and rejects reuse after withdrawal without sending again', async () => {
    const { binding } = harness.createBinding(['generate_image'])
    const image = await harness.resolveTool(binding, 'generate_image')
    const [catalogTool] = createHbsHarnessProgrammaticTools([{ ...image, modelVisibility: 'programmatic' }], false)
    const result = await catalogTool!.execute(harness.toolExecutionContext({ query: '@models',
      arguments_json: JSON.stringify({ purpose: 'image', model: sun }) }, { callId: 'query' }))
    const response = result.content[0]
    if (response?.type !== 'text') throw new Error('Missing catalog response')
    const modelRef = JSON.parse(response.text).items[0].modelRef
    expect(modelRef).toMatch(/^mr_/u)
    const pixels = await encodeFixture({ create: { width: 128, height: 128, channels: 3, background: { r: 5, g: 25, b: 50 } } })
    send.mockResolvedValueOnce(Response.json({ data: [{ b64_json: pixels.toString('base64') }], output_format: 'png' }))
    const args: JsonObject = { prompt: 'still', modelRef, delivery: 'file_only' }
    const generated = await image.execute(harness.toolExecutionContext(args, { callId: 'approved' }))
    expect(generated.content.map(part => part.type)).toEqual(['text'])
    expect(generated.status, JSON.stringify(generated.content)).toBe('completed')
    expect(send).toHaveBeenCalledOnce()
    expect(String(send.mock.calls[0]?.[1]?.body)).toContain(sun)
    expect(config.imageGenerationSettings?.openaiModel).toBe(flare)
    config.providers.openai!.modelPolicy!.selection!.excluded = [sun]
    const rejected = await image.execute(harness.toolExecutionContext(args, { callId: 'withdrawn' }))
    expect(rejected.status).not.toBe('completed')
    expect(JSON.stringify(rejected)).toContain('model_reference_unavailable')
    expect(send).toHaveBeenCalledOnce()
  })
})
