// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { matchesComfyFiles, type ComfyWorkflow } from '@shared/contracts/localMedia'
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import { isExtensionRecord as record } from '../extensions/extension-validation'
import { localEndpoint } from '../providers/local/runtime-options'

// https://github.com/Comfy-Org/ComfyUI/blob/master/comfy_api/latest/_ui.py
const outputsByKind = {
  image: { field: 'images', extension: /\.(png|jpe?g|webp|gif)$/iu, mime: /^image\//u },
  video: { field: 'images', extension: /\.(mp4|webm)$/iu, mime: /^video\//u },
  audio: { field: 'audio', extension: /\.(wav|mp3|flac|ogg|opus|m4a|aac)$/iu, mime: /^(audio\/|application\/ogg$)/u },
  model3d: { field: '3d', extension: /\.glb$/iu, mime: /^model\/gltf-binary$/u },
}
type Media = keyof typeof outputsByKind
interface WorkflowRequest {
  workflow: ComfyWorkflow
  kind: Media
  baseUrl: unknown
  apiKey: string
  send: typeof fetch
  signal: AbortSignal
  params: Readonly<Record<string, unknown>>
  /** Already resolved by the host, never taken from invocation parameters. */
  files?: Readonly<Record<string, string | Blob>>
  resume?: string | undefined
  /** Authorize the first POST once. Recheck the grant before each subsequent transfer. */
  beforeSubmit(url: string): Promise<void | (() => void)>
  beforePrompt?(): void
  accepted(id: string): void
  progress?(phase: 'queued' | 'generating' | 'receiving'): void
}

/** Transport interruptions have no terminal state and must keep the original receipt. */
export class ComfyWorkflowError extends Error {
  constructor(readonly state: 'invalid' | 'failed' | 'expired', message: string) { super(message) }
}

function bindPrompt({ workflow, params, files, kind }: WorkflowRequest) {
  if (!matchesComfyFiles(workflow, Object.keys(files ?? {}))) {
    throw new ComfyWorkflowError('invalid', '提供的素材与 ComfyUI 模板需要的图像输入不匹配。')
  }
  const graph = structuredClone(workflow.graph)
  const values: Record<string, unknown> = { ...params }
  delete values.model
  const dimension = kind === 'video' ? 'resolution' : 'size'
  const pixels = values[dimension]
  if (typeof pixels === 'string' && /^[1-9]\d*[xX×][1-9]\d*$/u.test(pixels)
    && !Object.hasOwn(workflow.bindings, dimension)
    && Object.hasOwn(workflow.bindings, 'width') && Object.hasOwn(workflow.bindings, 'height')) {
    const [width, height] = pixels.split(/[xX×]/u).map(Number)
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) throw new ComfyWorkflowError('invalid', 'ComfyUI 像素尺寸无效。')
    Object.assign(values, { width, height })
    delete values[dimension]
  }
  // 3D calls supply one of a prompt or an image. In image mode leave any saved conditioning text untouched.
  const imageOnly = kind === 'model3d' && files?.sourceImage && params.prompt === undefined
  if (!imageOnly && (typeof params.prompt !== 'string' || !params.prompt.trim())) {
    throw new ComfyWorkflowError('invalid', 'ComfyUI 工作流缺少提示词。')
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue
    if (!Object.hasOwn(workflow.bindings, key)
      || typeof value !== 'string' && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) {
      throw new ComfyWorkflowError('invalid', 'ComfyUI 工作流未绑定此参数或类型不符，请检查 ' + key + '。')
    }
    const [node, input] = workflow.bindings[key]!
    graph[node]!.inputs[input] = value
  }
  return graph
}

function promptId(id: unknown) {
  if (typeof id !== 'string' || !/^[\w.-]+$/u.test(id) || id === '.' || id === '..') throw new Error('ComfyUI 任务编号无效。')
  return id
}

function validSegment(part: unknown): part is string {
  return typeof part === 'string' && !!part.trim() && part.trim() !== '.' && part.trim() !== '..' && !/[\\/:\0\r\n]/u.test(part)
}

function folder(value: unknown) {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string') return
  const segments = value.split(/[\\/]/u)
  return segments.every(validSegment) ? segments.join('/') : undefined
}

async function uploadForm(source: string | Blob) {
  const image = typeof source === 'string'
    ? await openAsBlob(source, { type: inferPreviewMimeTypeFromPath(source) }).catch(() => {
      throw new ComfyWorkflowError('invalid', '无法读取已授权的 ComfyUI 素材，未提交工作流。')
    }) : source
  if (!image.size || !/^image\/(png|jpeg|webp|gif)$/u.test(image.type)) {
    throw new ComfyWorkflowError('invalid', '请使用非空的 PNG、JPEG、WebP 或 GIF 素材。')
  }
  const form = new FormData()
  form.append('type', 'input')
  form.append('image', image, randomUUID() + '.' + image.type.slice('image/'.length))
  return form
}

function uploadedImage(value: Record<string, unknown>) {
  const subfolder = folder(value.subfolder)
  if (value.type !== 'input' || !validSegment(value.name) || !outputsByKind.image.extension.test(value.name) || subfolder === undefined) {
    throw new ComfyWorkflowError('failed', 'ComfyUI 上传回执中的素材位置无效，未提交工作流。')
  }
  return subfolder ? subfolder + '/' + value.name : value.name
}

function outputItems(workflow: ComfyWorkflow, kind: Media, outputs: unknown): unknown[] {
  const { node, field = outputsByKind[kind].field, index = 0 } = workflow.output
  const output = record(outputs) && Object.hasOwn(outputs, node) && outputs[node]
  const list = record(output) && Object.hasOwn(output, field) && output[field]
  if (!Array.isArray(list) || index >= list.length) throw new ComfyWorkflowError('failed', 'ComfyUI 未返回指定节点的成品，请检查输出节点、字段和序号。')
  return list.slice(index)
}

function outputQuery(kind: Media, item: unknown) {
  if (!record(item)) throw new ComfyWorkflowError('failed', 'ComfyUI 未返回指定节点的成品，请检查输出节点、字段和序号。')
  const { filename, type, metadata } = item
  const subfolder = folder(item.subfolder)
  if (type !== 'output' || !validSegment(filename) || subfolder === undefined
    || record(metadata) && metadata.kind !== undefined && metadata.kind !== kind && !(kind === 'model3d' && metadata.kind === '3d')
    || !outputsByKind[kind].extension.test(filename)) {
    throw new ComfyWorkflowError('failed', 'ComfyUI 输出位置或媒体格式与工作流用途不符。')
  }
  const duration = record(metadata) && metadata.duration
  return {
    filename,
    query: new URLSearchParams({ filename, subfolder, type }),
    ...(kind === 'video' && typeof duration === 'number' && Number.isFinite(duration) && duration > 0 && { durationSec: duration }),
  }
}

// https://docs.comfy.org/development/comfyui-server/comms_routes
// The graph ID and output node are independent. A SaveVideo node can also return an "images" list.
async function runComfyWorkflow(input: WorkflowRequest) {
  const { signal, send, apiKey, workflow, kind, progress } = input
  signal.throwIfAborted()
  const base = localEndpoint(input.baseUrl)
  const request = async (path: string, body?: string | FormData) => {
    signal.throwIfAborted()
    let response: Response
    try {
      response = await send(base + path, {
        signal, redirect: 'error', credentials: 'omit',
        headers: { ...(apiKey && { Authorization: 'Bearer ' + apiKey }), ...(typeof body === 'string' && { 'Content-Type': 'application/json' }) },
        ...(body && { method: 'POST', body }),
      })
    } catch {
      signal.throwIfAborted()
      throw new Error('ComfyUI 连接中断，请先核对原任务状态。')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (path.startsWith('/view?') && response.status === 404) {
        throw new ComfyWorkflowError('expired', 'ComfyUI 保留了任务记录，但找不到原成品。未重新提交。')
      }
      if (path === '/prompt' && response.status === 400) {
        throw new ComfyWorkflowError('failed', 'ComfyUI 拒绝了工作流，请检查节点是否已安装、模型文件和输入连线。')
      }
      throw new Error('ComfyUI 服务返回 HTTP ' + response.status)
    }
    return response
  }
  const read = async (path: string, body?: string | FormData) => {
    const value: unknown = await (await request(path, body)).json().catch(() => null)
    if (!record(value)) throw new Error('ComfyUI 任务回执无效。')
    return value
  }

  let id: string
  if (input.resume !== undefined) {
    id = promptId(input.resume)
  } else {
    const graph = bindPrompt(input)
    const files = Object.entries(input.files ?? {})
    const check = await input.beforeSubmit(base + (files.length ? '/upload/image' : '/prompt'))
    // Independent mask nodes consume the original mask. /upload/mask would merge its alpha into another image.
    for (const [key, source] of files) {
      signal.throwIfAborted()
      const [node, slot] = workflow.files![key]!
      const form = await uploadForm(source)
      check?.()
      try {
        graph[node]!.inputs[slot] = uploadedImage(await read('/upload/image', form))
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof ComfyWorkflowError) throw error
        throw new ComfyWorkflowError('failed', 'ComfyUI 素材上传失败，未提交工作流。')
      }
    }
    const body = JSON.stringify({ prompt: graph })
    signal.throwIfAborted()
    check?.()
    input.beforePrompt?.()
    id = promptId((await read('/prompt', body)).prompt_id)
    input.accepted(id)
  }
  const history = async () => {
    const value = await read('/history/' + encodeURIComponent(id))
    if (Object.hasOwn(value, id)) {
      const job = value[id]
      if (!record(job) || !record(job.status) || Array.isArray(job.prompt) && job.prompt[1] !== id) {
        throw new Error('ComfyUI 历史任务回执无效。')
      }
      if (job.status.status_str === 'error') throw new ComfyWorkflowError('failed', 'ComfyUI 工作流执行失败，请检查服务端节点日志。')
      if (job.status.completed !== true || job.status.status_str !== 'success') throw new Error('无法确认 ComfyUI 执行状态。')
      return outputItems(workflow, kind, job.outputs)
    }
    if (Object.keys(value).length) throw new Error('ComfyUI 任务编号不匹配。')
    return undefined
  }
  let output = await history()
  while (!output) {
    const queue = await read('/queue')
    const contains = (rows: unknown) => {
      if (!Array.isArray(rows) || !rows.every(row => Array.isArray(row) && typeof row[1] === 'string')) {
        throw new Error('无法确认 ComfyUI 队列状态。')
      }
      return rows.some(row => row[1] === id)
    }
    const running = contains(queue.queue_running)
    if (!running && !contains(queue.queue_pending)) {
      // The job may have completed between the history and queue reads.
      output = await history()
      if (!output) throw new ComfyWorkflowError('expired', 'ComfyUI 队列和历史中均找不到原任务，服务可能已重启。未重新提交。')
      break
    }
    progress?.(running ? 'generating' : 'queued')
    await delay(1500, undefined, { signal })
    output = await history()
  }
  progress?.('receiving')
  return { items: output, async download(item: unknown) {
    const file = outputQuery(kind, item)
    const response = await request('/view?' + file.query.toString())
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (type && type !== 'application/octet-stream' && !outputsByKind[kind].mime.test(type)) {
      await response.body?.cancel().catch(() => {})
      throw new ComfyWorkflowError('failed', 'ComfyUI 下载的成品类型与所选用途不符。')
    }
    // The receiving service still validates the actual bytes before delivery.
    return { response, durationSec: file.durationSec, filename: file.filename }
  } }
}

export async function requestComfyMedia(input: WorkflowRequest) {
  const job = await runComfyWorkflow(input)
  return job.download(job.items[0])
}

/** Read only the bound batch, starting at the template's selected output. Never resubmit a failed download. */
export async function requestComfyImages(input: WorkflowRequest & { kind: 'image' }, count: number) {
  const job = await runComfyWorkflow(input)
  const results: Array<Buffer | undefined> = []
  for (const item of job.items.slice(0, count)) {
    try {
      const { response } = await job.download(item)
      results.push(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      input.signal.throwIfAborted()
      if (count === 1) throw error
      results.push(undefined)
    }
  }
  return results
}
