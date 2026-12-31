// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readLocalMediaOperation, type ComfyWorkflow, type LocalMediaOperation } from '@shared/contracts/localMedia'
import type { AppConfig } from '../config/config-store'
import { storedLocalRuntime } from '../providers/local/runtime-options'
import * as service from '../providers/local/generation-service'
import { requestComfyMedia } from './comfy-workflow'
import { runRuntimeImageGeneration } from './image-generation/runtime-image-generation-service'
import { resolveVideoRoute, withGeneratedVideo } from './video-generation/runtime-video-generation-service'
import { requestCompatibleMedia, requestVideo } from './video-generation/video-transport'
import type { VideoLifecycle } from './video-generation/video-lifecycle'
import type { VideoRequest } from './video-generation/video-request'

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({ app: { getPath: () => path.resolve('.tmp/test-artifacts/local-media-protocols') } }).electronMock)

const channelId = 'local-workflows'
const model = 'studio'
const root = 'http://127.0.0.1:8188'
const prompt = '玻璃灯 "test"'
const id = 'job-123'
const png = path.resolve('src/assets/brand/hongbaoshu-mark.png')
const mp4 = () => new Response('0000ftypisom', { headers: { 'content-type': 'video/mp4' } })
const accepted = () => Response.json({ prompt_id: id, number: 1 })
const missing = () => Response.json({ queue_pending: [], queue_running: [] })
function complete(filename = 'movie.mp4', node = '15', subfolder = '') {
  return Response.json({ [id]: {
    status: { status_str: 'success', completed: true },
    outputs: { [node]: { images: [{ type: 'output', filename, subfolder, ...(node === '15' && { metadata: { kind: 'video', duration: 5 } }) }] } },
  } })
}
function workflow(kind: 'image' | 'video'): ComfyWorkflow {
  const image = kind === 'image'
  const node = image ? '9' : '15'
  return {
    protocol: 'comfyui', version: 'v1',
    graph: {
      '4': { class_type: 'TextEncoder', inputs: { prompt: 'default' } },
      '5': { class_type: 'Latent', inputs: { width: 768, height: 768, seed: 3, fps: 24 } },
      [node]: { class_type: image ? 'SaveImage' : 'SaveVideo', inputs: { media: ['5', 0] } },
    },
    bindings: { prompt: ['4', 'prompt'], width: ['5', 'width'], height: ['5', 'height'], seed: ['5', 'seed'], fps: ['5', 'fps'] },
    output: { node },
  }
}

function editWorkflow(names: string[]): ComfyWorkflow {
  const edit = workflow('image')
  edit.files = {}
  for (const name of names) {
    edit.graph[name] = { class_type: name === 'mask' ? 'LoadImageMask' : 'LoadImage', inputs: { image: 'old.png' } }
    edit.files[name] = [name, 'image']
  }
  return edit
}

function setup(kind: 'image' | 'image-edit' | 'video', media: LocalMediaOperation = workflow(kind === 'video' ? 'video' : 'image'), baseUrl = root) {
  const settings = { engine: 'generation', generationProtocol: 'openai', startup: 'connect',
    generationModels: { [model]: { enabled: true, kind, media } } }
  const runtime = storedLocalRuntime(settings, baseUrl)
  expect(runtime).toEqual({ localRuntime: settings })
  const config: AppConfig = { activeMode: 'api', providers: { [channelId]: { baseUrl, ...runtime } } }
  const controller = new AbortController()
  const signal = controller.signal
  const fetchImpl = vi.fn<typeof fetch>()
  const lifecycle = {
    submitting: vi.fn(), accepted: vi.fn(), progress: vi.fn(), settled: vi.fn(), authorizeSubmission: vi.fn(async () => {}),
  } satisfies VideoLifecycle
  const input: VideoRequest = { channelId, params: { model, prompt }, files: {}, signal, config, fetchImpl, lifecycle }
  function resume(other = config) {
    const [upstream, identity] = lifecycle.accepted.mock.calls[0]!
    return requestVideo({ ...input, config: other, params: { model }, lifecycle: { ...lifecycle, resume: { id: upstream, identity } } })
  }
  const image = (options = {}) => runRuntimeImageGeneration({
    sessionId: 'local-workflow-test', args: { channelId, model, prompt, ...options }, referenceMedia: [],
    configSnapshot: config, signal, fetchImpl,
  })
  return { fetchImpl, controller, input, lifecycle, resume, config, image }
}

beforeEach(() => { vi.spyOn(service, 'ensureGenerationService').mockResolvedValue() })
afterEach(() => { vi.restoreAllMocks() })

describe('ComfyUI shared local workflow', () => {
  it.each([1, 2])('binds %d approved image references in source order with server filenames, preserving the saved graph', async count => {
    const references = Array.from({ length: count }, (_, index) => ({
      bytes: Buffer.from('input-' + index), mimeType: 'image/png', relativePath: 'private/ref.png', fileName: 'private.png',
    }))
    const graph = editWorkflow(references.map((_, index) => 'reference' + index))
    const { input, fetchImpl, config } = setup('image-edit', graph)
    for (let i = 0; i < count; i++) fetchImpl.mockResolvedValueOnce(Response.json({ name: 'ref (' + i + ').png', type: 'input', subfolder: 'task/photos' }))
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(complete('result.png', '9'))
      .mockResolvedValueOnce(new Response(new Uint8Array(readFileSync(png))))
    const result = await runRuntimeImageGeneration({ sessionId: 'edit', args: { channelId, model, prompt }, referenceMedia: references,
      configSnapshot: config, signal: input.signal, fetchImpl })
    expect(result).toMatchObject({ status: 'media', generated: { mimeType: 'image/png' } })
    const body = JSON.parse(String(fetchImpl.mock.calls[count]![1]!.body))
    for (let i = 0; i < count; i++) {
      const [target, init] = fetchImpl.mock.calls[i]!
      expect(target).toBe(root + '/upload/image')
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' })
      expect(new Headers(init?.headers).has('content-type')).toBe(false)
      const form = init!.body as FormData
      const file = form.get('image') as File
      expect(await file.text()).toBe('input-' + i)
      expect(file.name).not.toContain('private')
      expect(form.get('type')).toBe('input')
      expect(form.has('overwrite')).toBe(false)
      expect(body.prompt['reference' + i].inputs.image).toBe('task/photos/ref (' + i + ').png')
    }
    expect(config.providers[channelId]!.localRuntime!.generationModels![model]!.media).toEqual(graph)
  })

  it('rejects incomplete or duplicate file bindings and file slots declared for incompatible operations', () => {
    const graph = editWorkflow(['reference0'])
    for (const invalid of [
      editWorkflow([]), editWorkflow(['mask']), editWorkflow(['reference1']), editWorkflow(['reference0', 'mask', 'markup']),
      { ...graph, files: { reference0: ['4', 'prompt'] } },
      { ...graph, files: { reference0: ['9', 'media'] } },
      { ...graph, files: { reference0: ['reference0', 'image'], mask: ['reference0', 'image'] } },
    ]) expect(() => readLocalMediaOperation(invalid, 'image-edit')).toThrow('local_model_options_invalid')
    expect(() => readLocalMediaOperation(graph, 'image')).toThrow()
    expect(() => readLocalMediaOperation(graph, 'audio')).toThrow()
    expect(readLocalMediaOperation(graph, 'image-edit')).toEqual(graph)
  })

  it('retains saved conditioning text when a 3D workflow is invoked with an image alone', async () => {
    const raw = editWorkflow(['sourceImage'])
    raw.graph['9']!.class_type = 'SaveGLB'
    const workflow = readLocalMediaOperation(raw, 'model3d')
    if (workflow.protocol !== 'comfyui') throw new Error('unexpected protocol')
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ name: 'mesh.png', type: 'input' }))
      .mockResolvedValueOnce(accepted()).mockResolvedValueOnce(Response.json({ [id]: {
        status: { status_str: 'success', completed: true }, outputs: { 9: { '3d': [{ filename: 'mesh.glb', type: 'output' }] } },
      } })).mockResolvedValueOnce(new Response('glTF', { headers: { 'content-type': 'application/octet-stream' } }))
    const result = await requestComfyMedia({ workflow, kind: 'model3d', baseUrl: root, apiKey: '', send, signal: new AbortController().signal,
      params: { model }, files: { sourceImage: png }, async beforeSubmit() {}, accepted: vi.fn() })
    expect(result.filename).toBe('mesh.glb')
    expect(JSON.parse(String(send.mock.calls[1]![1]!.body)).prompt).toMatchObject({
      4: { inputs: { prompt: 'default' } }, sourceImage: { inputs: { image: 'mesh.png' } },
    })
  })

  it('checks authorization before upload and between every upload, and never journals an unsubmitted graph', async () => {
    const workflow = editWorkflow(['reference0', 'mask'])
    const send = vi.fn<typeof fetch>()
    const check = vi.fn<() => void>()
    const beforeSubmit = vi.fn(async () => check)
    const files = { reference0: png, mask: png }
    const input = { workflow, kind: 'image' as const, baseUrl: root, apiKey: 'test', send, signal: new AbortController().signal,
      params: { prompt }, files, beforeSubmit, beforePrompt: vi.fn(), accepted: vi.fn() }
    await expect(requestComfyMedia({ ...input, files: { reference0: png } })).rejects.toMatchObject({ state: 'invalid' })
    await expect(requestComfyMedia({ ...input, params: { prompt, mask: 'untrusted.png' } })).rejects.toMatchObject({ state: 'invalid' })
    expect(beforeSubmit).not.toHaveBeenCalled()
    beforeSubmit.mockRejectedValueOnce(new Error('denied'))
    await expect(requestComfyMedia(input)).rejects.toThrow('denied')
    expect(beforeSubmit).toHaveBeenCalledWith(root + '/upload/image')
    expect(send).not.toHaveBeenCalled()
    send.mockResolvedValueOnce(Response.json({ name: 'first.png', type: 'input' }))
    check.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('revoked') })
    await expect(requestComfyMedia(input)).rejects.toThrow('revoked')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![1]!.headers).toEqual({ Authorization: 'Bearer test' })
    expect(input.beforePrompt).not.toHaveBeenCalled()
    expect(input.accepted).not.toHaveBeenCalled()
  })

  it.each([
    Response.json({ name: 'bad.png', type: 'output' }), Response.json({ name: '../bad.png', type: 'input' }),
    Response.json({ name: 'bad.png', type: 'input', subfolder: 'good\\..\\bad' }), new Response('', { status: 503 }),
  ])('does not submit, switch keys or echo server data after a failed upload or unsafe receipt (%#)', async reply => {
    const { fetchImpl, config } = setup('image-edit', editWorkflow(['reference0']))
    fetchImpl.mockResolvedValueOnce(reply)
    const result = await runRuntimeImageGeneration({ sessionId: 'edit', args: { channelId, model, prompt }, configSnapshot: config, fetchImpl,
      referenceMedia: [{ bytes: readFileSync(png), mimeType: 'image/png', relativePath: 'private', fileName: 'photo.png' }] })
    expect(result).toMatchObject({ status: 'failed', reasonCode: 'image_workflow_failed' })
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls[0]![0]).toBe(root + '/upload/image')
    expect(JSON.stringify(result)).not.toContain('bad.png')
  })

  it('routes text to the named image output and never expands the prompt into graph structure', async () => {
    const graph = workflow('image')
    const { fetchImpl, image, config } = setup('image', graph, root + '/comfy/')
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(complete('result #1.png', '9', 'folder'))
      .mockResolvedValueOnce(new Response(new Uint8Array(readFileSync(png)), { headers: { 'content-type': 'image/png' } }))
    const result = await image({ size: '1024x768', seed: 0 })
    expect(result).toMatchObject({ status: 'media', generated: { mimeType: 'image/png' } })
    const [submit, history, view] = fetchImpl.mock.calls
    expect(submit![0]).toBe(root + '/comfy/prompt')
    expect(JSON.parse(String(submit![1]!.body))).toMatchObject({ prompt: {
      '4': { inputs: { prompt } }, '5': { inputs: { width: 1024, height: 768, seed: 0 } },
      '9': { inputs: { media: ['5', 0] } },
    } })
    expect(config.providers[channelId]!.localRuntime!.generationModels![model]!.media).toEqual(graph)
    expect(history![0]).toBe(root + '/comfy/history/' + id)
    expect(view![0]).toBe(root + '/comfy/view?filename=result+%231.png&subfolder=folder&type=output')
    expect(fetchImpl.mock.calls.every(([, init]) => init?.redirect === 'error' && !new Headers(init.headers).has('authorization'))).toBe(true)
  })

  it('routes a video from SaveVideo.images through normal file reception, including the history/queue race', async () => {
    const { fetchImpl, input, config } = setup('video')
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(missing())
      .mockResolvedValueOnce(complete()).mockResolvedValueOnce(mp4())
    const consume = vi.fn(async (file: { path: string }) => readFileSync(file.path, 'utf8'))
    const result = await withGeneratedVideo({ channelId, model, prompt, fps: 25, resolution: '1920x1080' }, {}, input.signal, consume, config, fetchImpl)
    expect(result).toBe('0000ftypisom')
    expect(consume).toHaveBeenCalledOnce()
    expect(consume).toHaveBeenCalledWith(expect.objectContaining({ durationSec: 5 }))
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)).prompt['5'].inputs).toMatchObject({ fps: 25, width: 1920, height: 1080 })
  })

  it('prefers an explicit video resolution slot, applies bound sampling values and rejects unbound arguments', async () => {
    const graph = workflow('video')
    Object.assign(graph.graph['5']!.inputs, { resolution: 'default', length: 91, count: 7, cfg: 4 })
    Object.assign(graph.bindings, { resolution: ['5', 'resolution'], numFrames: ['5', 'length'], steps: ['5', 'count'], guidanceScale: ['5', 'cfg'] })
    const { fetchImpl, input, config } = setup('video', graph)
    const generate = (args: object) => withGeneratedVideo({ channelId, model, prompt, ...args }, {}, input.signal, async () => {}, config, fetchImpl)
    await expect(generate({ durationSec: 3 })).rejects.toThrow('durationSec')
    expect(fetchImpl).not.toHaveBeenCalled()
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(complete()).mockResolvedValueOnce(mp4())
    await generate({ resolution: '1920×1080', numFrames: 125, steps: 12, guidanceScale: 0 })
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)).prompt['5'].inputs).toMatchObject({
      resolution: '1920×1080', width: 768, height: 768, length: 125, count: 12, cfg: 0,
    })
  })

  it('never guesses a video aspect ratio or overwrites locked settings for a pixel-bound graph', async () => {
    const { fetchImpl, input, config } = setup('video')
    const generate = (resolution?: string) => withGeneratedVideo({ channelId, model, prompt, resolution }, {}, input.signal, async () => {}, config, fetchImpl)
    await expect(generate('720p')).rejects.toThrow('resolution')
    Object.assign(config.providers[channelId]!.localRuntime!.generationModels![model]!, { resolution: '3840×2160', locked: true })
    await expect(generate('1920x1080')).rejects.toThrow('固定')
    expect(fetchImpl).not.toHaveBeenCalled()
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(complete()).mockResolvedValueOnce(mp4())
    await generate()
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)).prompt['5'].inputs).toMatchObject({ width: 3840, height: 2160 })
  })

  it('authorizes one POST, pins the version, original endpoint and node, and resumes only lookup and download', async () => {
    const { fetchImpl, input, lifecycle, resume } = setup('video')
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(complete()).mockResolvedValueOnce(new Response('', { status: 503 }))
    await expect(requestVideo(input)).rejects.toThrow('HTTP 503')
    expect(lifecycle.authorizeSubmission).toHaveBeenCalledWith(root + '/prompt', 'loopback')
    expect(lifecycle.submitting).toHaveBeenCalledOnce()
    expect(lifecycle.accepted).toHaveBeenCalledWith(id, expect.any(String))
    expect(lifecycle.settled).not.toHaveBeenCalled()
    const changed = { ...workflow('video'), version: 'v2' }
    await expect(resume(setup('video', changed).config)).rejects.toThrow('原视频任务')
    await expect(resume(setup('video', undefined, root + '/other').config)).rejects.toThrow('原视频任务')
    fetchImpl.mockResolvedValueOnce(complete()).mockResolvedValueOnce(mp4())
    await resume()
    expect(fetchImpl.mock.calls.slice(3).map(([url]) => url)).toEqual([root + '/history/' + id, root + '/view?filename=movie.mp4&subfolder=&type=output'])
    expect(lifecycle.submitting).toHaveBeenCalledOnce()
  })

  it('distinguishes an unknown submission from loss of a previously accepted job', async () => {
    const { input, fetchImpl, lifecycle } = setup('video')
    fetchImpl.mockRejectedValueOnce(new Error('network'))
    await expect(requestVideo(input)).rejects.toThrow('连接中断')
    expect(lifecycle.accepted).not.toHaveBeenCalled()
    expect(lifecycle.settled).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledOnce()
    const lost = setup('video')
    lost.fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(missing())
      .mockResolvedValueOnce(Response.json({}))
    await expect(requestVideo(lost.input)).rejects.toMatchObject({ code: 'video_workflow_expired' })
    expect(lost.lifecycle.settled).toHaveBeenCalledWith('expired')
    expect(lost.fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it.each(['queued', 'generating'] as const)('stops waiting on a %s task without interrupting another ComfyUI user or deleting output', async phase => {
    const { input, fetchImpl, controller, lifecycle, resume } = setup('video')
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({
      queue_pending: phase === 'queued' ? [[0, id]] : [], queue_running: phase === 'generating' ? [[0, id]] : [[1, 'other']],
    }))
    lifecycle.progress.mockImplementationOnce(() => controller.abort())
    await expect(requestVideo(input)).rejects.toMatchObject({ name: 'AbortError' })
    expect(lifecycle.progress).toHaveBeenCalledWith(phase)
    expect(lifecycle.settled).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([root + '/prompt', root + '/history/' + id, root + '/queue'])
    fetchImpl.mockResolvedValueOnce(complete()).mockResolvedValueOnce(mp4())
    input.signal = new AbortController().signal
    await resume()
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method)).toHaveLength(1)
  })

  it('stops recovery when history survives but the completed ComfyUI output no longer exists', async () => {
    const { input, fetchImpl, lifecycle } = setup('video')
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(complete())
      .mockResolvedValueOnce(new Response('', { status: 404 }))
    await expect(requestVideo(input)).rejects.toMatchObject({ code: 'video_workflow_expired' })
    expect(lifecycle.settled).toHaveBeenCalledWith('expired')
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('does not treat a server error page as the requested artifact', async () => {
    const { input, fetchImpl, lifecycle } = setup('video')
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(complete())
      .mockResolvedValueOnce(new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }))
    await expect(requestVideo(input)).rejects.toMatchObject({ code: 'video_workflow_failed' })
    expect(lifecycle.settled).toHaveBeenCalledWith('failed')
  })

  it('does not send unbound inputs, an unapproved request or a fallback route', async () => {
    const { fetchImpl, image } = setup('image')
    await expect(image({ quality: 'high' })).resolves.toMatchObject({ status: 'blocked', data: { reasonCode: 'image_workflow_invalid' } })
    expect(fetchImpl).not.toHaveBeenCalled()
    const video = setup('video')
    expect(resolveVideoRoute(video.config, { channelId, model }, ['firstFrame']).reason).toBe('unsupported_input')
    video.lifecycle.authorizeSubmission.mockRejectedValueOnce(new Error('denied'))
    await expect(requestVideo(video.input)).rejects.toThrow('denied')
    expect(video.fetchImpl).not.toHaveBeenCalled()
    expect(video.lifecycle.submitting).not.toHaveBeenCalled()
  })

  it.each([['video.png', '15'], ['video.mp4', '99'], ['../video.mp4', '15']])('refuses an invalid output %s at %s', async (file, node) => {
    const { input, lifecycle, fetchImpl } = setup('video')
    fetchImpl.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(complete(file, node))
    await expect(requestVideo(input)).rejects.toMatchObject({ code: 'video_workflow_failed' })
    expect(lifecycle.settled).toHaveBeenCalledWith('failed')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('reports missing nodes without echoing the workflow, and rejects an invalid saved binding', async () => {
    const { image, fetchImpl } = setup('image')
    fetchImpl.mockResolvedValueOnce(new Response('private graph', { status: 400 }))
    const result = await image()
    expect(result).toMatchObject({ status: 'failed', data: { reasonCode: 'image_workflow_failed', message: expect.stringContaining('节点') } })
    expect(JSON.stringify(result)).not.toContain('private graph')
    const invalid = { ...workflow('image'), bindings: { prompt: ['9', 'media'] } }
    const settings = { engine: 'generation', generationProtocol: 'openai', startup: 'connect',
      generationModels: { [model]: { kind: 'image', enabled: true, media: invalid } } }
    expect(storedLocalRuntime(settings, root)).toEqual({ localRuntimeUnavailable: true })
  })
})

describe('vLLM-Omni video operations', () => {
  it.each(['sync', 'async'] as const)('projects explicit frames and sampling options without inherited seconds (%s)', async mode => {
    const { input, config, fetchImpl } = setup('video', { protocol: 'vllm-videos', mode })
    config.videoGenerationSettings = { execution: 'auto', parameters: [{ channelId, model, values: { durationSec: 8 } }] }
    const generate = (args: object) => withGeneratedVideo({ channelId, model, prompt, ...args }, {}, input.signal, async () => {}, config, fetchImpl)
    for (const bad of [{ steps: 0 }, { steps: 2.5 }, { numFrames: 0 }, { numFrames: 22.5 },
      { numFrames: 81, durationSec: 7 }, { guidanceScale: Infinity }, { guidanceScale: '3' }]) {
      await expect(generate(bad)).rejects.toMatchObject({ code: 'video_invalid_parameters' })
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    if (mode === 'async') fetchImpl.mockResolvedValueOnce(Response.json({ id, status: 'completed' }))
    fetchImpl.mockResolvedValueOnce(mp4())
    await generate({ numFrames: 161, fps: 12.5, resolution: '1920×1080', steps: 40, guidanceScale: 3.5 })
    expect(Object.fromEntries((fetchImpl.mock.calls[0]![1]!.body as FormData).entries())).toEqual({
      model, prompt, num_frames: '161', fps: '12.5', size: '1920x1080', num_inference_steps: '40', guidance_scale: '3.5',
    })
  })

  it('keeps sampling arguments and video clips off unrelated services, and Muse-only fields off vLLM', async () => {
    const { input, config, fetchImpl } = setup('video', { protocol: 'vllm-videos', mode: 'async' })
    for (const role of ['previousVideo', 'referenceAudio0']) {
      expect(resolveVideoRoute(config, { channelId, model }, [role]).reason).toBe('unsupported_input')
      await expect(requestVideo({ ...input, files: { [role]: 'unused' } })).rejects.toThrow('不支持')
    }
    expect(resolveVideoRoute(config, { channelId, model }, ['reference0', 'referenceVideo0']).reason).toBeUndefined()
    expect(resolveVideoRoute(config, { channelId, model }, ['firstFrame', 'referenceVideo0']).reason).toBe('unsupported_input')
    delete config.providers[channelId]!.localRuntime!.generationModels![model]!.media
    expect(resolveVideoRoute(config, { channelId, model }, ['referenceVideo0']).reason).toBe('unsupported_input')
    await expect(requestVideo({ ...input, files: { referenceVideo0: 'unused' } })).rejects.toThrow('不支持')
    await expect(withGeneratedVideo({ channelId, model, prompt, steps: 12 }, {}, input.signal, async () => {}, config, fetchImpl))
      .rejects.toMatchObject({ code: 'video_unsupported_input' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each(['sync', 'async'] as const)('uses the same video form for %s and respects the configured result type', async mode => {
    const { input, fetchImpl, lifecycle } = setup('video', { protocol: 'vllm-videos', mode })
    const endpoint = root + '/v1/videos' + (mode === 'sync' ? '/sync' : '')
    if (mode === 'async') fetchImpl.mockResolvedValueOnce(Response.json({ id, status: 'completed' }))
    fetchImpl.mockResolvedValueOnce(mp4())
    const params = { ...input.params, durationSec: 5, resolution: '1280x720', generateAudio: true, seed: 0, fps: 24 }
    const result = await requestVideo({ ...input, params, files: { firstFrame: png } })
    expect(await result.response.text()).toBe('0000ftypisom')
    expect(lifecycle.authorizeSubmission).toHaveBeenCalledWith(endpoint, 'loopback')
    const form = fetchImpl.mock.calls[0]![1]!.body as FormData
    expect(Object.fromEntries(form.entries())).toMatchObject({
      model, prompt, seconds: '5', size: '1280x720', generate_sound: 'true', fps: '24', seed: '0', input_reference: expect.any(Blob),
    })
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(mode === 'sync' ? [endpoint] : [endpoint, endpoint + '/' + id + '/content'])
    expect(lifecycle.accepted).toHaveBeenCalledTimes(mode === 'sync' ? 0 : 1)
  })

  it.each(['status', 'content'])('settles a missing %s on recovery without replaying an accepted vLLM job', async stage => {
    const { input, fetchImpl, lifecycle, resume } = setup('video', { protocol: 'vllm-videos', mode: 'async' })
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(new Response('', { status: 503 }))
    await expect(requestVideo(input)).rejects.toThrow('HTTP 503')
    expect(lifecycle.settled).not.toHaveBeenCalled()
    if (stage === 'content') fetchImpl.mockResolvedValueOnce(Response.json({ id, status: 'completed' }))
    fetchImpl.mockResolvedValueOnce(new Response('', { status: 404 }))
    await expect(resume()).rejects.toMatchObject({ code: 'video_task_expired' })
    expect(lifecycle.settled).toHaveBeenCalledExactlyOnceWith('expired')
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(fetchImpl.mock.calls.at(-1)?.[0]).toBe(root + '/v1/videos/' + id + (stage === 'content' ? '/content' : ''))
  })

  it('distinguishes a rejected vLLM submission from a lost job or uncertain response', async () => {
    const { input, fetchImpl, lifecycle } = setup('video', { protocol: 'vllm-videos', mode: 'sync' })
    fetchImpl.mockResolvedValueOnce(new Response('', { status: 422 }))
    await expect(requestVideo(input)).rejects.toMatchObject({ code: 'video_submission_rejected' })
    expect(lifecycle.settled).toHaveBeenCalledExactlyOnceWith('failed')
    expect(lifecycle.accepted).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('never starts a poll or resubmits if sync responds with a JSON receipt', async () => {
    const { input, fetchImpl, lifecycle } = setup('video', { protocol: 'vllm-videos', mode: 'sync' })
    fetchImpl.mockResolvedValueOnce(Response.json({ id }))
    await expect(requestVideo(input)).rejects.toThrow('未返回视频文件')
    expect(lifecycle.accepted).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('maps ordered references to repeated upload fields, preserving the original 3D form and service path', async () => {
    const { input, fetchImpl } = setup('video', { protocol: 'vllm-videos', mode: 'sync' })
    fetchImpl.mockResolvedValueOnce(mp4())
    await requestVideo({ ...input, files: { reference0: png, reference1: png } })
    const form = fetchImpl.mock.calls[0]![1]!.body as FormData
    expect(form.getAll('input_references')).toHaveLength(2)
    const sceneConfig: AppConfig = { activeMode: 'api', providers: { [channelId]: { baseUrl: root, localRuntime: {
      engine: 'generation', generationProtocol: 'model3d', startup: 'connect', generationModels: { mesh: { kind: 'model3d', enabled: true } },
    } } } }
    fetchImpl.mockResolvedValueOnce(new Response('scene', { headers: { 'Content-Type': 'model/gltf-binary' } }))
    await requestCompatibleMedia({ ...input, config: sceneConfig, files: { reference0: png },
      params: { model: 'mesh', mode: 'geometry' } }, 'model3d')
    expect(fetchImpl.mock.calls[1]![0]).toBe(root + '/v1/models/3d/generations')
    const scene = fetchImpl.mock.calls[1]![1]!.body as FormData
    expect(scene.get('mode')).toBe('geometry')
    expect(scene.get('reference0')).toBeInstanceOf(Blob)
    expect(scene.has('input_references')).toBe(false)
  })
})
