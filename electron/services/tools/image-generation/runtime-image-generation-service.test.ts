// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import Database from 'better-sqlite3'
import { unzipSync } from 'fflate'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ARTIFACT_DELIVERY_RESULT_TYPE } from '@shared/chat/chatArtifactDelivery'
import type { LocalGenerationModel } from '@shared/contracts/localRuntime'
import { UNREADABLE_PROVIDER_ROUTE_ENDPOINT } from '@shared/providers/providerDefaults'
import type { ImageGenerationToolProgress } from '@shared/tools/toolCallProgress'
import type { AppConfig } from '../../config/config-store'
import { pluginGenerationOptions } from '../../extensions/plugin-generation-options'
import type { ProviderImageSidecar } from '../../providers/assets/provider-image-sidecar'
import { encodeFixture, fixtureMetadata } from '../../providers/assets/test-support/image-fixtures.mts'
import * as credentialPool from '../../providers/auth/provider-credential-pool-service'
import { ProviderModelCatalogService, installProviderModelCatalogService } from '../../providers/catalog/provider-model-catalog'
import { buildProviderModelSources } from '../../providers/catalog/provider-model-catalog-sources'
import { readSessionRateLimits } from '../../providers/usage/provider-rate-observations'
import { releaseMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  issueMainOwnedWorkspaceContext,
} from '../../workspace/files/workspace-filesystem-authority-composition'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { imageJournal } from './image-journal'
import {
  isOpenAIAutoImageRoutingActive,
  resolveImageRoute,
  runRuntimeImageGeneration,
} from './runtime-image-generation-service'

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: { getPath: () => path.resolve('.tmp/test-artifacts/runtime-image-gen-userdata') },
}).electronMock)

describe('runRuntimeImageGeneration', () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts/runtime-image-gen')
  const userDataRoot = path.resolve('.tmp/test-artifacts/runtime-image-gen-userdata')
  const sessionId = 'session-image-gen'
  let workspaceRoot: string
  let context: ReturnType<typeof issueMainOwnedWorkspaceContext>
  let authority: WorkspaceFilesystemAuthorityPort
  let pngBytes: Buffer

  function baseConfig(providers: AppConfig['providers']): AppConfig {
    return {
      providers,
      imageGenerationSettings: {
        execution: 'auto',
        openaiModel: 'gpt-image-2.6-sunburst',
        googleModel: 'gemini-nano-banana-2.1',
      },
    } as unknown as AppConfig
  }

  function runImage(
    args: Parameters<typeof runRuntimeImageGeneration>[0]['args'],
    overrides: Partial<Omit<Parameters<typeof runRuntimeImageGeneration>[0], 'args'>> = {},
  ) {
    return runRuntimeImageGeneration({
      args,
      sessionId,
      executionContext: context,
      filesystemAuthority: authority,
      ...overrides,
    })
  }

  beforeEach(async () => {
    fs.mkdirSync(artifactRoot, { recursive: true })
    fs.mkdirSync(userDataRoot, { recursive: true })
    workspaceRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(artifactRoot, 'ws-')))
    pngBytes = await encodeFixture({
      create: { width: 32, height: 32, channels: 4, background: { r: 24, g: 120, b: 220, alpha: 1 } },
    })
    for (const file of ['reference.png', 'markup.png', 'mask.png']) {
      fs.writeFileSync(path.join(workspaceRoot, file), pngBytes)
    }
    const deps = {
      loadWorkspaces: () => [{ id: sessionId, name: 'Image WS', path: workspaceRoot, branch: '', sessionId }],
    }
    context = issueMainOwnedWorkspaceContext(deps, {
      workspaceId: sessionId, folderPath: workspaceRoot, accessMode: 'workspace-write',
      sessionId, actor: 'user', persistence: 'runtime',
    })
    authority = createMainOwnedWorkspaceFilesystemAuthorityPort(deps)
  })

  afterEach(() => {
    releaseMainWorkspaceToolExecutionContext(context)
    fs.rmSync(workspaceRoot, { recursive: true, force: true })
  })

  afterAll(() => {
    fs.rmSync(artifactRoot, { recursive: true, force: true })
    fs.rmSync(userDataRoot, { recursive: true, force: true })
  })

  it('uses the local worker and normal image delivery for a managed engine', async ({ onTestFinished }) => {
    const channelId = 'local-fixture'
    const baseUrl = 'http://127.0.0.1/hbs-managed/fixture'
    const configSnapshot = baseConfig({ [channelId]: { baseUrl, localRuntime: { engine: 'generation', startup: 'on-demand',
      managedPackage: 'fixture', generationProtocol: 'openai', generationModels: { studio: { kind: 'image', enabled: true } } } } })
    const service = await import('../../providers/local/generation-service')
    const run = vi.spyOn(service, 'requestManagedGeneration').mockResolvedValue(Uint8Array.from(pngBytes))
    onTestFinished(() => run.mockRestore())
    const fetchImpl = vi.fn<typeof fetch>()
    const result = await runImage({ channelId, model: 'studio', prompt: 'a lamp' }, { configSnapshot, fetchImpl })
    expect(result).toMatchObject({ status: 'completed', data: { provider: channelId, model: 'studio' } })
    expect(run).toHaveBeenCalledWith(channelId, baseUrl, expect.objectContaining({ managedPackage: 'fixture' }),
      expect.objectContaining({ model: 'studio', prompt: 'a lamp' }), expect.any(AbortSignal))
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.for(['delivered', 'unknown'])('never reuploads a ComfyUI masked edit on replay (%s)', async (phase, { onTestFinished }) => {
    const channelId = 'local-graphs'
    const baseUrl = 'http://127.0.0.1:8188'
    const graph = {
      '1': { class_type: 'LoadImage', inputs: { image: 'old.png' } },
      '2': { class_type: 'LoadImageMask', inputs: { image: 'old-mask.png', channel: 'red' } },
      '3': { class_type: 'Edit', inputs: { original: ['1', 0], mask: ['2', 0], text: '' } },
      '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    }
    const makeEdit = (mask: boolean): LocalGenerationModel => ({
      enabled: true, kind: 'image-edit', media: {
        protocol: 'comfyui', version: 'v1', graph, output: { node: '4' },
        bindings: { prompt: ['3', 'text'] }, files: { reference0: ['1', 'image'], ...(mask && { mask: ['2', 'image'] }) },
      },
    })
    const configSnapshot = baseConfig({
      [channelId]: { baseUrl, localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'openai',
        generationModels: { single: makeEdit(false), masked: makeEdit(true) } } },
    })
    const service = await import('../../providers/local/generation-service')
    const ready = vi.spyOn(service, 'ensureGenerationService').mockResolvedValue()
    onTestFinished(() => ready.mockRestore())
    const db = new Database(':memory:')
    onTestFinished(() => { db.close() })
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)')
    db.prepare('INSERT INTO sessions VALUES (?)').run(sessionId)
    const invocation = { turnId: 'edit-turn', callId: 'edit-call', modelTurn: 1 }
    function run(): ReturnType<typeof runImage> { return runImage(args, options) }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        const concurrent = await run()
        expect(concurrent.status).toBe('failed')
        return Response.json({ name: 'new.png', type: 'input' })
      })
      .mockResolvedValueOnce(Response.json({ name: 'mask.png', type: 'input', subfolder: 'edits' }))
      .mockImplementationOnce(async () => {
        if (phase === 'unknown') throw new Error('connection lost')
        return Response.json({ prompt_id: 'edit' })
      })
      .mockResolvedValueOnce(Response.json({ edit: { status: { completed: true, status_str: 'success' },
        outputs: { 4: { images: [{ filename: 'done.png', type: 'output' }] } } } }))
      .mockResolvedValueOnce(new Response(new Uint8Array(pngBytes), { headers: { 'Content-Type': 'image/png' } }))
    const args = { channelId, prompt: 'patch', sourceImages: ['reference.png'], mask: 'mask.png', outputPath: 'out/edit.png' }
    const authorize = vi.fn(async () => ({ check() {}, endpoint: 'local', localOnly: true }))
    const options = { configSnapshot, fetchImpl, tracking: { invocation, transfer: {
      journal: imageJournal(db, sessionId, 'instance'), authorize,
    } } }
    expect((await runImage({ ...args, model: 'single' }, options)).status).toBe('blocked')
    expect(ready).not.toHaveBeenCalled()
    authorize.mockRejectedValueOnce(new Error('image_transfer_denied'))
    expect(await run()).toMatchObject({ status: 'blocked', reasonCode: 'image_transfer_denied' })
    expect(fetchImpl).not.toHaveBeenCalled()
    const result = await run()
    if (phase === 'unknown') expect(result).toMatchObject({ status: 'failed', reasonCode: 'image_generation_outcome_unknown' })
    else {
      expect(result).toMatchObject({ status: 'completed', data: { model: 'masked', protocol: 'comfyui' } })
      expect(fs.readFileSync(path.join(workspaceRoot, args.outputPath))).toEqual(pngBytes)
    }
    expect(fetchImpl.mock.calls.slice(0, 3).map(([url]) => url)).toEqual([baseUrl + '/upload/image', baseUrl + '/upload/image', baseUrl + '/prompt'])
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]!.body))).toMatchObject({
      prompt: { 1: { inputs: { image: 'new.png' } }, 2: { inputs: { image: 'edits/mask.png', channel: 'red' } },
        3: { inputs: { text: 'patch', original: ['1', 0], mask: ['2', 0] } } },
    })
    const replay = await run()
    expect(replay.status).toBe('failed')
    expect(authorize).toHaveBeenCalledTimes(2)
    expect(fetchImpl).toHaveBeenCalledTimes(phase === 'unknown' ? 3 : 5)
  })

  it('submits a single local Images batch, recovers the ZIP and preserves partial multipart edits', async ({ onTestFinished }) => {
    const channelId = 'local-art'
    const configSnapshot = baseConfig({ [channelId]: { baseUrl: 'http://127.0.0.1:8187/v1',
      localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'openai',
        generationModels: { studio: { kind: 'image-edit', enabled: true } } } } })
    const service = await import('../../providers/local/generation-service')
    const ready = vi.spyOn(service, 'ensureGenerationService').mockResolvedValue()
    onTestFinished(() => ready.mockRestore())
    const db = new Database(':memory:')
    onTestFinished(() => { db.close() })
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)')
    db.prepare('INSERT INTO sessions VALUES (?)').run(sessionId)
    const transfer = { journal: imageJournal(db, sessionId, 'instance'),
      authorize: vi.fn(async () => ({ check() {}, endpoint: 'local', localOnly: true })) }
    const tracking = { transfer, invocation: { turnId: 't', callId: 'batch', modelTurn: 1 } }
    const item = { b64_json: pngBytes.toString('base64') }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [item, item] }))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: 'invalid' }, item] }, { status: 429 }))
    const onProviderMediaReady = vi.fn()
    const args = { channelId, prompt: 'blue', outputPath: 'set.zip', n: 2, steps: 43, guidanceScale: 0, negativePrompt: 'private negative' }
    const options = { configSnapshot, fetchImpl, onProviderMediaReady, tracking }
    const result = await runImage(args, options)
    expect(result).toMatchObject({ status: 'completed', data: { files: ['image-1.png', 'image-2.png'], expected: 2, partial: false,
      artifact: { kind: 'file', generation: { parameters: { n: 2, deliveredFiles: 2, steps: 43, guidanceScale: 0 },
        result: { mimeType: 'application/zip', files: [{ name: 'image-1.png', width: 32 }, { name: 'image-2.png' }] } } } } })
    expect(JSON.stringify(result)).not.toContain(args.negativePrompt)
    expect(JSON.stringify(db.prepare('SELECT request FROM generated_image_steps').all())).not.toContain(args.negativePrompt)
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toEqual({ model: 'studio', prompt: 'blue', n: 2,
      num_inference_steps: 43, guidance_scale: 0, negative_prompt: args.negativePrompt })
    const zip = unzipSync(fs.readFileSync(path.join(workspaceRoot, args.outputPath)))
    expect(Buffer.from(zip['image-2.png']!)).toEqual(pngBytes)
    expect(await runImage({ recoverStep: 'latest' }, options)).toMatchObject({ status: 'completed',
      data: { files: ['image-1.png', 'image-2.png'], artifact: { generation: { result: { recovered: true } } } } })
    expect((await runImage(args, options)).status).toBe('failed')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const edited = await runImage({ ...args, sourceImages: ['reference.png'], n: 3, outputPath: 'edited.zip' },
      { ...options, tracking: { transfer, invocation: { ...tracking.invocation, callId: 'edit' } } })
    expect(edited).toMatchObject({ status: 'completed', data: { partial: true, expected: 3, files: ['image-2.png'],
      reasonCode: 'image_output_incomplete', artifact: { generation: { result: { upstreamError: true } } } } })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const form = fetchImpl.mock.calls[1]![1]!.body
    expect(form).toBeInstanceOf(FormData)
    expect(Object.fromEntries(form as FormData)).toMatchObject({ n: '3', num_inference_steps: '43', guidance_scale: '0', negative_prompt: args.negativePrompt })
    expect(onProviderMediaReady).not.toHaveBeenCalled()
  })

  it('binds local diffusion options only to declared ComfyUI slots and reads a single job from its selected index', async ({ onTestFinished }) => {
    const channelId = 'local-art'
    const baseUrl = 'http://127.0.0.1:8188'
    const configSnapshot = baseConfig({ [channelId]: { baseUrl, localRuntime: { engine: 'generation', startup: 'connect',
      generationProtocol: 'comfyui', generationModels: { art: { kind: 'image', enabled: true, media: { protocol: 'comfyui', version: '1',
        graph: { a: { class_type: 'Sample', inputs: { positive: '', negative: '', batch_size: 1, steps: 1, cfg: 1 } } },
        bindings: { prompt: ['a', 'positive'], negativePrompt: ['a', 'negative'], n: ['a', 'batch_size'], steps: ['a', 'steps'], guidanceScale: ['a', 'cfg'] },
        output: { node: 'a', index: 1 } } } } } } })
    const service = await import('../../providers/local/generation-service')
    const ready = vi.spyOn(service, 'ensureGenerationService').mockResolvedValue()
    onTestFinished(() => ready.mockRestore())
    const images = ['unselected.png', 'a.png', 'lost.png', 'b.png', 'extra.png'].map(filename => ({ type: 'output', filename }))
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ prompt_id: 'job' }))
      .mockResolvedValueOnce(Response.json({ job: { status: { completed: true, status_str: 'success' }, outputs: { a: { images } } } }))
      .mockResolvedValueOnce(new Response(new Uint8Array(pngBytes)))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(pngBytes)))
    const args = { channelId, prompt: 'tree', n: 3, steps: 9, guidanceScale: 2.5, negativePrompt: 'haze', outputFormat: 'webp', outputPath: 'comfy.zip' }
    expect(await runImage({ ...args, seed: 1 }, { configSnapshot, fetchImpl })).toMatchObject({ status: 'blocked', reasonCode: 'image_workflow_invalid' })
    expect(fetchImpl).not.toHaveBeenCalled()
    const result = await runImage(args, { configSnapshot, fetchImpl })
    expect(result).toMatchObject({ status: 'completed', data: { files: ['image-1.webp', 'image-3.webp'], expected: 3, partial: true } })
    expect(fetchImpl).toHaveBeenCalledTimes(5)
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toMatchObject({ prompt: { a: {
      inputs: { positive: 'tree', negative: 'haze', batch_size: 3, steps: 9, cfg: 2.5 } } } })
    expect(fetchImpl.mock.calls.slice(2).map(([url]) => new URL(String(url)).searchParams.get('filename'))).toEqual(['a.png', 'lost.png', 'b.png'])
  })

  it('rejects invalid batch parameters, single-file targets and unavailable local-only fields before submission', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const configSnapshot = baseConfig({ openai: { apiKey: 'unused' } })
    for (const option of [{ n: 0 }, { n: 1.5 }, { steps: -1 }, { steps: 0 }, { guidanceScale: Infinity }, { negativePrompt: 1 },
      { n: 3, outputPath: 'art.png' }, { n: 2 }, { steps: 4 }, { guidanceScale: 0 }, { negativePrompt: 'text' }]) {
      expect((await runImage({ prompt: 'tree', ...option }, { configSnapshot, fetchImpl })).status).not.toBe('completed')
    }
    const params = { n: 1, steps: 7, guidanceScale: 0, negativePrompt: 'text' }
    expect(pluginGenerationOptions('image', params)).toEqual(params)
    expect(() => pluginGenerationOptions('image', { n: 2 })).toThrow('unsupported_input')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('pins a local image service for one call, enforcing the model declaration and fixed size before launch', async ({ onTestFinished }) => {
    const endpoint = 'http://127.0.0.1:8187/v1'
    const channelId = 'local-art'
    const configSnapshot = baseConfig({
      openai: { apiKey: 'never-used' },
      [channelId]: { baseUrl: endpoint, localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'openai',
        generationModels: { studio: { kind: 'image', enabled: true, seed: 0, locked: true, size: '768x512' } } } },
    })
    const service = await import('../../providers/local/generation-service')
    const ready = vi.spyOn(service, 'ensureGenerationService').mockResolvedValue()
    onTestFinished(() => ready.mockRestore())
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: pngBytes.toString('base64') }] }))
    const args = { channelId, model: 'studio', prompt: 'a lamp' }
    for (const changes of [{ size: '512x512' }, { model: 'unknown' }, { sourceImages: ['reference.png'] }, { channelId: 'local-removed' }]) {
      const result = await runImage({ ...args, ...changes }, { configSnapshot, fetchImpl })
      expect(result.status).toBe('blocked')
    }
    expect(ready).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
    const result = await runImage(args, { configSnapshot, fetchImpl })
    expect(result).toMatchObject({ status: 'completed', data: { provider: channelId, model: 'studio' } })
    expect(ready).toHaveBeenCalledWith(channelId, expect.any(AbortSignal), endpoint)
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(endpoint + '/images/generations')
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ size: '768x512', seed: 0, model: 'studio' })
    const channelOnly = await runImage({ channelId, prompt: 'one-off' }, { configSnapshot, fetchImpl })
    expect(channelOnly).toMatchObject({ status: 'completed', data: { model: 'studio' } })
    const local = configSnapshot.providers[channelId]!
    const elsewhere = baseConfig({ [channelId]: { ...local, apiKeys: [{
      id: 'different', name: 'other', apiKey: 'unused', baseUrl: 'http://127.0.0.1:8187/another',
    }] } })
    expect((await runImage(args, { configSnapshot: elsewhere, fetchImpl })).status).toBe('blocked')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(configSnapshot.imageGenerationSettings?.execution).toBe('auto')
  })

  it('uses different releases of the same line for generation and editing, including the wire request', async ({ onTestFinished }) => {
    const older = 'gpt-image-2.6-flare', newer = 'new-painter'
    const configSnapshot = baseConfig({ openai: { apiKey: 'fixture', modelPolicy: { selection: { preset: 'current' } } } })
    const catalog = new ProviderModelCatalogService({
      fetchModels: async () => [older, newer].map((id, index) => ({
        id, provider: 'openai', displayName: id, supportsThinking: false,
        productLine: 'illustration', modelVersion: String(index + 1),
        declaredOperations: { image: true, 'image-edit': id === older },
      })),
    })
    onTestFinished(installProviderModelCatalogService(catalog))
    await catalog.read('openai', buildProviderModelSources('openai', configSnapshot.providers.openai!), { force: true })
    expect(resolveImageRoute(configSnapshot)).toMatchObject({ provider: 'openai', model: newer, reason: undefined })
    expect(resolveImageRoute(configSnapshot, true)).toMatchObject({ provider: 'openai', model: older, reason: undefined })
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: pngBytes.toString('base64') }] }))
    const args = { prompt: 'blue', sourceImages: ['reference.png'], outputPath: 'out/edit.png' }
    const unsupported = await runImage({ ...args, model: newer, provider: 'openai' }, { configSnapshot, fetchImpl })
    expect(unsupported).toMatchObject({ status: 'blocked', reasonCode: 'unsupported_capability' })
    expect(fetchImpl).not.toHaveBeenCalled()
    const result = await runImage(args, { configSnapshot, fetchImpl })
    expect(result.status).toBe('completed')
    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(String(url)).toContain('/images/edits')
    expect((init?.body as FormData).get('model')).toBe(older)
  })

  it('edits a reference on a keyless loopback compatible channel', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('http://localhost:8200/v1/images/edits')
      expect(new Headers(init?.headers).has('Authorization')).toBe(false)
      expect(init?.body).toBeInstanceOf(FormData)
      return Response.json({ data: [{ b64_json: pngBytes.toString('base64'), output_format: 'png' }] })
    })
    const result = await runRuntimeImageGeneration({
      sessionId,
      referenceMedia: [{ bytes: pngBytes, mimeType: 'image/png', fileName: 'reference.png', relativePath: 'reference.png' }],
      configSnapshot: { activeMode: 'api', providers: { api_local: { baseUrl: 'http://localhost:8200' } }, imageGenerationSettings: { execution: 'api_local' } } as AppConfig,
      args: { prompt: 'blue', model: 'local-image' },
      fetchImpl,
    })
    expect(result.status).toBe('media')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('keeps the unavailable pool deadline and sends no image request', async ({ onTestFinished }) => {
    const retryAt = Date.now() + 10000
    const pool = vi.spyOn(credentialPool, 'selectProviderCredential').mockReturnValue({ reason: 'unavailable', retryAt })
    onTestFinished(() => pool.mockRestore())
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('', { status: 400 }))
    const result = await runImage(
      { prompt: 'Test', provider: 'openai', outputPath: 'no-output.png' },
      { configSnapshot: baseConfig({ openai: { apiKey: 'test-key' } }), fetchImpl },
    )
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: 'failed', retryAt, data: { retryAt } })
  })

  it('sends Qwen generation, iterative edits and transparent output as synchronous JSON with observed image counts', async () => {
    const baseUrl = 'https://ws-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    const configSnapshot = baseConfig({ qwen: { apiKey: 'test', baseUrl } })
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { image } = JSON.parse(String(init?.body))
      return Response.json({ data: [{ b64_json: pngBytes.toString('base64') }],
        usage: { input_image_count: image?.length ?? 0, output_image_count: 1 } })
    })
    const run = (args: Record<string, unknown>) => runImage({ prompt: '蓝色图标', ...args },
      { configSnapshot, fetchImpl, onImageGenerationProgress: vi.fn() })
    const initial = await run({ provider: 'qwen', outputPath: 'out/base.png', size: '1024x1024' })
    expect(initial).toMatchObject({ status: 'completed', data: { model: 'qwen-image-3.5', provider: 'qwen',
      artifact: { generation: { result: { inputImageCount: 0, outputImageCount: 1 } } } } })
    const previous = fs.readFileSync(path.join(workspaceRoot, 'out/base.png')).toString('base64')
    const edited = await run({ model: 'qwen-image-3.5', sourceImages: ['out/base.png'], consistentEdit: true, outputPath: 'out/second.png' })
    expect(edited).toMatchObject({ status: 'completed', data: { artifact: { generation: {
      parameters: { consistentEdit: true }, result: { inputImageCount: 1, outputImageCount: 1 },
    } } } })
    const alpha = await run({ channelId: 'qwen', background: 'transparent', sourceImages: ['reference.png', 'out/second.png'],
      outputPath: 'out/icon.png' })
    expect(alpha).toMatchObject({ status: 'completed', data: { artifact: { generation: { result: { inputImageCount: 2 } } } } })
    const bodies = fetchImpl.mock.calls.map(([url, init]) => {
      expect(url).toBe(baseUrl + '/images/generations')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test')
      return JSON.parse(String(init?.body))
    })
    const common = { model: 'qwen-image-3.5', prompt: '蓝色图标', n: 1, response_format: 'b64_json' }
    expect(bodies).toEqual([{ ...common, size: '1024x1024' },
      { ...common, consistent_edit: true, image: ['data:image/png;base64,' + previous] },
      { ...common, force_rgba: true, image: [expect.stringMatching(/^data:image\/png;base64,/u), expect.any(String)] }])
  })

  it('rejects incompatible Qwen options and non-official destinations before submitting', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const configSnapshot = baseConfig({ qwen: { apiKey: 'test' } })
    for (const args of [{ consistentEdit: true }, { sourceImages: ['reference.png'], consistentEdit: true, background: 'transparent' },
      { background: 'transparent', outputFormat: 'jpeg' }, { mask: 'mask.png', sourceImages: ['reference.png'] },
      { size: '2048*2048' }, { size: '4096x4096' }, { size: '200x4000' },
      { sourceImages: Array(11).fill('reference.png') }, { model: 'gpt-image-2.6-flare' }]) {
      expect((await runImage({ prompt: 'test', provider: 'qwen', ...args }, { configSnapshot, fetchImpl })).status).not.toBe('completed')
    }
    expect((await runImage({ provider: 'qwen', prompt: 'test' }, { fetchImpl,
      configSnapshot: baseConfig({ qwen: { apiKey: 'test', baseUrl: 'https://relay.example/compatible-mode/v1' } }) })).status).not.toBe('completed')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('routes Muse Image 2 directly to Images for generation and reference edits', async () => {
    const configSnapshot = baseConfig({ meta_muse: { apiKey: 'test' } })
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ data: [{ b64_json: pngBytes.toString('base64') }] }))
    for (const edit of [false, true]) {
      const result = await runImage({ prompt: '清晨', ...(edit ? { channelId: 'meta_muse' } : { provider: 'meta_muse' }), outputFormat: 'png',
        ...(edit && { sourceImages: ['reference.png'] }), outputPath: 'out/meta-' + String(edit) + '.png' }, { configSnapshot, fetchImpl })
      expect(result).toMatchObject({ status: 'completed' })
      const [url, init] = fetchImpl.mock.calls.at(-1)!
      expect(url).toBe('https://api.meta.ai/v1/images/' + (edit ? 'edits' : 'generations'))
      expect(JSON.parse(String(init?.body))).toEqual({ model: 'muse-image-2.0', prompt: '清晨', n: 1, output_format: 'png',
        ...(edit && { images: [{ image_url: 'data:image/png;base64,' + pngBytes.toString('base64') }] }) })
    }
  })

  it('calls OpenAI /v1/images/generations as JSON, supports xhigh quality and svg/png delivery, and only emits raster sidecar on raster formats', async () => {
    const svgContent = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"></svg>', 'utf8')
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      data: [{ b64_json: svgContent.toString('base64'), output_format: 'svg', revised_prompt: 'Vector badge' }],
    }), { status: 200, headers: { 'content-type': 'application/json', 'x-ratelimit-limit-images': '12' } }))
    const sidecars: ProviderImageSidecar[] = []
    const configSnapshot = baseConfig({
      openai: {
        apiKeys: [{ id: 'k1', name: 'Primary', apiKey: 'sk-openai-secret-1', enabled: true }],
        baseUrl: 'https://api.openai.com/v1',
      },
    })

    const svgOutcome = await runImage(
      { prompt: 'Minimalist mountain badge', provider: 'openai', quality: 'xhigh', outputFormat: 'svg', outputPath: 'out/badge.svg' },
      { configSnapshot, fetchImpl: fetchMock, onProviderMediaReady: (sidecar) => sidecars.push(sidecar) },
    )
    expect(svgOutcome.status).toBe('completed')
    expect(readSessionRateLimits(sessionId)).toMatchObject({
      image: { model: 'gpt-image-2.6-flare', provider: 'openai', credentialId: 'k1', buckets: [{ metric: 'IPM', limit: 12, remaining: undefined }] },
    })
    if (svgOutcome.status !== 'completed') return
    expect(svgOutcome.data.type).toBe(ARTIFACT_DELIVERY_RESULT_TYPE)
    expect(svgOutcome.data.artifact.kind).toBe('image')
    expect(svgOutcome.data.relativePath).toBe('out/badge.svg')
    expect(fs.readFileSync(path.join(workspaceRoot, 'out/badge.svg'), 'utf8')).toContain('<svg')
    expect(sidecars).toHaveLength(0)

    const [svgUrl, svgInit] = fetchMock.mock.calls[0]!
    expect(String(svgUrl)).toBe('https://api.openai.com/v1/images/generations')
    expect(new Headers(svgInit?.headers).get('content-type')).toContain('application/json')
    const parsedSvgBody = JSON.parse(String(svgInit?.body)) as Record<string, unknown>
    expect(parsedSvgBody).toMatchObject({ model: 'gpt-image-2.6-flare', prompt: 'Minimalist mountain badge', quality: 'xhigh', output_format: 'svg' })
    expect(parsedSvgBody).not.toHaveProperty('response_format')

    const pngFetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      data: [{ b64_json: pngBytes.toString('base64'), output_format: 'png' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const pngOutcome = await runImage(
      { prompt: 'Raster icon', provider: 'openai', quality: 'max', outputFormat: 'png', outputPath: 'out/icon.png' },
      { configSnapshot, fetchImpl: pngFetchMock, onProviderMediaReady: (sidecar) => sidecars.push(sidecar) },
    )
    expect(pngOutcome.status).toBe('completed')
    expect(sidecars).toHaveLength(1)
    expect(sidecars[0]?.mediaType).toBe('image/png')
    const saved = await runImage({ prompt: 'intermediate', delivery: 'file_only', outputPath: 'out/base.png' },
      { configSnapshot, fetchImpl: pngFetchMock, onProviderMediaReady: (sidecar) => sidecars.push(sidecar) })
    expect(saved.status).toBe('completed')
    expect(sidecars).toHaveLength(1)
  })

  it('keeps generation and direct upsampling distinct and refuses unsupported targets before HTTP', async () => {
    const model = 'gemini-nano-banana-3'
    const configSnapshot = baseConfig({ google: { apiKey: 'test' }, openai: { apiKey: 'test' } })
    const scaled = await encodeFixture({ create: { width: 128, height: 128, channels: 4, background: { r: 1, g: 2, b: 3 } } })
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ steps: [{ type: 'model_output',
      content: [{ type: 'image', mime_type: 'image/png', data: scaled.toString('base64') }] }] }))
    const args = { provider: 'google', model, operation: 'upscale', sourceImages: ['reference.png'], imageSize: '4K', outputPath: 'out/up.png' }
    const up = await runImage(args, { configSnapshot, fetchImpl })
    expect(up.status, JSON.stringify(up)).toBe('completed')
    expect(up).toMatchObject({ data: { partial: false, artifact: { generation: { result: { width: 128, height: 128 } } } } })
    const wire = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))
    expect(wire.input.map((b: { type: string }) => b.type)).toEqual(['image'])
    expect(wire.generation_config).toEqual({ image_config: { task: 'upscale' } })
    expect(wire.response_format).toEqual({ type: 'image', image_size: '4K', mime_type: 'image/png' })
    for (const invalid of [{ model: 'gemini-nano-banana-2.1' }, { provider: 'openai' }, { prompt: 'redraw' },
      { aspectRatio: '1:1' }, { imageSize: '8K' }, { imageSize: '1K' }, { sourceImages: [] }]) {
      expect((await runImage({ ...args, ...invalid }, { configSnapshot, fetchImpl })).status).not.toBe('completed')
    }
    const plain = await runImage({ provider: 'google', model, imageSize: '8K', prompt: 'test', outputPath: 'plain.png' }, { configSnapshot, fetchImpl })
    expect(plain.status).toBe('completed')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body)).generation_config?.image_config).toBeUndefined()
  })

  it.each([['4K', 32, 32], ['4K', 64, 64], ['2K', 64, 48]] as const)(
    'flags unchanged, wrong-scale or distorted %s results (%i x %i) without retrying', async (imageSize, width, height) => {
      const bytes = await encodeFixture({ create: { width, height, channels: 4, background: { r: 1, g: 2, b: 3 } } })
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ outputs: [{ type: 'image', data: bytes.toString('base64') }] }))
      const result = await runImage({ provider: 'google', model: 'gemini-nano-banana-3', operation: 'upscale',
        imageSize, sourceImages: ['reference.png'], outputPath: 'up.png' }, { configSnapshot: baseConfig({ google: { apiKey: 'test' } }), fetchImpl })
      expect(result).toMatchObject({ status: 'completed', data: { partial: true, reasonCode: 'image_output_incomplete',
        message: expect.stringContaining('尺寸'), artifact: { generation: { result: { partial: true,
          files: [{ name: 'upscale-0.png', width, height, sizeMismatch: true }] } } } } })
      expect(fetchImpl).toHaveBeenCalledOnce()
    })

  it.each([['4K', 1024, 2049], ['8K', 4096, 512]] as const)(
    'accepts a proportional %s enlargement above the small-source boundary (%i x %i)', async (imageSize, width, height) => {
      const pixels = (factor: number) => encodeFixture({ create: {
        width: width * factor, height: height * factor, channels: 3, background: { r: 1, g: 2, b: 3 },
      } })
      fs.writeFileSync(path.join(workspaceRoot, 'large.png'), await pixels(1))
      const scaled = await pixels(2)
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ output_image: { data: scaled.toString('base64') } }))
      const result = await runImage({ provider: 'google', model: 'gemini-nano-banana-3', operation: 'upscale',
        imageSize, sourceImages: ['large.png'], outputPath: 'large-up.png' }, { configSnapshot: baseConfig({ google: { apiKey: 'test' } }), fetchImpl })
      expect(result).toMatchObject({ status: 'completed', data: { partial: false, artifact: { generation: { result: {
        files: [{ name: 'upscale-0.png', width: width * 2, height: height * 2 }],
      } } } } })
      expect(fetchImpl).toHaveBeenCalledOnce()
    })

  it('keeps mixed output and errors without retrying a paid step or shifting the next input', async () => {
    const keys = ['key-one', 'key-two'].map(id => ({ id, name: id, apiKey: id, enabled: true }))
    const configSnapshot = baseConfig({ google: { apiKeys: keys, keyRotationMode: 'failover' } })
    const scaled = await encodeFixture({ create: { width: 128, height: 128, channels: 4, background: { r: 1, g: 2, b: 3 } } })
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: { code: 429, message: 'key-one' },
      steps: [], outputs: [{ type: 'image', data: 'invalid' }, { type: 'image', data: scaled.toString('base64') }] }, { status: 429 }))
    const result = await runImage({ provider: 'google', model: 'gemini-nano-banana-3', operation: 'upscale', imageSize: '4K',
      sourceImages: ['reference.png', 'markup.png'], outputPath: 'out/multiple.zip' }, { configSnapshot, fetchImpl })
    expect(result).toMatchObject({ status: 'completed', data: { partial: true, expected: 2, files: ['upscale-1.png'],
      artifact: { generation: { result: { upstreamError: true, missing: ['upscale-0.png'],
        files: [{ name: 'upscale-1.png', width: 128, height: 128 }] } } } } })
    expect(JSON.stringify(result)).not.toContain('key-one')
    const zip = unzipSync(fs.readFileSync(path.join(workspaceRoot, 'out/multiple.zip')))
    expect(Object.keys(zip)).toEqual(['upscale-1.png'])
    expect(Buffer.from(zip['upscale-1.png']!)).toEqual(scaled)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('delivers complete or partial layers as a single ordered bundle and preserves the SVG plus preview', async () => {
    const args = { provider: 'google', model: 'gemini-nano-banana-3', prompt: 'sign', outputPath: 'art.zip' }
    const configSnapshot = baseConfig({ google: { apiKey: 'test' } })
    const png = { type: 'image', mime_type: 'image/png', data: pngBytes.toString('base64') }
    const svg = { type: 'image', mime_type: 'image/svg+xml', data: Buffer.from('<svg><g><text>sign</text></g></svg>').toString('base64') }
    const reply = (...items: unknown[]) => Response.json({ steps: items.map(block => ({ type: 'model_output', content: [block] })) })
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(reply(png, png, png))
      .mockResolvedValueOnce(reply(png, png)).mockResolvedValueOnce(reply(png, svg)).mockResolvedValueOnce(reply({ ...png, data: 'invalid' }))
    const layers = { ...args, operation: 'layer_decomposition', layerCount: 3, sourceImages: ['reference.png'] }
    const result = await runImage(layers, { configSnapshot, fetchImpl })
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed', data: { partial: false,
      artifact: { kind: 'file', generation: { parameters: { operation: 'layer_decomposition', deliveredFiles: 3 } } } } })
    const zip = () => unzipSync(fs.readFileSync(path.join(workspaceRoot, 'art.zip')))
    expect(Object.keys(zip())).toEqual(['layer-0.png','layer-1.png','layer-2.png'])
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toMatchObject({ response_format: { mime_type: 'image/png' },
      input: [{ type: 'image' }, { type: 'text', text: expect.stringContaining('exactly 3') }] })
    expect(await runImage(layers, { configSnapshot, fetchImpl })).toMatchObject({ data: { partial: true, expected: 3,
      reasonCode: 'image_output_incomplete', files: ['layer-0.png','layer-1.png'] } })
    expect((await runImage({ ...args, operation: 'svg_layering' }, { configSnapshot, fetchImpl })).status).toBe('completed')
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]?.body)).generation_config.image_config).toEqual({ task: 'svg_layering' })
    expect(Object.keys(zip())).toEqual(['preview.png', 'layers.svg'])
    expect((await runImage(layers, { configSnapshot, fetchImpl })).status).toBe('failed')
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  describe('image format routing and delivery', () => {
    const providers = { google: { apiKey: 'mock-google' }, openai: { apiKey: 'mock-openai' } }
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>')
    const prompt = 'Loop'
    const animation = () => encodeFixture({
      pixels: Buffer.concat([Buffer.alloc(16 * 16 * 3), Buffer.alloc(16 * 16 * 3, 255)]),
      raw: { width: 16, height: 32, channels: 3, pageHeight: 16 },
    }, { format: 'gif', delay: [20, 20] })
    const imageResponse = (bytes: Buffer) => Response.json({ data: [{ b64_json: bytes.toString('base64') }] })

    it('keeps automatic image requests on the chat channel, allowing an explicit cross-channel GIF or SVG', async () => {
      const gif = await animation()
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(imageResponse(gif))
        .mockResolvedValueOnce(imageResponse(svg))
        .mockResolvedValueOnce(Response.json({ steps: [{ content: [{ type: 'image', data: pngBytes.toString('base64') }] }] }))
      const options = { configSnapshot: baseConfig(providers), activeChatProvider: 'google', fetchImpl, onImageGenerationProgress: vi.fn() }
      const outputPath = 'out/loop.GIF'
      expect(await runImage({ prompt, outputPath }, options)).toMatchObject({ reasonCode: 'gemini_output_format_unsupported' })
      expect(await runImage({ prompt, outputFormat: 'svg' }, options)).toMatchObject({ reasonCode: 'gemini_output_format_unsupported' })
      for (const activeChatProvider of ['deepseek', 'openai-codex', 'google-vertex']) {
        expect(await runImage({ prompt }, { ...options, activeChatProvider })).toMatchObject({ status: 'blocked' })
      }
      expect(fetchImpl).not.toHaveBeenCalled()
      const result = await runImage({ prompt, provider: 'openai', outputPath, frameCount: 2, frameDurationMs: 20 }, options)
      expect(result).toMatchObject({ status: 'completed', data: { provider: 'openai', mimeType: 'image/gif' } })
      const delivered = fs.readFileSync(path.join(workspaceRoot, outputPath))
      expect(delivered).toEqual(gif)
      expect(await fixtureMetadata(delivered)).toMatchObject({ format: 'gif', pages: 2 })
      expect(await runImage({ prompt, outputFormat: 'svg', channelId: 'openai' }, options))
        .toMatchObject({ status: 'completed', data: { provider: 'openai', mimeType: 'image/svg+xml' } })
      expect(await runImage({ prompt, outputPath: 'out/normal.png' }, options))
        .toMatchObject({ status: 'completed', data: { provider: 'google', mimeType: 'image/png' } })
      expect(fetchImpl).toHaveBeenCalledTimes(3)
      const bodies = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>)
      expect(bodies[0]).toEqual({ model: 'gpt-image-2.6-flare', prompt, n: 1, output_format: 'gif', frame_count: 2, frame_duration_ms: 20 })
      expect(bodies[1]).toEqual({ model: 'gpt-image-2.6-flare', prompt, n: 1, output_format: 'svg' })
      expect(options.configSnapshot.imageGenerationSettings?.execution).toBe('auto')
    })

    it('routes an animated edit to multipart without streaming or partial frames', async () => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(imageResponse(await animation()))
      const result = await runImage({
        prompt, sourceImages: ['reference.png'], outputFormat: 'gif', frameCount: 16, frameDurationMs: 2000,
      }, { activeChatProvider: 'openai', configSnapshot: baseConfig(providers), fetchImpl, onImageGenerationProgress: vi.fn() })
      expect(result).toMatchObject({ status: 'completed', data: { relativePath: expect.stringMatching(/\.gif$/u), provider: 'openai' } })
      const [url, init] = fetchImpl.mock.calls[0]!
      expect(url).toBe('https://api.openai.com/v1/images/edits')
      const form = init?.body as FormData
      expect(form.get('image')).toBeInstanceOf(Blob)
      expect(form.get('output_format')).toBe('gif')
      expect(form.get('frame_count')).toBe('16')
      expect(form.get('frame_duration_ms')).toBe('2000')
      expect(form.has('stream')).toBe(false)
      expect(form.has('partial_images')).toBe(false)
    })

    it('rejects conflicts, invalid GIF parameters and unsupported fixed routes without submitting or invoking a plugin', async () => {
      const fetchImpl = vi.fn<typeof fetch>()
      const options = { configSnapshot: baseConfig(providers), fetchImpl }
      for (const outputPath of ['test.png', 'test.jpg', 'test.JPEG', 'test.WeBp', 'test.svg']) {
        expect(await runImage({ prompt, outputFormat: 'gif', outputPath }, options))
          .toMatchObject({ reasonCode: 'image_output_format_mismatch' })
      }
      for (const args of [
        { frameCount: 1 }, { frameCount: 17 }, { frameDurationMs: 19 }, { frameDurationMs: 2001 },
        { frameDurationMs: 20.5 }, { frameCount: '2' }, { outputFormat: 'png', frameCount: 2 },
      ]) {
        expect(await runImage({ prompt, outputFormat: 'gif', ...args }, options)).toMatchObject({ reasonCode: 'image_gif_parameters_invalid' })
      }
      const args = { prompt, outputPath: 'frame.gif' }
      for (const fixed of [{ provider: 'google' }, { channelId: 'google' }, { model: 'gemini-nano-banana-3' }]) {
        expect(await runImage({ ...args, ...fixed }, options)).toMatchObject({ reasonCode: 'gemini_output_format_unsupported' })
      }
      expect(await runImage(args, { ...options, sessionPreference: 'google' })).toMatchObject({ reasonCode: 'gemini_output_format_unsupported' })
      expect(await runImage(args, { ...options, sessionPreference: 'off' })).toMatchObject({ status: 'blocked' })
      for (const fixed of [{ channelId: 'plugin:demo:draw' }, { model: 'gpt-image-2.5-flare' }]) {
        expect(await runImage({ ...args, ...fixed }, options)).toMatchObject({ reasonCode: 'image_output_format_unsupported' })
      }
      const restricted = baseConfig({ ...providers, openai: { ...providers.openai, modelPolicy: { manualOnly: ['gpt-image-2.6-flare'] } } })
      expect(await runImage({ prompt, channelId: 'openai', model: 'gpt-image-2.6-flare' },
        { configSnapshot: restricted, fetchImpl })).toMatchObject({ reasonCode: 'manual_only' })
      for (const modelPolicy of [{ manualOnly: ['gpt-image-2.6-flare'] }, { disabled: true }]) {
        const configSnapshot = baseConfig({ ...providers, openai: { ...providers.openai, modelPolicy } })
        expect(await runImage(args, { configSnapshot, fetchImpl })).toMatchObject({ reasonCode: 'gemini_output_format_unsupported' })
      }
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    it('uses the verified endpoint in a mixed credential pool, respects fixed credentials and allows explicit compatible targets', async () => {
      const relay = { id: 'relay', apiKey: 'mock-relay', name: 'Compatible', baseUrl: 'https://relay.example.com/v1' }
      const official = { id: 'direct', apiKey: 'mock-direct', name: 'Official', baseUrl: 'https://api.openai.com/v1' }
      const apiKeys = [relay, official]
      const fetchImpl = vi.fn<typeof fetch>(async () => imageResponse(svg))
      const args = { prompt, outputPath: 'out/design.svg' }
      const mixed = baseConfig({ ...providers, openai: { apiKeys, keyRotationMode: 'failover' } })
      expect(await runImage(args, { configSnapshot: mixed, fetchImpl }))
        .toMatchObject({ status: 'completed', data: { protocol: 'openai_official' } })
      const fixed = baseConfig({ ...providers, openai: { apiKeys: [official, relay], activeApiKeyId: relay.id } })
      expect(await runImage(args, { configSnapshot: fixed, fetchImpl, activeChatProvider: 'google' }))
        .toMatchObject({ reasonCode: 'gemini_output_format_unsupported' })
      expect(await runImage({ ...args, provider: 'openai', model: 'gpt-image-2' }, { configSnapshot: fixed, fetchImpl }))
        .toMatchObject({ status: 'completed', data: { protocol: 'openai_compatible_relay', model: 'gpt-image-2' } })
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(['https://api.openai.com/v1/images/generations', relay.baseUrl + '/images/generations'])
    })

    it('applies exact saved defaults to a pinned local image, respects the size lock and records only effective fields', async ({ onTestFinished }) => {
      const target = { channelId: 'local-art', model: 'studio' }
      const config = baseConfig({ 'local-art': {
        baseUrl: 'http://127.0.0.1:8187/v1', localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'openai',
          generationModels: { studio: { kind: 'image', enabled: true, size: '1024x1024', locked: true, seed: 42 } } },
      } })
      config.imageGenerationSettings = { execution: target.channelId, channelId: target.channelId, openaiModel: target.model,
        parameters: [{ ...target, values: { quality: 'high', seed: 0, size: '512x512', outputFormat: 'jpeg' } }] }
      const service = await import('../../providers/local/generation-service')
      const ready = vi.spyOn(service, 'ensureGenerationService').mockResolvedValue()
      onTestFinished(() => ready.mockRestore())
      const fetchImpl = vi.fn<typeof fetch>(async () => imageResponse(pngBytes))
      const options = { configSnapshot: config, sessionPreference: target.channelId, fetchImpl }
      const result = await runImage({ prompt, outputPath: 'out/a.png', quality: 'medium' }, options)
      expect(result).toMatchObject({ status: 'completed', data: { artifact: { generation: {
        ...target, parameters: { size: '1024x1024', seed: 0, quality: 'medium', outputFormat: 'png' },
        sources: { size: 'local', seed: 'global', quality: 'call', outputFormat: 'call' },
        result: { width: 32, height: 32, mimeType: 'image/png' },
      } } } })
      expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({
        quality: 'medium', seed: 0, size: '1024x1024', output_format: 'png',
      })
      expect(await runImage({ prompt, size: '512x512' }, options)).toMatchObject({ reasonCode: 'image_size_locked' })
      expect(fetchImpl).toHaveBeenCalledOnce()
    })

    it('keeps a pinned local route and does not switch to a cloud generation on format mismatch', async ({ onTestFinished }) => {
      const baseUrl = 'http://127.0.0.1:8187/v1'
      const config = baseConfig({ ...providers, 'local-art': {
        baseUrl, localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'openai',
          generationModels: { studio: { kind: 'image', enabled: true } } },
      } })
      const configSnapshot: AppConfig = {
        ...config,
        imageGenerationSettings: { execution: 'local-art', channelId: 'local-art', openaiModel: 'studio' },
      }
      const service = await import('../../providers/local/generation-service')
      const ready = vi.spyOn(service, 'ensureGenerationService').mockResolvedValue()
      onTestFinished(() => ready.mockRestore())
      const fetchImpl = vi.fn<typeof fetch>(async () => imageResponse(pngBytes))
      expect(await runImage({ prompt, outputFormat: 'gif' }, { configSnapshot, sessionPreference: 'local-art', fetchImpl }))
        .toMatchObject({ reasonCode: 'image_output_format_mismatch' })
      expect(fetchImpl).toHaveBeenCalledOnce()
      expect(fetchImpl.mock.calls[0]?.[0]).toBe(baseUrl + '/images/generations')
      expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ output_format: 'gif', model: 'studio' })
    })

    it('converts a plugin raster to the requested suffix and never submits an unsupported animation', async ({ onTestFinished }) => {
      const provider = await import('../../extensions/extension-modality-provider')
      const submit = vi.spyOn(provider, 'callModalityProvider').mockImplementation(async (_, consume) =>
        consume({}, { path: path.join(workspaceRoot, 'reference.png'), byteLength: pngBytes.byteLength, mimeType: 'image/png' }))
      onTestFinished(() => submit.mockRestore())
      const options = { configSnapshot: baseConfig({}), fetchImpl: vi.fn<typeof fetch>() }
      const channelId = 'plugin:demo:draw'
      const result = await runImage({ prompt, channelId, outputPath: 'out/plugin.WeBp' }, options)
      expect(result).toMatchObject({ status: 'completed', data: { mimeType: 'image/webp', protocol: 'plugin' } })
      expect(await fixtureMetadata(fs.readFileSync(path.join(workspaceRoot, 'out/plugin.WeBp')))).toMatchObject({ format: 'webp' })
      expect(await runImage({ prompt, channelId, outputPath: 'out/plugin.gif' }, options))
        .toMatchObject({ reasonCode: 'image_output_format_unsupported' })
      expect(submit).toHaveBeenCalledOnce()
      expect(options.fetchImpl).not.toHaveBeenCalled()
    })

    it('checks actual output before returning media or overwriting a file and never retries bad bytes', async () => {
      const configSnapshot = baseConfig({ openai: { keyRotationMode: 'failover', apiKeys: [
        { id: 'a', name: 'A', apiKey: 'mock-a' }, { id: 'b', name: 'B', apiKey: 'mock-b' },
      ] } })
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ data: [{ b64_json: pngBytes.toString('base64') }], output_format: 'gif' }))
        .mockResolvedValueOnce(imageResponse(Buffer.from('not an image')))
        .mockResolvedValueOnce(imageResponse(pngBytes))
        .mockResolvedValueOnce(new Response('event: image_generation.completed\ndata: ' + JSON.stringify({
          b64_json: pngBytes.toString('base64'), output_format: 'jpeg',
        }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } }))
      const target = path.join(workspaceRoot, 'original.gif')
      fs.writeFileSync(target, 'original')
      const options = { configSnapshot, fetchImpl, onFileMutationTargetStart: vi.fn() }
      expect(await runImage({ prompt, outputPath: 'original.gif' }, options)).toMatchObject({ reasonCode: 'image_output_format_mismatch' })
      expect(await runImage({ prompt, outputFormat: 'png' }, options)).toMatchObject({ reasonCode: 'image_output_invalid' })
      expect(await runRuntimeImageGeneration({ args: { prompt, outputFormat: 'svg' }, sessionId, referenceMedia: [], configSnapshot, fetchImpl }))
        .toMatchObject({ reasonCode: 'image_output_format_mismatch' })
      expect(await runImage({ prompt, outputPath: 'test.jpg' }, { ...options, onImageGenerationProgress: vi.fn() }))
        .toMatchObject({ reasonCode: 'image_output_format_mismatch' })
      expect(JSON.parse(String(fetchImpl.mock.calls[3]?.[1]?.body))).toMatchObject({ output_format: 'jpeg', stream: true })
      expect(fetchImpl).toHaveBeenCalledTimes(4)
      expect(options.onFileMutationTargetStart).not.toHaveBeenCalled()
      expect(fs.readFileSync(target, 'utf8')).toBe('original')
    })
  })

  it('uses multipart FormData for OpenAI /v1/images/edits, omits input_fidelity on gpt-image-2.6*, forwards markup, and blocks retired gpt-image-1', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      data: [{ b64_json: pngBytes.toString('base64'), output_format: 'png' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const configSnapshot = baseConfig({
      openai: {
        apiKeys: [{ id: 'k1', name: 'Primary', apiKey: 'sk-openai-secret-1', enabled: true }],
        baseUrl: 'https://api.openai.com/v1',
      },
    })

    const v26Edit = await runImage(
      { prompt: 'Replace the highlighted roof with glass', model: 'gpt-image-2.6-sunburst', sourceImages: ['reference.png'], markup: 'markup.png', inputFidelity: 'high', outputPath: 'out/edited-26.png' },
      { configSnapshot, fetchImpl: fetchMock },
    )
    expect(v26Edit.status).toBe('completed')
    const [editUrl, editInit] = fetchMock.mock.calls[0]!
    expect(String(editUrl)).toBe('https://api.openai.com/v1/images/edits')
    expect(editInit?.body).toBeInstanceOf(FormData)
    const v26Form = editInit?.body as FormData
    expect(v26Form.get('model')).toBe('gpt-image-2.6-sunburst')
    expect(v26Form.get('input_fidelity')).toBeNull()
    expect(v26Form.get('markup')).not.toBeNull()

    const v25Edit = await runImage(
      { prompt: 'Keep facial structure intact', model: 'gpt-image-2.5-sunburst', sourceImages: ['reference.png'], inputFidelity: 'high', outputPath: 'out/edited-25.png' },
      { configSnapshot, fetchImpl: fetchMock },
    )
    expect(v25Edit.status).toBe('completed')
    expect((fetchMock.mock.calls[1]![1]?.body as FormData).get('input_fidelity')).toBe('high')

    expect(await runImage(
      { prompt: 'Invalid simultaneous mask and markup', model: 'gpt-image-2.6-sunburst', sourceImages: ['reference.png'], mask: 'mask.png', markup: 'markup.png' },
      { configSnapshot, fetchImpl: fetchMock },
    )).toMatchObject({ status: 'failed', reasonCode: 'image_edit_mask_and_markup_conflict' })

    expect(await runImage(
      { prompt: 'Retired model check', model: 'gpt-image-1' },
      { configSnapshot, fetchImpl: fetchMock },
    )).toMatchObject({ status: 'failed', reasonCode: 'openai_image_model_retired' })
  })

  it('switches Google /v1beta/openai/ channels to native /v1beta/interactions with x-goog-api-key, store:false, minimal thinking_level, and enforces 0.5K rules', async () => {
    const jpegBytes = await encodeFixture(pngBytes, { format: 'jpeg' })
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      id: 'inter_1',
      steps: [{ content: [{ type: 'text', text: 'Rendered neon street scene.' }, { type: 'image', mime_type: 'image/jpeg', data: jpegBytes.toString('base64') }] }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const configSnapshot = baseConfig({
      google: {
        apiKeys: [{ id: 'g1', name: 'Google Key', apiKey: 'AIzaSySecretKeyValue', enabled: true }],
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      },
    })

    expect(await runImage(
      { prompt: 'Tiny preview', provider: 'google', model: 'gemini-nano-banana-2.1', imageSize: '0.5K' },
      { configSnapshot, fetchImpl: fetchMock },
    )).toMatchObject({ status: 'failed', reasonCode: 'gemini_image_size_unsupported' })
    expect(fetchMock).not.toHaveBeenCalled()

    const geminiOutcome = await runImage(
      { prompt: 'Rainy cyberpunk alley with bilingual signage', provider: 'google', sourceImages: ['reference.png'], aspectRatio: '16:9', imageSize: '2K', outputPath: 'out/gemini.png' },
      { configSnapshot, fetchImpl: fetchMock },
    )
    expect(geminiOutcome.status).toBe('completed')
    if (geminiOutcome.status !== 'completed') return
    expect(geminiOutcome.data).toMatchObject({ provider: 'google', protocol: 'google_native', textOutput: 'Rendered neon street scene.', mimeType: 'image/png' })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(await fixtureMetadata(fs.readFileSync(path.join(workspaceRoot, 'out/gemini.png')))).toMatchObject({ format: 'png', width: 32, height: 32 })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
    const headers = new Headers(init?.headers)
    expect(headers.get('x-goog-api-key')).toBe('AIzaSySecretKeyValue')
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('api-revision')).toBe('2026-05-20')
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    expect(body).toMatchObject({ model: 'gemini-nano-banana-3', store: false, response_format: { type: 'image', aspect_ratio: '16:9', image_size: '2K' } })
    expect((body.response_format as Record<string, unknown>).mime_type).toBeUndefined()
    expect(body).not.toHaveProperty('generation_config')

    const lastBody = () => JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>

    expect((await runImage({ prompt: 'High-detail botanical print', provider: 'google', thinkingLevel: 'medium', outputPath: 'out/gemini-medium.png' }, { configSnapshot, fetchImpl: fetchMock })).status).toBe('completed')
    expect(lastBody().generation_config).toEqual({ thinking_level: 'medium' })

    expect((await runImage({ prompt: 'Thumbnail preview', model: 'gemini-3.1-flash-image', imageSize: '0.5K', outputPath: 'out/flash-halfk.png' }, { configSnapshot, fetchImpl: fetchMock })).status).toBe('completed')
    expect(lastBody().response_format).toEqual({ type: 'image', image_size: '512' })

    expect(await runImage({ prompt: 'Panoramic banner', model: 'gemini-3-pro-image', aspectRatio: '1:4' }, { configSnapshot, fetchImpl: fetchMock }))
      .toMatchObject({ status: 'failed', reasonCode: 'gemini_aspect_ratio_unsupported' })

    expect((await runImage({ prompt: 'Editorial layout', model: 'gemini-3-pro-image', aspectRatio: '16:9', thinkingLevel: 'high', outputPath: 'out/pro-standard.png' }, { configSnapshot, fetchImpl: fetchMock })).status).toBe('completed')
    expect(lastBody()).not.toHaveProperty('generation_config')

    expect((await runImage({ prompt: 'Fast icon batch', model: 'gemini-3.1-flash-lite-image', aspectRatio: '1:4', thinkingLevel: 'medium', outputPath: 'out/lite-clamped.png' }, { configSnapshot, fetchImpl: fetchMock })).status).toBe('completed')
    expect(lastBody().generation_config).toEqual({ thinking_level: 'high' })
  })

  it('downgrades pure OpenAI-compatible relays to /images/generations, rejects edits on relays, fails over across pooled keys, and redacts secrets', async () => {
    const relayConfig = baseConfig({
      google: {
        keyRotationMode: 'failover',
        apiKeys: [
          { id: 'r1', name: 'Key 1', apiKey: 'sk-relay-secret-one', enabled: true },
          { id: 'r2', name: 'Key 2', apiKey: 'sk-relay-secret-two', enabled: true },
        ],
        baseUrl: 'https://relay.example.com/v1',
      },
    })

    expect(await runImage(
      { prompt: 'Edit image through relay', provider: 'google', sourceImages: ['reference.png'] },
      { configSnapshot: relayConfig, fetchImpl: vi.fn<typeof fetch>() },
    )).toMatchObject({ status: 'blocked', reasonCode: 'image_edit_not_supported_by_relay' })

    let callIndex = 0
    const failoverFetch = vi.fn<typeof fetch>(async () => {
      callIndex += 1
      if (callIndex === 1) return new Response(JSON.stringify({ error: { message: 'Rate limit for sk-relay-secret-one' } }), { status: 429 })
      return new Response(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64') }] }), { status: 200 })
    })

    const relayGen = await runImage(
      { prompt: 'Sunset over snowy peaks', provider: 'google', outputPath: 'out/relay.png' },
      { configSnapshot: relayConfig, fetchImpl: failoverFetch },
    )
    expect(relayGen.status).toBe('completed')
    expect(failoverFetch).toHaveBeenCalledTimes(2)
    expect(String(failoverFetch.mock.calls[0]![0])).toBe('https://relay.example.com/v1/images/generations')
    expect(new Headers(failoverFetch.mock.calls[0]![1]?.headers).get('authorization')).toMatch(/^Bearer sk-relay-secret-/)

    const errorFetch = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ error: { message: 'Upstream rejected token sk-relay-secret-one and sk-relay-secret-two' } }),
      { status: 500 },
    ))
    const redactedFailure = await runImage({ prompt: 'Trigger 500', provider: 'google' }, { configSnapshot: relayConfig, fetchImpl: errorFetch })
    expect(redactedFailure.status).toBe('failed')
    if (redactedFailure.status === 'completed') return
    expect(redactedFailure.message).not.toContain('sk-relay-secret-one')
    expect(redactedFailure.message).not.toContain('sk-relay-secret-two')
    expect(redactedFailure.message).toContain('[REDACTED]')
  })

  it.each([
    ['json', 1], ['sse', 2], ['partial-then-error', 1], ['gemini-failed', 2], ['gemini-failed-with-output', 1],
  ] as const)('retains upstream cause and only rotates before image output (%s)', async (mode, attempts) => {
    const provider = mode.startsWith('gemini-') ? 'google' : 'openai'
    const keys = ['key-one', 'key-two'].map(id => ({ id, name: id, apiKey: id, enabled: true }))
    const configSnapshot = baseConfig({ [provider]: { apiKeys: keys, keyRotationMode: 'failover' } })
    const fetchImpl = vi.fn(async () => {
      const error = { code: 'rate_limit_exceeded', message: 'Detailed rejection for key-one' }
      if (mode === 'json') return Response.json([{ padding: 'x'.repeat(701), error }], { status: 400 })
      if (provider === 'google') {
        return Response.json({
          status: 'failed',
          error,
          steps: mode === 'gemini-failed-with-output'
            ? [{ type: 'model_output', content: [{ type: 'image', data: pngBytes.toString('base64') }] }]
            : [],
        })
      }
      const partial = mode === 'partial-then-error'
        ? 'data: ' + JSON.stringify({ type: 'image_generation.partial_image', b64_json: pngBytes.toString('base64') }) + '\n\n'
        : ''
      return new Response(partial + 'event: error\ndata: ' + JSON.stringify({ error }) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const result = await runImage({ prompt: 'fixture', provider }, { configSnapshot, fetchImpl, onImageGenerationProgress: vi.fn() })
    const message = expect.stringContaining('Detailed rejection for [REDACTED]')
    if (mode === 'gemini-failed-with-output') {
      expect(result).toMatchObject({ status: 'completed', data: { message, partial: true, reasonCode: 'image_output_incomplete',
        artifact: { generation: { result: { partial: true, upstreamError: true } } } } })
      if (result.status !== 'completed') throw new Error(result.status)
      expect(fs.readFileSync(result.data.artifact.path)).toEqual(pngBytes)
      expect(JSON.stringify(result)).not.toContain('key-one')
    } else expect(result).toMatchObject({ status: 'failed', message })
    expect(fetchImpl).toHaveBeenCalledTimes(attempts)
  })

  it.each(['http', 'stream'])('keeps OpenAI final bytes alongside a %s error without credential failover', async mode => {
    const keys = ['key-one', 'key-two'].map(id => ({ id, name: id, apiKey: id, enabled: true }))
    const configSnapshot = baseConfig({ openai: { apiKeys: keys, keyRotationMode: 'failover' } })
    const error = { code: 'rate_limit_exceeded', message: 'key-one' }
    const image = { b64_json: pngBytes.toString('base64') }
    const fetchImpl = vi.fn(async () => mode === 'http'
      ? Response.json({ data: [image], error }, { status: 429 })
      : new Response('data: ' + JSON.stringify({ type: 'image_generation.completed', ...image }) + '\n\n'
        + 'event: error\ndata: ' + JSON.stringify({ error }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    const result = await runImage({ prompt: 'test', provider: 'openai', outputPath: 'out/final.png' },
      { configSnapshot, fetchImpl, onImageGenerationProgress: vi.fn() })
    expect(result).toMatchObject({ status: 'completed', data: { partial: true, reasonCode: 'image_output_incomplete' } })
    expect(JSON.stringify(result)).not.toContain('key-one')
    expect(fs.readFileSync(path.join(workspaceRoot, 'out/final.png'))).toEqual(pngBytes)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('streams OpenAI SSE partial_images on official raster generations', async () => {
    const partialFrame0 = await encodeFixture({ create: { width: 16, height: 16, channels: 4, background: { r: 80, g: 120, b: 180, alpha: 1 } } })
    const partialFrame1 = await encodeFixture({ create: { width: 24, height: 24, channels: 4, background: { r: 60, g: 140, b: 210, alpha: 1 } } })
    const ssePayload = [
      `event: image_generation.partial_image\ndata: ${JSON.stringify({ type: 'image_generation.partial_image', partial_image_index: 0, b64_json: partialFrame0.toString('base64'), output_format: 'png' })}`,
      `event: image_generation.partial_image\ndata: ${JSON.stringify({ type: 'image_generation.partial_image', partial_image_index: 1, b64_json: partialFrame1.toString('base64'), output_format: 'png' })}`,
      `event: image_generation.completed\ndata: ${JSON.stringify({ type: 'image_generation.completed', b64_json: pngBytes.toString('base64'), output_format: 'png', revised_prompt: 'Refined misty mountain sunrise' })}`,
      '',
    ].join('\n\n')

    const encoder = new TextEncoder()
    const sseFetch = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const half = Math.floor(ssePayload.length / 2)
          controller.enqueue(encoder.encode(ssePayload.slice(0, half)))
          controller.enqueue(encoder.encode(ssePayload.slice(half)))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
    })

    const progressEvents: ImageGenerationToolProgress[] = []
    const officialConfig = baseConfig({
      openai: {
        apiKeys: [{ id: 'k1', name: 'Primary', apiKey: 'sk-openai-stream-secret', enabled: true }],
        baseUrl: 'https://api.openai.com/v1',
      },
    })

    const streamedOutcome = await runImage(
      { prompt: 'Misty mountain sunrise', provider: 'openai', outputFormat: 'png', outputPath: 'out/streamed.png' },
      { configSnapshot: officialConfig, fetchImpl: sseFetch, onImageGenerationProgress: (progress) => progressEvents.push(progress) },
    )
    expect(streamedOutcome.status).toBe('completed')
    if (streamedOutcome.status !== 'completed') return
    expect(streamedOutcome.data.revisedPrompt).toBe('Refined misty mountain sunrise')
    expect(fs.existsSync(path.join(workspaceRoot, 'out/streamed.png'))).toBe(true)

    const [, reqInit] = sseFetch.mock.calls[0]!
    expect(new Headers(reqInit?.headers).get('accept')).toContain('text/event-stream')
    expect(JSON.parse(String(reqInit?.body))).toMatchObject({ model: 'gpt-image-2.6-flare', stream: true, partial_images: 2 })
    expect(progressEvents.map((p) => p.phase)).toEqual(['generating', 'partial_image', 'partial_image', 'saving'])
    expect(progressEvents[1]).toMatchObject({ kind: 'image_generation', phase: 'partial_image', partialImageIndex: 0, totalPartialImages: 2 })
    expect(progressEvents[1]?.previewDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(progressEvents[2]?.partialImageIndex).toBe(1)
  })

  it('routes omitted-outputPath images to Default Workspace in Git repos and read-only sandboxes while keeping writable non-Git folders local and supporting cross-turn sourceImages readback', async () => {
    const localSpaceRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(artifactRoot, 'local-space-')))
    const configWithLocalSpace = {
      ...baseConfig({
        openai: {
          apiKeys: [{ id: 'k1', name: 'Primary', apiKey: 'sk-openai-dual-track', enabled: true }],
          baseUrl: 'https://api.openai.com/v1',
        },
      }),
      localSpace: { rootPath: localSpaceRoot },
    } as unknown as AppConfig
    const okFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      data: [{ b64_json: pngBytes.toString('base64') }], output_format: 'png',
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    const nonGitWorkspaceRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-img-nongit-')))
    const nonGitDeps = { loadWorkspaces: () => [{ id: 'nongit-ws', name: 'Creative WS', path: nonGitWorkspaceRoot, branch: '', sessionId }] }
    const nonGitContext = issueMainOwnedWorkspaceContext(nonGitDeps, {
      workspaceId: 'nongit-ws', folderPath: nonGitWorkspaceRoot, accessMode: 'workspace-write', sessionId, actor: 'user', persistence: 'runtime',
    })
    const nonGitAuthority = createMainOwnedWorkspaceFilesystemAuthorityPort(nonGitDeps)
    try {
      const nonGitOutcome = await runImage(
        { prompt: 'Creative novel character concept' },
        { executionContext: nonGitContext, filesystemAuthority: nonGitAuthority, configSnapshot: configWithLocalSpace, fetchImpl: okFetch },
      )
      expect(nonGitOutcome.status).toBe('completed')
      if (nonGitOutcome.status !== 'completed') return
      expect(nonGitOutcome.data.artifact.workspacePath).toBe(nonGitWorkspaceRoot)
      expect(fs.existsSync(nonGitOutcome.data.artifact.path)).toBe(true)
    } finally {
      releaseMainWorkspaceToolExecutionContext(nonGitContext)
      fs.rmSync(nonGitWorkspaceRoot, { recursive: true, force: true })
    }

    const gitWorkspaceRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(artifactRoot, 'git-ws-')))
    fs.mkdirSync(path.join(gitWorkspaceRoot, '.git'))
    const gitDeps = { loadWorkspaces: () => [{ id: 'git-ws', name: 'Git WS', path: gitWorkspaceRoot, branch: 'main', sessionId }] }
    const gitContext = issueMainOwnedWorkspaceContext(gitDeps, {
      workspaceId: 'git-ws', folderPath: gitWorkspaceRoot, accessMode: 'workspace-write', sessionId, actor: 'user', persistence: 'runtime',
    })
    const gitAuthority = createMainOwnedWorkspaceFilesystemAuthorityPort(gitDeps)
    const mutationSpy = vi.fn()
    try {
      const gitOutcome = await runImage(
        { prompt: 'Architecture diagram concept art' },
        { executionContext: gitContext, filesystemAuthority: gitAuthority, configSnapshot: configWithLocalSpace, fetchImpl: okFetch, onFileMutationTargetStart: mutationSpy },
      )
      expect(gitOutcome.status).toBe('completed')
      if (gitOutcome.status !== 'completed') return
      expect(fs.existsSync(path.join(gitWorkspaceRoot, 'generated-images'))).toBe(false)
      expect(mutationSpy).not.toHaveBeenCalled()
      expect(gitOutcome.data.artifact.workspacePath).toContain(path.join('Workspaces', 'Default'))
      expect(fs.existsSync(gitOutcome.data.artifact.path)).toBe(true)

      const readOnlyContext = issueMainOwnedWorkspaceContext(gitDeps, {
        workspaceId: 'git-ws', folderPath: gitWorkspaceRoot, accessMode: 'read-only', sessionId, actor: 'user', persistence: 'runtime',
      })
      try {
        const blockedExplicit = await runImage(
          { prompt: 'Attempt repo write', outputPath: 'public/hero.png' },
          { executionContext: readOnlyContext, filesystemAuthority: gitAuthority, readOnlySandbox: true, configSnapshot: configWithLocalSpace, fetchImpl: okFetch },
        )
        expect(blockedExplicit).toMatchObject({ status: 'blocked', reasonCode: 'image_generation_read_only_sandbox' })

        const crossTurnReadOnlyEdit = await runImage(
          { prompt: 'Refine lighting on the previous generated image', sourceImages: [gitOutcome.data.relativePath!] },
          { executionContext: readOnlyContext, filesystemAuthority: gitAuthority, readOnlySandbox: true, configSnapshot: configWithLocalSpace, fetchImpl: okFetch },
        )
        expect(crossTurnReadOnlyEdit.status).toBe('completed')
        expect(fs.existsSync(path.join(gitWorkspaceRoot, 'generated-images'))).toBe(false)
      } finally {
        releaseMainWorkspaceToolExecutionContext(readOnlyContext)
      }
    } finally {
      releaseMainWorkspaceToolExecutionContext(gitContext)
      fs.rmSync(gitWorkspaceRoot, { recursive: true, force: true })
      fs.rmSync(localSpaceRoot, { recursive: true, force: true })
    }
  })

  it('isolates per-credential baseUrl, rejects google-vertex relay misrouting, validates per-model Gemini image sizes/prefixes/status, and sends jpeg mime_type only for jpeg output', async () => {
    const requestedBodies: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      requestedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      if (String(input).includes('incomplete-status')) {
        return new Response(JSON.stringify({ status: 'budget_exceeded', steps: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: pngBytes.toString('base64') }] }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })

    const vertexOnlyConfig: AppConfig = {
      activeMode: 'api',
      providers: {
        'google-vertex': {
          baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs-proj/locations/global/endpoints/openapi',
          apiKeys: [{ id: 'v1', name: 'Vertex SA', apiKey: '{"type":"service_account"}', enabled: true }],
        },
      },
      imageGenerationSettings: { execution: 'openai', channelId: 'google-vertex' },
    }
    expect(await runImage({ prompt: 'A red apple' }, { configSnapshot: vertexOnlyConfig, fetchImpl: fetchMock }))
      .toMatchObject({ status: 'blocked', reasonCode: 'image_generation_provider_unconfigured' })
    expect(fetchMock).not.toHaveBeenCalled()

    const studioConfig: AppConfig = {
      activeMode: 'api',
      providers: {
        google: {
          apiKeys: [
            { id: 'bad-route', name: 'Corrupt', apiKey: 'AIza-bad', enabled: true, baseUrl: UNREADABLE_PROVIDER_ROUTE_ENDPOINT },
            { id: 'good-official', name: 'Official', apiKey: 'AIza-good', enabled: true },
          ],
          keyRotationMode: 'failover',
        },
      },
    }
    const lite2k = await runImage({ prompt: 'Logo', model: 'gemini-3.1-flash-lite-image', imageSize: '2K' }, { configSnapshot: studioConfig, fetchImpl: fetchMock })
    expect(lite2k).toMatchObject({ status: 'failed', reasonCode: 'gemini_image_size_unsupported', message: expect.stringContaining("'1K'") })

    expect(await runImage({ prompt: 'Panorama', model: 'gemini-2.5-flash-image', aspectRatio: '1:4' }, { configSnapshot: studioConfig, fetchImpl: fetchMock }))
      .toMatchObject({ status: 'failed', reasonCode: 'gemini_aspect_ratio_unsupported' })

    const jpegOutcome = await runImage(
      { prompt: 'Sunset', model: 'publishers/google/models/gemini-nano-banana-2.1', outputFormat: 'jpeg', outputPath: 'out/sunset.jpg' },
      { configSnapshot: studioConfig, fetchImpl: fetchMock },
    )
    expect(jpegOutcome.status).toBe('completed')
    expect(requestedBodies[0]).toMatchObject({ model: 'gemini-nano-banana-2.1', response_format: { type: 'image', mime_type: 'image/jpeg' } })

    const budgetFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ status: 'budget_exceeded', steps: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    expect(await runImage({ prompt: 'Complex scene', model: 'gemini-nano-banana-2.1' }, { configSnapshot: studioConfig, fetchImpl: budgetFetch }))
      .toMatchObject({ status: 'failed', message: expect.stringContaining('budget_exceeded') })
  })

  it('decouples auto mode from stale persisted fixed models, supports Nano Banana 3 8K + transparent background, and detects OpenAI official auto routing', async () => {
    const requestedBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      requestedBodies.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      if (url.includes('/v1beta/interactions')) {
        return new Response(JSON.stringify({
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: pngBytes.toString('base64') }] }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64'), output_format: 'png' }] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    })

    const staleAutoConfig = {
      providers: {
        google: { apiKeys: [{ id: 'g1', name: 'Google', apiKey: 'AIza-nb3-test', enabled: true }], baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
        openai: { apiKeys: [{ id: 'o1', name: 'OpenAI', apiKey: 'sk-openai-test', enabled: true }], baseUrl: 'https://api.openai.com/v1' },
      },
      imageGenerationSettings: { execution: 'auto', googleModel: 'gemini-2.5-flash-image', openaiModel: 'gpt-image-2.6-sunburst' },
    } as unknown as AppConfig

    expect(await runImage(
      { prompt: 'Cutout glass icon', imageSize: '8K', background: 'transparent', outputFormat: 'jpeg', thinkingLevel: 'low', outputPath: 'out/nb3-8k.png' },
      { activeChatProvider: 'google', configSnapshot: staleAutoConfig, fetchImpl: fetchMock },
    )).toMatchObject({ status: 'failed', reasonCode: 'image_output_format_mismatch' })

    expect((await runImage(
      { prompt: 'Cutout glass icon', imageSize: '8K', background: 'transparent', thinkingLevel: 'low', outputPath: 'out/nb3-8k.png' },
      { activeChatProvider: 'google', configSnapshot: staleAutoConfig, fetchImpl: fetchMock },
    )).status).toBe('completed')
    expect(requestedBodies[0]?.body).toMatchObject({
      model: 'gemini-nano-banana-3',
      response_format: { type: 'image', image_size: '8K', background: 'transparent' },
      generation_config: { thinking_level: 'minimal' },
    })
    expect((requestedBodies[0]?.body.response_format as Record<string, unknown>).mime_type).toBeUndefined()

    expect((await runImage(
      { prompt: 'Quick sketch', outputPath: 'out/openai-auto.png' },
      { activeChatProvider: 'openai', configSnapshot: staleAutoConfig, fetchImpl: fetchMock },
    )).status).toBe('completed')
    expect(requestedBodies[1]?.body).toMatchObject({ model: 'gpt-image-2.6-flare' })

    const explicitGoogleConfig = {
      ...staleAutoConfig,
      imageGenerationSettings: { execution: 'google', googleModel: 'gemini-nano-banana-2.1', openaiModel: 'gpt-image-2.6-sunburst' },
    } as unknown as AppConfig
    expect((await runImage({ prompt: 'Keep banana 2.1 look', outputPath: 'out/pinned-nb21.png' }, { configSnapshot: explicitGoogleConfig, fetchImpl: fetchMock })).status).toBe('completed')
    expect(requestedBodies[2]?.body).toMatchObject({ model: 'gemini-nano-banana-2.1' })

    const explicitOpenAiConfig = {
      ...staleAutoConfig,
      imageGenerationSettings: { execution: 'openai', googleModel: 'gemini-nano-banana-2.1', openaiModel: 'gpt-image-2.6-sunburst' },
    } as unknown as AppConfig
    expect((await runImage({ prompt: 'Pinned sunburst', outputPath: 'out/pinned-sunburst.png' }, { configSnapshot: explicitOpenAiConfig, fetchImpl: fetchMock })).status).toBe('completed')
    expect(requestedBodies[3]?.body).toMatchObject({ model: 'gpt-image-2.6-sunburst' })

    expect(isOpenAIAutoImageRoutingActive({ configSnapshot: staleAutoConfig, activeChatProvider: 'openai' })).toBe(true)
    expect(isOpenAIAutoImageRoutingActive({ configSnapshot: staleAutoConfig, activeChatProvider: 'google' })).toBe(false)
    expect(isOpenAIAutoImageRoutingActive({ configSnapshot: explicitOpenAiConfig, activeChatProvider: 'openai' })).toBe(false)
    expect(isOpenAIAutoImageRoutingActive({
      configSnapshot: {
        providers: { openai: { apiKeys: [{ id: 'o1', name: 'Relay', apiKey: 'sk-relay', enabled: true }], baseUrl: 'https://relay.example.com/v1' } },
        imageGenerationSettings: { execution: 'auto' },
      } as unknown as AppConfig,
      activeChatProvider: 'openai',
    })).toBe(false)
  })
})
