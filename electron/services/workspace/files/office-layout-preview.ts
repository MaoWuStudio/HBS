// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { ToolExecutionContext, ResolvedToolExecutionPath } from '@shared/tools/toolExecutionContext'
import type { ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { officeLayoutKind, type OfficeLayoutPreview, type OfficeLayoutPreviewOptions } from '@shared/workspace/officeLayoutPreview'
import { withCheckedHostReadableFileAsync } from '../../sandbox/filesystem/host-authorized-file-read'
import { readChatAttachmentPreviewTarget } from '../../persistence/chat-attachment-preview-target'
import { readChatAttachmentBytes } from '../../persistence/chat-stored-file'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { issueWorkbenchMediaPreviewUrl } from '../media/workbench-media-preview-registry'
import { createOfficeLayoutEngineRunner, type OfficeLayoutEngineRunner } from './office-layout-engine'

interface SourceSnapshot { name: string; bytes: Buffer }
interface RenderedFile { pdf: string; hash: string }
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
function cancelled(): Error { const error = new Error('已取消版式预览。'); error.name = 'AbortError'; return error }

/** A viewer can detach immediately; the bounded private conversion can populate cache. */
function subscribe<T>(job: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelled())
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelled())
    signal.addEventListener('abort', abort, { once: true })
    void job.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function readOfficeLayoutOptions(value: unknown): OfficeLayoutPreviewOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('版式预览请求无效。')
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !['requestId', 'refresh'].includes(key))
    || typeof input.requestId !== 'string' || !input.requestId.trim() || /[\0\r\n]/u.test(input.requestId)
    || input.refresh !== undefined && typeof input.refresh !== 'boolean') throw new TypeError('版式预览请求无效。')
  return { requestId: input.requestId, refresh: input.refresh === true }
}

export class OfficeLayoutPreviewService {
  private readonly jobs = new Map<string, { promise: Promise<RenderedFile>; readers: Set<symbol>; controller: AbortController }>()
  private readonly cache = new Map<string, RenderedFile>()
  constructor(private readonly root: string, private readonly runner: OfficeLayoutEngineRunner) {}

  private async render(read: () => Promise<SourceSnapshot>, options: OfficeLayoutPreviewOptions, signal: AbortSignal): Promise<OfficeLayoutPreview> {
    if (signal.aborted) throw cancelled()
    const source = await read(), kind = officeLayoutKind(source.name)
    if (!kind) throw new Error('此格式暂不支持版式预览，可继续使用内容视图或系统应用。')
    const resolved = await subscribe(this.runner.resolve(kind), signal)
    const sourceHash = hash(source.bytes)
    const key = hash(JSON.stringify([sourceHash, source.name, resolved.engine.id, resolved.fingerprint]))
    if (signal.aborted) throw cancelled()
    let job = this.jobs.get(key)
    let cached = !options.refresh && !job ? this.cache.get(key) : undefined
    const indexPath = path.join(this.root, `${key}.json`)
    if (!options.refresh && !cached && !job) {
      try {
        const entry: unknown = JSON.parse(await fsp.readFile(indexPath, 'utf8'))
        if (entry && typeof entry === 'object' && 'directory' in entry && typeof entry.directory === 'string'
          && /^render-[a-zA-Z0-9]+$/u.test(entry.directory) && 'hash' in entry && typeof entry.hash === 'string' && /^[a-f0-9]{64}$/u.test(entry.hash)) {
          const directory = path.join(this.root, entry.directory)
          if (!(await fsp.lstat(directory)).isSymbolicLink()) cached = { pdf: path.join(directory, 'preview.pdf'), hash: entry.hash }
        }
      } catch { /* A missing or unreadable cache index does not prevent a new preview. */ }
    }
    if (cached) {
      try { if (hash(await fsp.readFile(cached.pdf)) !== cached.hash) cached = undefined }
      catch { cached = undefined }
    }
    job = this.jobs.get(key) ?? job
    if (job) cached = undefined
    if (!cached && !job) {
      const readers = new Set<symbol>()
      const controller = new AbortController()
      const conversionSignal = controller.signal
      const promise = (async () => {
        await fsp.mkdir(this.root, { recursive: true })
        conversionSignal.throwIfAborted()
        const directory = await fsp.mkdtemp(path.join(this.root, 'render-'))
        const input = path.join(directory, path.basename(source.name))
        const output = path.join(directory, 'preview.pdf')
        let completed = false
        try {
          await fsp.writeFile(input, source.bytes, { flag: 'wx' })
          await resolved.render(input, output, conversionSignal)
          conversionSignal.throwIfAborted()
          const pdf = await fsp.readFile(output)
          if (!pdf.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new Error('转换没有生成有效的 PDF，原文件未修改。')
          const result = { pdf: output, hash: hash(pdf) }
          const stagedIndex = path.join(directory, 'cache.json')
          try {
            await fsp.writeFile(stagedIndex, JSON.stringify({ directory: path.basename(directory), hash: result.hash }))
            conversionSignal.throwIfAborted()
            await fsp.rename(stagedIndex, indexPath)
          } catch (error) {
            conversionSignal.throwIfAborted()
            console.warn('版式预览缓存索引写入失败：', error)
          }
          this.cache.set(key, result)
          completed = true
          return result
        } finally {
          await fsp.unlink(input).catch(() => undefined)
          if (!completed) await fsp.rm(directory, { recursive: true, force: true }).catch(() => undefined)
        }
      })()
      job = { promise, readers, controller }
      this.jobs.set(key, job)
      const tracked = job
      void promise.then(() => { if (this.jobs.get(key) === tracked) this.jobs.delete(key) }, () => { if (this.jobs.get(key) === tracked) this.jobs.delete(key) })
    }
    const reader = Symbol()
    job?.readers.add(reader)
    let output: RenderedFile
    try {
      output = cached ?? await subscribe(job!.promise, signal)
    } finally {
      if (job) {
        job.readers.delete(reader)
        if (signal.aborted && !job.readers.size && this.jobs.get(key) === job) {
          this.jobs.delete(key)
          job.controller.abort(cancelled())
        }
      }
    }
    if (signal.aborted) throw cancelled()
    // A cached PDF never substitutes source authority. Re-read through the owner,
    // including retained attachment visibility, before issuing a media capability.
    const current = await read()
    if (current.name !== source.name || hash(current.bytes) !== sourceHash) throw new Error('文件已发生变化，请刷新版式预览。')
    if (signal.aborted) throw cancelled()
    const descriptor = fs.openSync(output.pdf, 'r')
    try {
      return { previewUrl: issueWorkbenchMediaPreviewUrl({ descriptor, absolutePath: output.pdf, displayName: `${path.parse(source.name).name}.pdf` }), sourceHash, engine: resolved.engine, cached: Boolean(cached) }
    } finally { fs.closeSync(descriptor) }
  }

  workspace(input: { context: ToolExecutionContext; target: ResolvedToolExecutionPath; options: OfficeLayoutPreviewOptions; signal: AbortSignal }) {
    return this.render(() => withCheckedHostReadableFileAsync({ context: input.context, target: input.target,
      read: async ({ descriptor }) => ({ name: path.basename(input.target.absolutePath), bytes: fs.readFileSync(descriptor) }),
    }), input.options, input.signal)
  }

  attachment(source: ChatAttachmentPreviewSource, options: OfficeLayoutPreviewOptions, signal: AbortSignal) {
    return this.render(async () => {
      const original = readChatAttachmentPreviewTarget(source)
      return { name: original.name, bytes: await readChatAttachmentBytes(original) }
    }, options, signal)
  }
}

let current: { root: string; service: OfficeLayoutPreviewService } | undefined
export function getOfficeLayoutPreviewService(): OfficeLayoutPreviewService {
  const root = path.join(resolveAppStorageBaseDir(), '.cache', 'office-layout-preview')
  if (!current || current.root !== root) current = { root, service: new OfficeLayoutPreviewService(root, createOfficeLayoutEngineRunner()) }
  return current.service
}
