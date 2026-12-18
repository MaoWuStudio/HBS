// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { appendFile, mkdir, open, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { ProviderResponseRecordingStatus } from '@shared/providers/providerResponseRecording'

export interface ResponseRecordingManifest {
  schemaVersion: 1
  id: string
  sessionId: string
  turnId: string
  requestId?: string
  provider: 'google' | 'google-vertex'
  model?: string
  startedAt: string
  endedAt?: string
  status: ProviderResponseRecordingStatus
  endReason?: string
  endpoint?: string
  requestBodySha256?: string
  requestParameters?: Readonly<Record<string, string | number | boolean>>
  stream?: boolean
  responseStatus?: number
  responseContentType?: string
  providerRequestId?: string
  bodyFile?: string
  recordedBytes: number
  receivedBytes: number
  redactions: number
  sha256?: string
  sseDone?: boolean
  transportEof?: boolean
  error?: string
}

/** Retains only a possible credential suffix between chunks; response bytes sent to the SDK are untouched. */
class CredentialRedactor {
  private pending = Buffer.alloc(0)
  private readonly secrets: Buffer[]
  private readonly keep: number
  replacements = 0
  constructor(secrets: readonly string[]) {
    this.secrets = [...new Set(secrets.filter(Boolean))].map(secret => Buffer.from(secret))
    this.keep = Math.max(0, ...this.secrets.map(secret => secret.length - 1))
  }
  push(chunk: Uint8Array, final = false): Buffer {
    const value = Buffer.concat([this.pending, chunk])
    const end = final ? value.length : Math.max(0, value.length - this.keep)
    const parts: Buffer[] = []
    let cursor = 0
    while (cursor < end) {
      let at = -1, size = 0
      for (const secret of this.secrets) {
        const found = value.indexOf(secret, cursor)
        if (found !== -1 && found < end && (at === -1 || found < at)) { at = found; size = secret.length }
      }
      if (at === -1) { parts.push(value.subarray(cursor, end)); cursor = end; break }
      parts.push(value.subarray(cursor, at), Buffer.from('[REDACTED_CREDENTIAL]'))
      cursor = at + size
      this.replacements += 1
    }
    this.pending = Buffer.from(value.subarray(cursor))
    return Buffer.concat(parts)
  }
}

function failureCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  return typeof code === 'string' && /^[A-Z0-9_]+$/u.test(code) ? code : 'IO_ERROR'
}

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304])

function isNullBodyStatus(status: number): boolean {
  return NULL_BODY_STATUSES.has(status)
}

export class RawResponseCapture {
  private handle?: FileHandle
  private readonly hash = createHash('sha256')
  private redactor?: CredentialRedactor
  private accepting = true
  private queue: Promise<void> = Promise.resolve()
  private completion?: Promise<void>
  private tail = ''
  constructor(readonly directory: string, readonly manifest: ResponseRecordingManifest, private readonly secrets: readonly string[], private readonly changed: (manifest: ResponseRecordingManifest) => void) {}
  async start() {
    const started = this.queue.then(async () => { await mkdir(this.directory, { recursive: true }); await this.save() })
    this.queue = started.catch(error => this.fail(error))
    await started
  }
  private async save() {
    let serialized = JSON.stringify(this.manifest)
    for (const secret of this.secrets) if (secret) serialized = serialized.split(secret).join('[REDACTED_CREDENTIAL]')
    // An append-only journal retains crash evidence and avoids replacing a file held by Windows readers.
    await appendFile(path.join(this.directory, 'manifest.jsonl'), serialized + '\n', { mode: 0o600 })
    this.changed({ ...this.manifest })
  }
  private async store(bytes: Buffer) {
    if (!bytes.length || !this.handle) return
    await this.handle.writeFile(bytes)
    this.hash.update(bytes)
    this.manifest.recordedBytes += bytes.length
  }
  private async fail(error: unknown) {
    this.accepting = false
    this.manifest.status = 'failed'
    this.manifest.error = `Raw response recording failed (${failureCode(error)}).`
    const handle = this.handle
    this.handle = undefined
    await handle?.close().catch(() => {})
    this.changed({ ...this.manifest })
  }
  async response(response: Response): Promise<void> {
    this.manifest.responseStatus = response.status
    this.manifest.responseContentType = response.headers.get('content-type') ?? ''
    this.manifest.providerRequestId = response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? undefined
    this.queue = this.queue.then(async () => {
      if (!this.accepting) return
      if (!isNullBodyStatus(response.status) && response.body) {
        const contentType = this.manifest.responseContentType?.toLowerCase() ?? ''
        this.manifest.bodyFile = contentType.includes('text/event-stream') ? 'response.sse' : contentType.includes('json') ? 'response.json' : contentType.startsWith('text/') ? 'response.txt' : 'response.bin'
        this.handle = await open(path.join(this.directory, this.manifest.bodyFile), 'wx', 0o600)
      }
      await this.save()
    }).catch(error => this.fail(error))
    await this.queue
  }
  async write(bytes: Uint8Array) {
    if (!this.accepting) return
    this.queue = this.queue.then(async () => {
      this.manifest.receivedBytes += bytes.length
      if (this.manifest.responseContentType?.toLowerCase().includes('text/event-stream')) {
        const text = this.tail + Buffer.from(bytes).toString('utf8')
        this.manifest.sseDone ||= /(?:^|\r?\n)data:[ \t]*\[DONE\](?:\r?\n|$)/u.test(text)
        this.tail = text.slice(-32)
      }
      // Inference authentication can mint its token after the capture starts and before the first response byte.
      this.redactor ??= new CredentialRedactor(this.secrets)
      await this.store(this.redactor.push(bytes))
    }).catch(error => this.fail(error))
    await this.queue
  }
  finish(status: ProviderResponseRecordingStatus, reason: string): Promise<void> {
    if (this.completion) return this.completion
    this.accepting = false
    this.completion = this.queue.then(async () => {
      try {
        if (this.redactor) await this.store(this.redactor.push(new Uint8Array(), true))
        await this.handle?.close()
        this.handle = undefined
        if (this.manifest.status !== 'failed') this.manifest.status = status === 'interrupted' && this.manifest.sseDone ? 'complete' : status
        this.manifest.endReason = reason
        this.manifest.transportEof = reason === 'eof'
        this.manifest.endedAt = new Date().toISOString()
        this.manifest.redactions = this.redactor?.replacements ?? 0
        this.manifest.sha256 = this.hash.digest('hex')
        await this.save()
      } catch (error) {
        await this.fail(error)
        await this.handle?.close().catch(() => {})
        this.handle = undefined
      }
    })
    return this.completion
  }
  wrap(response: Response): Response {
    if (!response.body || isNullBodyStatus(response.status)) {
      void this.finish('complete', 'eof').catch(() => {})
      return response
    }
    const reader = response.body.getReader()
    const capture = this
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const part = await reader.read()
          if (part.done) {
            await capture.finish('complete', 'eof').catch(() => {})
            controller.close()
            return
          }
          await capture.write(part.value).catch(() => {})
          controller.enqueue(part.value)
        } catch (error) {
          await capture.finish('interrupted', error instanceof Error && error.name === 'AbortError' ? 'aborted' : 'network_error').catch(() => {})
          controller.error(error)
        }
      },
      async cancel(reason) {
        await capture.finish('interrupted', 'consumer_cancelled').catch(() => {})
        await reader.cancel(reason)
      },
    })
    try {
      const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
      for (const key of ['url', 'redirected', 'type'] as const) Object.defineProperty(wrapped, key, { value: response[key] })
      return wrapped
    } catch (error) {
      void capture.fail(error).catch(() => {})
      return response
    }
  }
}
