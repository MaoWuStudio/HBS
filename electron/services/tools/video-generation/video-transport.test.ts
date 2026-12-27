// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VOLCENGINE_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import type { AppConfig, ApiProviderConfig } from '../../config/config-store'
import * as pool from '../../providers/auth/provider-credential-pool-service'
import { hasArkVideoCredentials } from './ark-video'
import type { VideoLifecycle } from './video-lifecycle'
import { bindVideoCredential, type VideoRequest } from './video-request'
import { requestCompatibleMedia, requestVideo } from './video-transport'
import { requestHunyuanModel3d } from '../model3d-generation/hunyuan-3d'

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ app: { getPath: () => path.resolve('.tmp/test-artifacts/video-transport') } }).electronMock)

const arkModel = 'doubao-seedance-2-5-260628'
const taskRoot = VOLCENGINE_DEFAULT_BASE_URL + '/contents/generations/tasks'
const id = 'cgt-111'
const query = taskRoot + '/' + id
const videoUrl = 'https://media.example.com/task.mp4?signature=test'
const success = { id, status: 'succeeded', duration: 8, content: { video_url: videoUrl } }
const key = { id: 'active', apiKey: 'test-key', name: 'active' }
const file = path.resolve('src/assets/brand/hongbaoshu-mark.png')
const delivered = () => new Response('test bytes', { headers: { 'Content-Type': 'video/mp4' } })
function config(channelId: string, provider: ApiProviderConfig) {
  return { providers: { [channelId]: provider } } as AppConfig
}

function fixture(channelId = 'volcengine', model = arkModel, provider: ApiProviderConfig = { apiKeys: [key] }) {
  const controller = new AbortController()
  const fetchImpl = vi.fn<typeof fetch>()
  const lifecycle = {
    submitting: vi.fn(), accepted: vi.fn(), progress: vi.fn(), settled: vi.fn(),
    cancelRequested: vi.fn(() => false),
  } satisfies VideoLifecycle
  const input: VideoRequest = {
    config: config(channelId, provider), fetchImpl, lifecycle, signal: controller.signal, channelId,
    params: { model, prompt: '玻璃瓶' }, files: {},
  }
  const resume = (options?: Partial<VideoRequest>) => {
    const [id, identity] = lifecycle.accepted.mock.calls[0]!
    return requestVideo({ ...input, signal: new AbortController().signal, ...options, lifecycle: { ...lifecycle, resume: { id, identity } } })
  }
  return { input, fetchImpl, lifecycle, controller, resume }
}

beforeEach(() => {
  vi.spyOn(pool, 'selectProviderCredential').mockReturnValue({ credentialId: key.id, reason: 'fixed' })
})
afterEach(() => { vi.restoreAllMocks() })

it.each(['video', 'model3d'] as const)('routes managed %s bytes directly through the worker after authorization', async kind => {
  const service = await import('../../providers/local/generation-service')
  const run = vi.spyOn(service, 'requestManagedGeneration').mockResolvedValue(Uint8Array.of(8, 6))
  const baseUrl = 'http://127.0.0.1/hbs-managed/example'
  const { input, fetchImpl, lifecycle } = fixture('local-example', 'studio', { baseUrl, localRuntime: {
    engine: 'generation', startup: 'on-demand', managedPackage: 'fixture', generationProtocol: kind === 'video' ? 'openai' : 'model3d',
  } })
  const authorizeSubmission = vi.fn(async () => { expect(run).not.toHaveBeenCalled() })
  const result = await requestCompatibleMedia({ ...input, lifecycle: { ...lifecycle, authorizeSubmission } }, kind)
  expect(authorizeSubmission).toHaveBeenCalledWith(baseUrl, 'loopback')
  expect(run).toHaveBeenCalledWith(input.channelId, baseUrl, expect.objectContaining({ managedPackage: 'fixture' }),
    { ...input.params, files: {} }, input.signal)
  expect(result.response.headers.get('content-type')).toBe(kind === 'video' ? 'video/mp4' : 'model/gltf-binary')
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('records a failed managed worker as a local failure with a known outcome', async () => {
  const service = await import('../../providers/local/generation-service')
  vi.spyOn(service, 'requestManagedGeneration').mockRejectedValue(new Error('model_worker_failed'))
  const { input, fetchImpl, lifecycle } = fixture('local-mesh', 'studio', {
    baseUrl: 'http://127.0.0.1/hbs-managed/test', localRuntime: {
      engine: 'generation', startup: 'on-demand', managedPackage: 'fixture', generationProtocol: 'model3d',
    },
  })
  await expect(requestCompatibleMedia(input, 'model3d')).rejects.toMatchObject({ code: 'model3d_worker_failed' })
  expect(lifecycle.settled).toHaveBeenCalledWith('failed')
  expect(fetchImpl).not.toHaveBeenCalled()
})

describe('Muse Video 2', () => {
  it('sends JSON references, polls a pinned task and resumes without a second submission', async () => {
    const { input, fetchImpl, resume } = fixture('meta_muse', 'muse-video-2.0')
    input.files = { firstFrame: file }
    input.params = { ...input.params, durationSec: 12, aspectRatio: '4:3' }
    const completed = () => Response.json({ id: 'video-1', seconds: '12', status: 'completed' })
    fetchImpl.mockResolvedValueOnce(Response.json({ id: 'video-1' })).mockResolvedValueOnce(completed()).mockResolvedValueOnce(delivered())
    expect((await requestVideo(input)).durationSec).toBe(12)
    const base = 'https://api.meta.ai/v1/videos'
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([base, base + '/video-1', base + '/video-1/content'])
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toMatchObject({
      model: 'muse-video-2.0', duration: 12, resolution: '720p', ratio: '4:3',
      reference_images: [{ image_url: expect.stringMatching(/^data:image\/png;base64,/u) }],
    })
    fetchImpl.mockResolvedValueOnce(completed()).mockResolvedValueOnce(delivered())
    await resume()
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it.each([3, 30.5, 31])('rejects invalid duration %s before submission', async duration => {
    const { input, fetchImpl } = fixture('meta_muse', 'muse-video-2.0')
    input.params = { ...input.params, durationSec: duration }
    await expect(requestVideo(input)).rejects.toThrow('720p')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('TokenHub 3D tasks', () => {
  const base = 'https://tokenhub.tencentmaas.com/v1/api/3d/'
  const url = 'https://media.example.com/studio/camera.glb?signed=sample'
  const model = 'hy-3d-3.6'
  const channel = 'tencent_hunyuan'
  const complete = () => Response.json({ status: 'completed', result_credit_consumed: 45,
    result_credit_details: '{"generate_type_normal":45}', data: [{ type: 'obj', url: 'skip' }, { type: 'glb', url }] })

  it('uses native text parameters, pins the original task and downloads only GLB without forwarding credentials', async () => {
    const { input, fetchImpl, lifecycle } = fixture(channel, model)
    fetchImpl.mockResolvedValueOnce(Response.json({ id, status: 'queued' })).mockResolvedValueOnce(complete()).mockResolvedValueOnce(delivered())
    const data = await requestHunyuanModel3d({ ...input, params: { ...input.params, mode: 'textured', faceCount: 5000, pbr: true, textureResolution: '8k' } })
    expect(fetchImpl.mock.calls.map(([address]) => address)).toEqual([base + 'submit', base + 'query', url])
    const submit = fetchImpl.mock.calls[0]![1]!
    expect(JSON.parse(String(submit.body))).toEqual({ model, prompt: '玻璃瓶', generate_type: 'Normal', face_count: 5000, enable_pbr: true, tex_res: '8k' })
    expect(new Headers(submit.headers).get('Authorization')).toBe('Bearer test-key')
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]!.body))).toEqual({ model, id })
    expect(lifecycle.accepted.mock.invocationCallOrder[0]).toBeLessThan(fetchImpl.mock.invocationCallOrder[1]!)
    expect(new Headers(fetchImpl.mock.calls[2]![1]?.headers).get('Authorization')).toBeNull()
    expect(fetchImpl.mock.calls[2]![1]).toMatchObject({ credentials: 'omit', redirect: 'error' })
    expect(data.usage).toEqual({ credits: 45, creditDetails: { generate_type_normal: 45 } })
    expect(lifecycle.progress).toHaveBeenCalledWith('receiving')
  })

  it('submits the original Flash image locally as base64 and omits unsupported texture fields in geometry mode', async () => {
    const flash = model + '-flash'
    const { input, fetchImpl } = fixture(channel, flash)
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(complete()).mockResolvedValueOnce(delivered())
    await requestHunyuanModel3d({ ...input, params: { model: flash, mode: 'geometry', pbr: false }, files: { sourceImage: file } })
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toEqual({
      model: flash, generate_type: 'Geometry', image_base64: readFileSync(file, 'base64'),
    })
  })

  it.each(['hy-3d-3.6', 'hy-3d-3.6-flash'])('maps explicit multi-view HTTPS images for %s without uploading any file', async name => {
    const { input, fetchImpl } = fixture(channel, name)
    const viewUrls = { front: 'https://images.example.com/front.png', right: 'https://images.example.com/right.jpg',
      left_front: 'https://images.example.com/left-front.png' }
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(complete()).mockResolvedValueOnce(delivered())
    await requestHunyuanModel3d({ ...input, params: { model: name, viewUrls } })
    const sides = [{ view_type: 'right', view_image_url: viewUrls.right }, { view_type: 'left_front', view_image_url: viewUrls.left_front }]
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toEqual({
      model: name, generate_type: 'Normal', ...(name === model
        ? { image_url: viewUrls.front, multi_view_images: sides }
        : { multi_view_images: [{ view_type: 'front', view_image_url: viewUrls.front }, ...sides] }),
    })
    expect(fetchImpl.mock.calls.map(([address]) => address)).toEqual([base + 'submit', base + 'query', url])
  })

  it('does not mix multi-view URLs with text, unverified addresses, unsupported roles or a local file', async () => {
    const { input, fetchImpl } = fixture(channel, model)
    const front = 'https://images.example.com/front.jpg'
    const left = 'https://images.example.com/left.jpg'
    const invalidViews: VideoRequest['params'][] = [{ front }, { left, right: front }, { front, unknown: left }, { front, left: 'http://images.example.com/other.jpg' },
      { front, left: 'https://127.0.0.1/other.png' }, { front, left: 'https://account:pass@images.example.com/other.png' },
      { front, left: 'https://images.example.com/other.png?secret=example' }]
    for (const viewUrls of invalidViews) {
      await expect(requestHunyuanModel3d({ ...input, params: { model, viewUrls } })).rejects.toThrow()
    }
    await expect(requestHunyuanModel3d({ ...input, params: { ...input.params, viewUrls: { front, left } } })).rejects.toThrow()
    await expect(requestHunyuanModel3d({ ...input, files: { sourceImage: file }, params: { model, viewUrls: { front, left } } })).rejects.toThrow()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects unsupported inputs before generating and refuses to bind the token to a relay', async () => {
    const { input, fetchImpl } = fixture(channel, model)
    await expect(requestHunyuanModel3d({ ...input, files: { sourceImage: file } })).rejects.toThrow()
    const invalidParams: VideoRequest['params'][] = [{ faceCount: 999 }, { faceCount: 2_000_001 }, { prompt: '色'.repeat(1025) },
      { model: model + '-flash', textureResolution: '8k' }]
    for (const overrides of invalidParams) {
      await expect(requestHunyuanModel3d({ ...input, params: { ...input.params, ...overrides } })).rejects.toThrow()
    }
    await expect(requestHunyuanModel3d({ ...input, config: config(channel, { apiKeys: [{ ...key, baseUrl: 'https://relay.example.org/v1' }] }) })).rejects.toThrow()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('does not accept mismatched identities, untrusted result addresses or non-GLB deliveries', async () => {
    for (const item of [{ id: 'wrong', data: [{ type: 'glb', url }] }, { data: [{ type: 'glb', url: 'https://127.0.0.1/file' }] },
      { data: [{ type: 'glb', url: 'http://untrusted.example.com/a' }] }, { data: [{ type: 'obj', url }] }]) {
      const { input, fetchImpl } = fixture(channel, model)
      fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json({ status: 'completed', ...item }))
      await expect(requestHunyuanModel3d(input)).rejects.toThrow()
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    }
  })

  it('handles terminal failure and retains an accepted task on stop without a remote cancellation request', async () => {
    const { input, fetchImpl, lifecycle, controller } = fixture(channel, model)
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json({ status: 'failed' }))
    await expect(requestHunyuanModel3d(input)).rejects.toMatchObject({ code: 'model3d_failed' })
    expect(lifecycle.settled).toHaveBeenCalledExactlyOnceWith('failed')
    lifecycle.progress.mockImplementationOnce(() => controller.abort())
    fetchImpl.mockResolvedValueOnce(Response.json({ status: 'in_progress' }))
    const [upstream, identity] = lifecycle.accepted.mock.calls[0]!
    await expect(requestHunyuanModel3d({ ...input, lifecycle: { ...lifecycle, resume: { id: upstream, identity } } })).rejects.toHaveProperty('name', 'AbortError')
    expect(lifecycle.progress).toHaveBeenCalledWith('generating')
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([base + 'submit', base + 'query', base + 'query'])
  })
})

describe('Ark video tasks', () => {
  it('isolates unusable or redirected credentials and never reserves a pool position on inspection', () => {
    const first = { ...key, id: 'first', baseUrl: 'https://relay.example.com/v1' }
    const mixed = { apiKeys: [first, key], activeApiKeyId: first.id }
    expect(hasArkVideoCredentials(config('volcengine', mixed))).toBe(false)
    expect(hasArkVideoCredentials(config('volcengine', { ...mixed, keyRotationMode: 'failover' }))).toBe(true)
    for (const p of [
      { apiKeys: [first] }, { apiKeys: [{ ...key, enabled: false }] },
      { apiKeys: [key], modelPolicy: { disabled: true } }, { baseUrl: 'http://localhost:8080' },
    ] as ApiProviderConfig[]) expect(hasArkVideoCredentials(config('volcengine', p))).toBe(false)
    expect(pool.selectProviderCredential).not.toHaveBeenCalled()
  })

  it('submits the prompt and original image bytes once, captures the task before querying and omits auth on download', async () => {
    const { input, fetchImpl, lifecycle } = fixture()
    fetchImpl.mockResolvedValueOnce(Response.json({ id }))
      .mockResolvedValueOnce(Response.json({ ...success, usage: { total_tokens: 27, completion_tokens: 27 } }))
      .mockResolvedValueOnce(delivered())
    const result = await requestVideo({
      ...input, params: { ...input.params, durationSec: -1, resolution: '720p', generateAudio: false },
      files: { firstFrame: file, lastFrame: file },
    })
    expect(result.durationSec).toBe(8)
    expect(result.usage).toEqual({ totalTokens: 27, completionTokens: 27 })
    expect(await result.response.text()).toBe('test bytes')
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([taskRoot, query, videoUrl])
    const submit = fetchImpl.mock.calls[0]![1]!
    expect(submit.method).toBe('POST')
    expect(new Headers(submit.headers).get('authorization')).toBe('Bearer test-key')
    const image_url = { url: 'data:image/png;base64,' + readFileSync(file, 'base64') }
    expect(JSON.parse(String(submit.body))).toEqual({
      model: arkModel, duration: -1, resolution: '720p', generate_audio: false,
      content: [
        { type: 'text', text: '玻璃瓶' }, { type: 'image_url', role: 'first_frame', image_url },
        { type: 'image_url', role: 'last_frame', image_url },
      ],
    })
    expect(lifecycle.submitting.mock.invocationCallOrder[0]).toBeLessThan(fetchImpl.mock.invocationCallOrder[0]!)
    expect(lifecycle.accepted.mock.invocationCallOrder[0]).toBeLessThan(fetchImpl.mock.invocationCallOrder[1]!)
    expect(lifecycle.accepted).toHaveBeenCalledWith(id, expect.stringMatching(/^[0-9a-f]{64}$/))
    expect(lifecycle.progress).toHaveBeenCalledWith('receiving')
    const download = fetchImpl.mock.calls[2]![1]!
    expect(download).toMatchObject({ credentials: 'omit', redirect: 'error' })
    expect(new Headers(download.headers).has('authorization')).toBe(false)
  })

  it('supports an Endpoint ID and reference-image roles without overriding the prompt', async () => {
    const { input, fetchImpl } = fixture('volcengine', 'ep-123')
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json(success)).mockResolvedValueOnce(delivered())
    await requestVideo({ ...input, files: { reference0: file }, params: { ...input.params, aspectRatio: '9:16' } })
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toMatchObject({
      model: 'ep-123', ratio: '9:16', content: [{ type: 'text', text: '玻璃瓶' }, { type: 'image_url', role: 'reference_image' }],
    })
  })

  it('rejects invalid parameter and input combinations before billing', async () => {
    const { input, fetchImpl, lifecycle } = fixture()
    const invalid: Partial<VideoRequest>[] = [
      { files: { lastFrame: file } }, { files: { firstFrame: file, reference0: file } },
      { files: { firstFrame: file }, params: { ...input.params, aspectRatio: '16:9' } },
      { params: { ...input.params, model: 'doubao-seedance-2-0-fast-260128', resolution: '1080p' } },
      { params: { ...input.params, durationSec: 3 } }, { params: { ...input.params, durationSec: 30.1 } },
    ]
    for (const fields of invalid) await expect(requestVideo({ ...input, ...fields })).rejects.toThrow()
    expect(lifecycle.submitting).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('resumes without resubmitting or rereading media, pinned to the original credential and model', async () => {
    const { input, fetchImpl, lifecycle, resume } = fixture()
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockRejectedValueOnce(new Error('test-key'))
    await expect(requestVideo(input)).rejects.toThrow('视频请求未能连接')
    expect(lifecycle.settled).not.toHaveBeenCalled()
    await expect(resume({ config: config('volcengine', { apiKeys: [{ ...key, apiKey: 'replacement' }] }) })).rejects.toThrow('凭据')
    await expect(resume({ params: { model: 'ep-else' } })).rejects.toThrow('凭据')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    fetchImpl.mockResolvedValueOnce(Response.json(success)).mockResolvedValueOnce(delivered())
    const changed = { apiKeys: [{ ...key, id: 'other', apiKey: 'other-account' }, key], activeApiKeyId: 'other' }
    await resume({ config: config('volcengine', changed), params: { model: arkModel }, files: { firstFrame: 'gone.png' } })
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([taskRoot, query, query, videoUrl])
    expect(new Headers(fetchImpl.mock.calls[2]![1]?.headers).get('authorization')).toBe('Bearer test-key')
    expect(pool.selectProviderCredential).toHaveBeenCalledOnce()
    expect(lifecycle.submitting).toHaveBeenCalledOnce()
    expect(lifecycle.accepted).toHaveBeenCalledOnce()
  })

  it.each(['failed', 'expired', 'cancelled'])('settles a confirmed terminal status %s without a download', async status => {
    const { input, fetchImpl, lifecycle } = fixture()
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json({ id, status }))
    await expect(requestVideo(input)).rejects.toThrow()
    expect(lifecycle.settled).toHaveBeenCalledWith(status)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each(['http://localhost/secret', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://user:pass@media.example.com/x', 'file:///a'])(
    'rejects invalid download targets without leaking them in failures (%s)', async url => {
      const { input, fetchImpl } = fixture()
      fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json({ ...success, content: { video_url: url } }))
      await expect(requestVideo(input)).rejects.toThrow('视频下载地址不可用。')
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    },
  )

  it('does not delete on ordinary shutdown, missing evidence, or if the task began running in the meantime', async () => {
    for (const status of [null, 'running', 'succeeded', 'failed']) {
      const { input, fetchImpl, lifecycle, controller } = fixture()
      lifecycle.cancelRequested.mockReturnValue(status !== null)
      lifecycle.accepted.mockImplementation(() => controller.abort())
      fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json({ id, status }))
      await expect(requestVideo(input)).rejects.toMatchObject({ name: 'AbortError' })
      expect(fetchImpl.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(status ? ['POST', 'GET'] : ['POST'])
    }
  })

  it('only tries queued cancellation once, then verifies completion even if the DELETE receipt was lost', async () => {
    const { input, fetchImpl, lifecycle, controller } = fixture()
    lifecycle.cancelRequested.mockReturnValue(true)
    lifecycle.progress.mockImplementationOnce(() => controller.abort())
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json({ id, status: 'queued' }))
      .mockResolvedValueOnce(Response.json({ id, status: 'queued' })).mockRejectedValueOnce(new Error('lost reply'))
      .mockResolvedValueOnce(Response.json({ id, status: 'cancelled' }))
    await expect(requestVideo(input)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['POST', 'GET', 'GET', 'DELETE', 'GET'])
    expect(lifecycle.settled).toHaveBeenCalledWith('cancelled')
  })

  it('never attempts DELETE once the provider has reported running, and can subsequently retrieve the result', async () => {
    const { input, fetchImpl, lifecycle, controller, resume } = fixture()
    lifecycle.cancelRequested.mockReturnValue(true)
    lifecycle.progress.mockImplementationOnce(() => controller.abort())
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json({ id, status: 'running' }))
    await expect(requestVideo(input)).rejects.toMatchObject({ name: 'AbortError' })
    expect(lifecycle.progress).toHaveBeenCalledWith('generating')
    expect(lifecycle.settled).not.toHaveBeenCalled()
    fetchImpl.mockResolvedValueOnce(Response.json(success)).mockResolvedValueOnce(delivered())
    await resume()
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['POST', 'GET', 'GET', 'GET'])
  })

  it('does not follow invalid IDs, accept a mismatched response or disclose temporary links', async () => {
    const { input, fetchImpl, lifecycle, resume } = fixture()
    fetchImpl.mockResolvedValueOnce(Response.json({ id: '../escape' }))
    await expect(requestVideo(input)).rejects.toThrow('视频任务标识无效')
    expect(lifecycle.accepted).not.toHaveBeenCalled()
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json({ ...success, id: 'different' }))
    await expect(requestVideo(input)).rejects.toThrow('编号不匹配')
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    fetchImpl.mockResolvedValueOnce(Response.json(success)).mockRejectedValueOnce(new Error(videoUrl))
    await expect(resume()).rejects.toThrow('视频请求未能连接，请检查网络。')
    expect(lifecycle.settled).not.toHaveBeenCalled()
  })
})

describe('Gemini Omni Interactions', () => {
  const model = 'gemini-omni-1.2-flash'
  const base = 'https://generativelanguage.googleapis.com/v1beta'
  const createUrl = base + '/interactions'
  const record = { id: 'v1_abc-123', status: 'in_progress' }
  const queryUrl = createUrl + '/' + record.id
  const complete = (part: Record<string, unknown> = { data: 'eA==' }) => Response.json({
    ...record, status: 'completed', usage: { total_tokens: 201, total_output_tokens: 178 },
    steps: [
      { type: 'user_input', content: [{ type: 'video', mime_type: 'video/mp4', data: 'YQ==' }] },
      { type: 'thought', summary: [] },
      { type: 'model_output', content: [{ type: 'text', text: 'done' }, { type: 'video', mime_type: 'video/mp4', ...part }] },
    ],
  })

  it('uses a background interaction, ordered frames and only the model output from the raw REST response', async () => {
    const { input, fetchImpl, lifecycle, resume } = fixture('google', 'models/' + model)
    input.params = { ...input.params, durationSec: 8, aspectRatio: '9:16', resolution: '720p', generateAudio: true }
    const lastFrame = path.resolve('src/assets/brand/hongbaoshu-welcome-closed.png')
    input.files = { lastFrame, firstFrame: file }
    fetchImpl.mockResolvedValueOnce(Response.json(record)).mockResolvedValueOnce(complete())
    const result = await requestVideo(input)
    expect(await result.response.text()).toBe('x')
    expect(result.usage).toEqual({ totalTokens: 201, completionTokens: 178 })
    const first = fetchImpl.mock.calls[0]![1]!
    expect(first.method).toBe('POST')
    expect(JSON.parse(String(first.body))).toEqual({
      model, background: true, store: true, stream: false,
      input: [
        { type: 'image', mime_type: 'image/png', data: readFileSync(file, 'base64') },
        { type: 'image', mime_type: 'image/png', data: readFileSync(lastFrame, 'base64') },
        { type: 'text', text: '玻璃瓶' },
      ],
      generation_config: { video_config: { task: 'image_to_video' } },
      response_format: { type: 'video', duration: '8s', aspect_ratio: '9:16', resolution: '720p', delivery: 'inline' },
    })
    expect(lifecycle.accepted).toHaveBeenCalledWith(record.id, lifecycle.submitting.mock.calls[0]![0])
    expect(lifecycle.progress.mock.calls).toEqual([['generating'], ['receiving']])
    await expect(resume({ config: config('google', { apiKeys: [{ ...key, apiKey: 'rotated' }] }) })).rejects.toThrow('凭据已变更')
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([createUrl, queryUrl])
    expect(fetchImpl.mock.calls[1]![1]?.body).toBeUndefined()
    for (const [, init] of fetchImpl.mock.calls) expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('test-key')
  })

  it('resumes Vertex by ID with the same credentials and no access to input files', async () => {
    const baseUrl = 'https://aiplatform.googleapis.com/v1/projects/hbs-test/locations/global/endpoints/openapi'
    const vertexUrl = 'https://aiplatform.googleapis.com/v1beta1/projects/hbs-test/locations/global/interactions'
    const { input, fetchImpl, resume } = fixture('google-vertex', 'google/' + model, { apiKeys: [key], baseUrl })
    input.files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => ['reference' + i, file]))
    input.params = { ...input.params, durationSec: 15, resolution: '4K' }
    fetchImpl.mockResolvedValueOnce(Response.json({ id: record.id })).mockRejectedValueOnce(new Error('opaque'))
    await expect(requestVideo(input)).rejects.toThrow('视频请求未能连接')
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))
    expect(body.model).toBe(model)
    expect(body.input).toHaveLength(7)
    expect(body.generation_config.video_config.task).toBe('reference_to_video')
    expect(body.response_format).toEqual([{ type: 'video', duration: '15s', resolution: '4k', delivery: 'inline' }])
    fetchImpl.mockResolvedValueOnce(complete())
    const result = await resume({ files: { firstFrame: 'no-longer-present' }, params: { model: input.params.model! } })
    expect(await result.response.text()).toBe('x')
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [vertexUrl, 'POST'], [vertexUrl + '/' + record.id, 'GET'], [vertexUrl + '/' + record.id, 'GET'],
    ])
    for (const [, init] of fetchImpl.mock.calls) expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('test-key')
  })

  it('reads high resolution results from the Google Files API after processing', async () => {
    const { input, fetchImpl } = fixture('google', model)
    const fileUrl = base + '/files/abc-123'
    input.params = { ...input.params, resolution: '1080p' }
    fetchImpl.mockResolvedValueOnce(complete({ uri: fileUrl + ':download?alt=media' }))
      .mockResolvedValueOnce(Response.json({ state: 'ACTIVE' })).mockResolvedValueOnce(delivered())
    expect(await (await requestVideo(input)).response.text()).toBe('test bytes')
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toMatchObject({
      input: [{ type: 'text', text: '玻璃瓶' }], response_format: { delivery: 'uri' },
    })
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([createUrl, fileUrl, fileUrl + ':download?alt=media'])
  })

  it.each([videoUrl, base + '/files/../models', 'files/a?key=leak', 'gs://bucket/file.mp4'])('never forwards a key to %s', async uri => {
    const { input, fetchImpl } = fixture('google', model)
    fetchImpl.mockResolvedValueOnce(complete({ uri }))
    await expect(requestVideo(input)).rejects.toThrow('视频下载地址不可用')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(new Headers(fetchImpl.mock.calls[0]![1]?.headers).get('x-goog-api-key')).toBe('test-key')
  })

  it('validates interpolation, references, duration and unsupported options before submission', async () => {
    const { input, fetchImpl, lifecycle } = fixture('google', model)
    for (const files of [{ lastFrame: file }, { firstFrame: file, reference0: file }, Object.fromEntries(Array.from({ length: 7 }, (_, i) => ['reference' + i, file]))]) {
      await expect(requestVideo({ ...input, files })).rejects.toThrow('Omni')
    }
    const invalid: VideoRequest['params'][] = [{ durationSec: 11 }, { durationSec: 1 }, { durationSec: 5.5 }, { seed: 0 }, { generateAudio: false }, { aspectRatio: '1:1' }, { resolution: '480p' }]
    for (const fields of invalid) {
      await expect(requestVideo({ ...input, files: { firstFrame: file, lastFrame: file }, params: { ...input.params, ...fields } })).rejects.toThrow('Omni')
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(lifecycle.submitting).not.toHaveBeenCalled()
  })

  it('does not mistake an SDK-only convenience field for successful REST output', async () => {
    const { input, fetchImpl, lifecycle } = fixture('google', model)
    fetchImpl.mockResolvedValueOnce(Response.json({ ...record, status: 'completed', output_video: { data: 'eA==' } }))
    await expect(requestVideo(input)).rejects.toThrow('视频结果不可用')
    expect(lifecycle.settled).toHaveBeenCalledWith('failed')
  })

  it('keeps raw errors private and refuses to consume another interaction', async () => {
    const { input, fetchImpl, lifecycle, resume } = fixture('google', model)
    fetchImpl.mockResolvedValueOnce(Response.json({ id: record.id })).mockResolvedValueOnce(Response.json({ ...record, id: 'other' }))
    await expect(requestVideo(input)).rejects.toThrow('视频任务编号不匹配')
    expect(lifecycle.settled).not.toHaveBeenCalled()
    fetchImpl.mockResolvedValueOnce(Response.json({ ...record, status: 'failed', errors: [{ message: 'secret' }] }))
    await expect(resume()).rejects.toThrow(/^视频生成未完成。$/)
    expect(lifecycle.settled).toHaveBeenCalledWith('failed')
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })
})

describe('Veo and compatible video endpoints', () => {
  it('blocks a new Developer Veo submission and queries only an already accepted legacy job', async () => {
    const model = 'veo-3.1-generate-001'
    const { input, fetchImpl, lifecycle } = fixture('google', model)
    await expect(requestVideo(input)).rejects.toThrow('不支持此视频模型')
    expect(fetchImpl).not.toHaveBeenCalled()
    const { identity } = bindVideoCredential(input, 'veo', () => ({}))
    const name = 'operations/sample'
    fetchImpl.mockResolvedValueOnce(Response.json({
      name, done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: videoUrl } }] } },
    }))
    await expect(requestVideo({ ...input, lifecycle: { ...lifecycle, resume: { id: name, identity } } })).rejects.toThrow('视频下载地址不可用')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://generativelanguage.googleapis.com/v1beta/operations/sample')
    expect(fetchImpl.mock.calls[0]![1]?.method).toBeUndefined()
    expect(new Headers(fetchImpl.mock.calls[0]![1]?.headers).get('x-goog-api-key')).toBe('test-key')
  })
  it('requires a known state when polling an ID-only relay receipt', async () => {
    const { input, fetchImpl, lifecycle } = fixture('local-7878', 'video', { baseUrl: 'http://127.0.0.1:7878/v1' })
    fetchImpl.mockResolvedValueOnce(Response.json({ id })).mockResolvedValueOnce(Response.json({ id }))
    await expect(requestVideo(input)).rejects.toThrow('无法确认视频任务状态')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(lifecycle.accepted).toHaveBeenCalledOnce()
    expect(lifecycle.settled).not.toHaveBeenCalled()
  })

  it('resumes a Vertex operation on its original native endpoint using only a query', async () => {
    const baseUrl = 'https://aiplatform.googleapis.com/v1/projects/hbs-test/locations/global/endpoints/openapi'
    const { input, fetchImpl, resume } = fixture('google-vertex', 'veo-3.1-generate-001', { apiKeys: [key], baseUrl })
    const name = 'projects/hbs-test/locations/global/publishers/google/models/veo-3.1-generate-001/operations/123'
    fetchImpl.mockResolvedValueOnce(Response.json({ name, done: true, response: { videos: [{ bytesBase64Encoded: 'eA==' }] } }))
    expect(await (await requestVideo(input)).response.text()).toBe('x')
    fetchImpl.mockResolvedValueOnce(Response.json({ name, done: true, response: { videos: [{ bytesBase64Encoded: 'eA==' }] } }))
    await resume()
    const model = baseUrl.replace('/endpoints/openapi', '/publishers/google/models/veo-3.1-generate-001')
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([model + ':predictLongRunning', model + ':fetchPredictOperation'])
    const poll = fetchImpl.mock.calls[1]![1]!
    expect(new Headers(poll.headers).get('x-goog-api-key')).toBe('test-key')
    expect(JSON.parse(String(poll.body))).toEqual({ operationName: name })
  })

  it('resumes a local video download without posting the original form or including credentials', async () => {
    const url = 'http://127.0.0.1:7878/v1'
    const { input, fetchImpl, resume, lifecycle } = fixture('local-7878', 'video', { baseUrl: url })
    fetchImpl.mockResolvedValueOnce(Response.json({ id, status: 'completed' })).mockResolvedValueOnce(new Response('', { status: 503 }))
    await expect(requestVideo(input)).rejects.toThrow('HTTP 503')
    fetchImpl.mockResolvedValueOnce(Response.json({ id, status: 'completed' })).mockResolvedValueOnce(delivered())
    await resume()
    const task = url + '/videos/' + id
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([url + '/videos', task + '/content', task, task + '/content'])
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    for (const [, init] of fetchImpl.mock.calls) {
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
      expect(init?.redirect).toBe('error')
    }
    expect(lifecycle.settled).not.toHaveBeenCalled()
  })
})
