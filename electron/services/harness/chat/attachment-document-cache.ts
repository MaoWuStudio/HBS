// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { isJsonObject, type JsonObject } from '@hongbaoshu/harness-core'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { MediaToolingService } from '../../workspace/media/media-tooling'
import { readWorkspaceTextCharacterWindowFromDescriptor, readWorkspaceTextEncodingFromDescriptor, type WorkspaceTextEncoding } from '../../workspace/files/workspace-text-codec'

type Format = 'pdf_text' | 'zip_entries' | 'zip_entry_text' | 'zip_entry_bytes'
interface Page { file: string; start: number; end: number; withoutText: boolean }
interface ZipEntry { file: string; byteLength: number; encoding?: WorkspaceTextEncoding }
interface Job { controller: AbortController; readers: Set<symbol>; result: Promise<JsonObject> }
interface Source {
  sessionId: string; generation: number; hash: string; closed: boolean; failed: boolean
  controller: AbortController; ready: Promise<{ directory: string; original: string }>
  jobs: Map<string, Job>; tail: Promise<unknown>
  pages: Page[]; pageCount?: number; guidance?: string
  entries: Map<string, ZipEntry>
}
interface Session { generation: number; sources: Map<string, Source> }
interface ReadInput {
  sessionId: string; generation: number; attachmentId: string; contentHash: string; bytes: Buffer
  format: Format; offset: number; length: number; entry?: string; signal: AbortSignal
}

function cancelled(): Error { return new Error('Attachment read cancelled or its session authority was revoked.') }
function alive(source: Source, signal?: AbortSignal): void {
  signal?.throwIfAborted()
  if (source.closed || getMainSessionRuntimeAuthorityGeneration(source.sessionId) !== source.generation) throw cancelled()
}
function count(value: unknown, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) throw new TypeError('Attachment document helper returned invalid coordinates.')
  return Number(value)
}
function object(value: unknown): JsonObject {
  if (!isJsonObject(value)) throw new TypeError('Attachment document helper returned an invalid result.')
  return value
}
const remove = (directory: string) => fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })

/** Each run has a private namespace. Old runs are never read, and a live PID's
 * directory is never cleaned by another instance (including PID reuse). */
async function prepareRun(root: string): Promise<string> {
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  for (const item of await fs.readdir(root, { withFileTypes: true })) {
    const match = /^run-(\d+)-[a-f0-9-]{36}$/u.exec(item.name)
    if (!match || !item.isDirectory() || item.isSymbolicLink()) continue
    let dead = false
    try { process.kill(Number(match[1]), 0) }
    catch (error) { dead = (error as NodeJS.ErrnoException).code === 'ESRCH' }
    if (dead) await remove(path.join(root, item.name)).catch(reportCleanupError)
  }
  const directory = path.join(root, `run-${process.pid}-${randomUUID()}`)
  await fs.mkdir(directory, { mode: 0o700 })
  return directory
}

class AttachmentDocumentCache {
  readonly sessions = new Map<string, Session>()
  readonly ready: Promise<string>
  private readonly cleanups = new Set<Promise<void>>()
  private closed = false

  constructor(readonly root: string) {
    this.ready = prepareRun(root)
    // Startup cleanup is also used when no attachment is subsequently opened.
    void this.ready.catch(() => undefined)
  }

  private retire(source: Source): Promise<void> {
    source.closed = true
    source.controller.abort(cancelled())
    const cleanup = (async () => {
      await source.tail.catch(() => undefined)
      const paths = await source.ready.catch(() => undefined)
      if (paths) await remove(paths.directory)
    })()
    this.cleanups.add(cleanup)
    void cleanup.then(() => this.cleanups.delete(cleanup), () => this.cleanups.delete(cleanup))
    return cleanup
  }

  clear(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    return completeCleanups([...session?.sources.values() ?? []].map(source => this.retire(source)))
  }

  async close(): Promise<void> {
    this.closed = true
    const pending = [...this.sessions.keys()].map(sessionId => this.clear(sessionId))
    const results = await Promise.allSettled([...pending, ...this.cleanups])
    const directory = await this.ready.catch(() => undefined)
    if (directory) results.push(...await Promise.allSettled([remove(directory)]))
    reportCleanupFailures(results)
  }

  private source(input: ReadInput): Source {
    if (this.closed) throw cancelled()
    let session = this.sessions.get(input.sessionId)
    if (session && session.generation !== input.generation) {
      void this.clear(input.sessionId).catch(reportCleanupError)
      session = undefined
    }
    if (!session) {
      session = { generation: input.generation, sources: new Map() }
      this.sessions.set(input.sessionId, session)
    }
    let source = session.sources.get(input.attachmentId)
    if (source && (source.hash !== input.contentHash || source.failed)) {
      session.sources.delete(input.attachmentId)
      void this.retire(source).catch(reportCleanupError)
      source = undefined
    }
    if (!source) {
      const created: Source = {
        sessionId: input.sessionId, generation: input.generation, hash: input.contentHash,
        closed: false, failed: false, controller: new AbortController(),
        ready: Promise.resolve({ directory: '', original: '' }), jobs: new Map(), tail: Promise.resolve(), pages: [], entries: new Map(),
      }
      created.ready = this.ready.then(async run => {
        alive(created)
        const directory = await fs.mkdtemp(path.join(run, 'attachment-'))
        try {
          alive(created)
          const original = path.join(directory, 'original.bin')
          await fs.writeFile(original, input.bytes, { flag: 'wx', mode: 0o600, signal: created.controller.signal })
          alive(created)
          return { directory, original }
        } catch (error) { await remove(directory); throw error }
      }).catch(error => { created.failed = true; throw error })
      void created.ready.catch(() => undefined)
      session.sources.set(input.attachmentId, created)
      source = created
    }
    return source
  }

  read(input: ReadInput): Promise<JsonObject> {
    input.signal.throwIfAborted()
    const source = this.source(input)
    alive(source)
    const key = JSON.stringify([input.format, input.entry, input.offset, input.length])
    let job = source.jobs.get(key)
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, source.controller.signal])
      const result = source.tail.catch(() => undefined).then(async () => {
        alive(source, signal)
        const paths = await source.ready
        alive(source, signal)
        return readProjection(source, paths, input, signal)
      })
      job = { controller, readers: new Set(), result }
      source.jobs.set(key, job)
      source.tail = result.then(() => undefined, () => undefined)
      const captured = job
      void result.then(() => { if (source.jobs.get(key) === captured) source.jobs.delete(key) }, () => { if (source.jobs.get(key) === captured) source.jobs.delete(key) })
    }
    const shared = job, token = Symbol()
    shared.readers.add(token)
    return new Promise((resolve, reject) => {
      const detach = () => {
        input.signal.removeEventListener('abort', abort)
        shared.readers.delete(token)
        if (!shared.readers.size) shared.controller.abort(cancelled())
      }
      const abort = () => { detach(); reject(input.signal.reason ?? cancelled()) }
      input.signal.addEventListener('abort', abort, { once: true })
      void shared.result.then(value => { detach(); resolve(value) }, error => { detach(); reject(error) })
      if (input.signal.aborted) abort()
    })
  }
}

const utf8: WorkspaceTextEncoding = { encoding: 'utf-8', encodingSource: 'utf8', encodingConfidence: 'high' }
function textWindow(file: string, offset: number, length: number, encoding: WorkspaceTextEncoding) {
  const descriptor = openSync(file, 'r')
  try { return readWorkspaceTextCharacterWindowFromDescriptor(descriptor, offset, length, encoding) }
  finally { closeSync(descriptor) }
}

function pdfWindow(source: Source, offset: number, length: number): JsonObject {
  const end = offset + length
  const last = source.pages.findIndex(page => page.end > end)
  const inspected = last < 0 ? source.pages.length : last + 1
  let text = ''
  for (const page of source.pages) {
    if (page.start >= end) break
    if (page.end <= offset) continue
    const from = Math.max(offset, page.start)
    text += textWindow(page.file, from - page.start, Math.min(end, page.end) - from, utf8).content
  }
  return { text, offset, nextOffset: end < (source.pages.at(-1)?.end ?? 0) ? end : null,
    pageCount: source.pageCount!, textLayerOnly: true,
    textLayer: { scannedPages: inspected, complete: inspected === source.pageCount, pagesWithoutText: source.pages.slice(0, inspected).flatMap((page, index) => page.withoutText ? [index + 1] : []) },
    guidance: source.guidance!,
  }
}

async function readProjection(source: Source, paths: { directory: string; original: string }, input: ReadInput, signal: AbortSignal): Promise<JsonObject> {
  const { format, offset, length, entry } = input
  let characters = source.pages.at(-1)?.end ?? 0
  if (format === 'pdf_text' && source.pageCount !== undefined) {
    try {
      const cached = pdfWindow(source, offset, length)
      if (characters > offset + length || source.pages.length === source.pageCount) return cached
    }
    catch (error) {
      const missing = error as NodeJS.ErrnoException
      if (missing.code !== 'ENOENT') throw error
      const index = source.pages.findIndex(page => page.file === missing.path)
      source.pages.splice(Math.max(0, index))
      characters = source.pages.at(-1)?.end ?? 0
    }
  }
  const cachedEntry = entry === undefined ? undefined : source.entries.get(entry)
  if (cachedEntry && (format === 'zip_entry_text' || format === 'zip_entry_bytes')) {
    try {
      const descriptor = openSync(cachedEntry.file, 'r')
      try {
        if (format === 'zip_entry_text') {
          if (!cachedEntry.encoding) throw new Error('ZIP entry has no recognized text encoding. Use format=zip_entry_bytes for its exact bytes.')
          return { entry: entry!, byteLength: cachedEntry.byteLength, ...readWorkspaceTextCharacterWindowFromDescriptor(descriptor, offset, length, cachedEntry.encoding) }
        }
        const bytes = Buffer.alloc(Math.min(length, Math.max(0, cachedEntry.byteLength - offset)))
        let consumed = 0
        while (consumed < bytes.length) {
          const size = readSync(descriptor, bytes, consumed, bytes.length - consumed, offset + consumed)
          if (!size) throw new Error('Cached ZIP entry ended before its declared size.')
          consumed += size
        }
        return { entry: entry!, byteLength: cachedEntry.byteLength, offset, nextOffset: offset + bytes.length < cachedEntry.byteLength ? offset + bytes.length : null, content: bytes.toString('base64'), encoding: 'base64' }
      } finally { closeSync(descriptor) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      source.entries.delete(entry!)
    }
  }
  // Temporary-file cleanup is a cache miss, not lost attachment authority.
  // Only storage absence is recovered here; parser failures are returned as-is.
  try { await fs.access(paths.original) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    alive(source, signal)
    await fs.mkdir(paths.directory, { recursive: true, mode: 0o700 })
    await fs.writeFile(paths.original, input.bytes, { flag: 'wx', mode: 0o600, signal })
  }
  alive(source, signal)
  const directory = await fs.mkdtemp(path.join(paths.directory, 'projection-'))
  let retained = false
  try {
    alive(source, signal)
    const output = path.join(directory, 'entry.bin')
    const result = object(await new MediaToolingService().readChatAttachmentDocument({
      absolutePath: paths.original, format, offset: format === 'pdf_text' ? 0 : offset,
      length: format === 'pdf_text' ? Math.max(1, offset + length - characters) : length, signal,
      ...(entry === undefined ? {} : { entry }),
      ...(format === 'zip_entry_text' || format === 'zip_entry_bytes' ? { entryOutputPath: output } : {}),
      ...(format === 'pdf_text' ? { pdfStartPage: source.pages.length, pdfOutputDirectory: directory } : {}),
    }))
    alive(source, signal)
    if (format === 'pdf_text') {
      const pageCount = count(result.pageCount)
      if (!Array.isArray(result.pages) || typeof result.guidance !== 'string'
        || source.pageCount !== undefined && pageCount !== source.pageCount) throw new TypeError('Invalid PDF cache projection.')
      let end = characters
      const pages: Page[] = []
      for (const [index, raw] of result.pages.entries()) {
        const page = object(raw), number = source.pages.length + index + 1
        if (page.number !== number || number > pageCount || typeof page.withoutText !== 'boolean') throw new TypeError('Invalid PDF cache page.')
        const file = path.join(directory, `page-${number}.txt`)
        const stat = await fs.lstat(file)
        if (!stat.isFile() || stat.isSymbolicLink()) throw new TypeError('Invalid PDF cache file.')
        const start = end
        end += count(page.characters, 1)
        pages.push({ file, start, end, withoutText: page.withoutText })
      }
      if (source.pages.length + pages.length !== pageCount && end <= offset + length) throw new TypeError('Incomplete PDF cache window.')
      alive(source, signal)
      source.pages.push(...pages); source.pageCount = pageCount; source.guidance = result.guidance
      retained = true
      return pdfWindow(source, offset, length)
    }
    if (format === 'zip_entry_text') {
      const byteLength = count(result.byteLength)
      const stat = await fs.lstat(output)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== byteLength || result.entry !== entry) throw new TypeError('Invalid ZIP cache projection.')
      const descriptor = openSync(output, 'r')
      let encoding: WorkspaceTextEncoding | null
      try { encoding = readWorkspaceTextEncodingFromDescriptor(descriptor) } finally { closeSync(descriptor) }
      alive(source, signal)
      source.entries.set(entry!, { file: output, byteLength, ...(encoding ? { encoding } : {}) })
      retained = true
      if (!encoding) throw new Error('ZIP entry has no recognized text encoding. Use format=zip_entry_bytes for its exact bytes.')
      return { entry: entry!, byteLength, ...textWindow(output, offset, length, encoding) }
    }
    if (format === 'zip_entry_bytes') return { ...result, content: (await fs.readFile(output, { signal })).toString('base64'), encoding: 'base64' }
    return result
  } finally { if (!retained) await remove(directory) }
}

function reportCleanupError(error: unknown): void { console.error('[Attachment document cache] Cleanup failed:', error) }
function reportCleanupFailures(results: PromiseSettledResult<void>[]): void {
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
  if (errors.length) throw new AggregateError(errors, 'Attachment document cache cleanup failed.')
}
async function completeCleanups(work: Promise<void>[]): Promise<void> { reportCleanupFailures(await Promise.allSettled(work)) }
let current: AttachmentDocumentCache | undefined
let accepting = true
const retiring = new Set<Promise<void>>()
function retire(cache: AttachmentDocumentCache): Promise<void> {
  const work = cache.close()
  retiring.add(work)
  void work.then(() => retiring.delete(work), () => retiring.delete(work))
  return work
}
function owner(): AttachmentDocumentCache {
  if (!accepting) throw cancelled()
  const profile = createHash('sha256').update(resolveAppStorageBaseDir()).digest('hex')
  const root = path.join(tmpdir(), `hbs-chat-attachment-cache-${profile}`)
  if (current?.root !== root) {
    if (current) void retire(current).catch(reportCleanupError)
    current = new AttachmentDocumentCache(root)
  }
  return current
}

export function initializeAttachmentDocumentCache(): void {
  accepting = true
  void owner().ready.catch(reportCleanupError)
}
export function readAttachmentDocumentProjection(input: ReadInput): Promise<JsonObject> { return owner().read(input) }
export function clearAttachmentDocumentCacheForSession(sessionId: string): Promise<void> { return current?.clear(sessionId) ?? Promise.resolve() }
export async function shutdownAttachmentDocumentCache(): Promise<void> {
  accepting = false
  const cache = current; current = undefined
  await completeCleanups([...(cache ? [retire(cache)] : []), ...retiring])
}
