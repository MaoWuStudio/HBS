// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import recordingWorker from './recording-request-worker.cjs?raw'
import {
  GEMINI_RESPONSE_RECORDING_METADATA_KEY,
  type ProviderResponseRecordingState,
} from '@shared/providers/providerResponseRecording'
import { RawResponseCapture, type ResponseRecordingManifest } from './raw-response-capture'

export interface ProviderResponseRecordingContext { sessionId: string; turnId: string; requestId?: string; provider: string; model?: string; nativeGenerationConfig?: object }
interface RecordingPreference { schemaVersion: 1; sessionId: string; enabled: boolean }
export interface ProviderResponseRecordingPorts {
  directory: () => string
  readSession: (sessionId: string) => Readonly<Record<string, unknown>>
  writePreference: (sessionId: string, preference: RecordingPreference) => void
  openDirectory: (directory: string) => Promise<void>
}
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const isGeminiProvider = (value: unknown): value is 'google' | 'google-vertex' => value === 'google' || value === 'google-vertex'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
function sessionId(input: unknown): string {
  if (!isRecord(input) || typeof input.sessionId !== 'string' || !input.sessionId.trim() || input.sessionId !== input.sessionId.trim()) throw new TypeError('Invalid response recording session.')
  return input.sessionId
}

const parameterPaths = Object.fromEntries([
  ...['model', 'stream', 'reasoning_effort', 'temperature', 'max_tokens', 'max_completion_tokens'].map(key => [key, [key]]),
  ...['include_thoughts', 'thinking_level', 'thinking_budget'].map(key => [`google.${key}`, ['extra_body', 'google', 'thinking_config', key]]),
  ...['temperature', 'maxOutputTokens', 'responseMimeType'].map(key => [`generationConfig.${key}`, ['generationConfig', key]]),
  ...['includeThoughts', 'thinkingLevel', 'thinkingBudget'].map(key => [`google.${key}`, ['generationConfig', 'thinkingConfig', key]]),
]) as Record<string, string[]>

function parametersOf(value: unknown) {
  const parameters: RecordedRequest['parameters'] = {}
  for (const [name, path] of Object.entries(parameterPaths)) {
    const setting = path.reduce<unknown>((node, key) => isRecord(node) ? node[key] : undefined, value)
    if (typeof setting === 'string' || typeof setting === 'number' || typeof setting === 'boolean') {
      parameters[name.replace(/^generationConfig\./u, '')] = setting
    }
  }
  return parameters
}

type RecordedRequest = { hash: string; parameters: Record<string, string | number | boolean> }
async function inspectRecordingRequest(body: BodyInit | null | undefined, native: boolean, generationConfig?: object): Promise<RecordedRequest | undefined> {
  if (!(body instanceof Blob) && typeof body !== 'string') return undefined
  if (typeof body === 'string' && body.length < 256 * 1024) {
    let parameters = {}
    try { parameters = parametersOf(JSON.parse(body)) } catch { /* fetch owns validation */ }
    return { hash: hash(body), parameters }
  }
  // Blobs share immutable backing storage with workers. Bound each UTF-8 conversion for SDK strings.
  let blob: Blob
  if (typeof body === 'string') {
    const parts: Blob[] = []
    for (let offset = 0; offset < body.length;) {
      let end = Math.min(offset + 256 * 1024, body.length)
      if (end < body.length && /[\uD800-\uDBFF]/u.test(body[end - 1]!)) end--
      parts.push(new Blob([body.slice(offset, end)]))
      offset = end
      await yieldToMain()
    }
    blob = new Blob(parts)
  } else blob = body
  return new Promise((resolve, reject) => {
    const worker = new Worker(recordingWorker, { eval: true,
      workerData: { paths: parameterPaths, body: blob, native: native && typeof body !== 'string', generationConfig },
    })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error(`recording_request_worker_exited:${code}`)))
  })
}

/** Opt-in state is bound to one session; copies/forks cannot inherit active recording. */
export class ProviderResponseRecordingService {
  private readonly active = new Map<string, Set<RawResponseCapture>>()
  private readonly latest = new Map<string, ResponseRecordingManifest>()
  private readonly errors = new Map<string, string>()
  private closed = false
  constructor(private readonly ports: ProviderResponseRecordingPorts) {}
  private folder(id: string) { return path.join(this.ports.directory(), hash(id)) }
  isEnabled(id: string): boolean {
    if (this.closed) return false
    const value = this.ports.readSession(id)[GEMINI_RESPONSE_RECORDING_METADATA_KEY]
    return isRecord(value) && value.schemaVersion === 1 && value.sessionId === id && value.enabled === true
  }
  async get(input: unknown): Promise<ProviderResponseRecordingState> {
    const id = sessionId(input), metadata = this.ports.readSession(id)
    let last: Pick<ResponseRecordingManifest, 'id' | 'status' | 'requestId' | 'recordedBytes' | 'error'> | undefined = this.latest.get(id)
    if (!last) {
      try {
        const entries = (await readdir(this.folder(id), { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort().reverse()
        if (entries[0]) {
          let value: unknown
          const lines = (await readFile(path.join(this.folder(id), entries[0], 'manifest.jsonl'), 'utf8')).trimEnd().split('\n').reverse()
          for (const line of lines) { try { value = JSON.parse(line); break } catch { /* A crash can leave the last journal entry unfinished. */ } }
          if (isRecord(value) && value.schemaVersion === 1 && value.sessionId === id && typeof value.id === 'string' && typeof value.recordedBytes === 'number' && Number.isSafeInteger(value.recordedBytes) && value.recordedBytes >= 0
            && ['recording', 'complete', 'interrupted', 'stopped', 'failed'].includes(String(value.status))) {
            last = { id: value.id, status: value.status as ResponseRecordingManifest['status'], recordedBytes: value.recordedBytes,
              ...(typeof value.requestId === 'string' ? { requestId: value.requestId } : {}), ...(typeof value.error === 'string' ? { error: value.error } : {}) }
            if (last.status === 'recording') last = { ...last, status: 'interrupted' }
          }
        }
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) this.errors.set(id, 'Unable to read the latest response recording.')
      }
    }
    return {
      sessionId: id, supported: isGeminiProvider(metadata.preferredApiProvider ?? metadata.lastExecutionApiProvider),
      enabled: this.isEnabled(id), directory: this.folder(id), activeRequests: this.active.get(id)?.size ?? 0,
      ...(last ? { lastRecording: { id: last.id, status: last.status, requestId: last.requestId, recordedBytes: last.recordedBytes } } : {}),
      ...(this.errors.has(id) || last?.error ? { lastError: this.errors.get(id) ?? last?.error } : {}),
    }
  }
  async set(input: unknown): Promise<ProviderResponseRecordingState> {
    const id = sessionId(input)
    if (!isRecord(input) || typeof input.enabled !== 'boolean') throw new TypeError('Response recording enabled must be boolean.')
    const metadata = this.ports.readSession(id)
    if (input.enabled && !isGeminiProvider(metadata.preferredApiProvider ?? metadata.lastExecutionApiProvider)) throw new Error('Raw response recording is currently available for Gemini sessions.')
    this.ports.writePreference(id, { schemaVersion: 1, sessionId: id, enabled: input.enabled })
    this.errors.delete(id)
    if (!input.enabled) await Promise.all([...(this.active.get(id) ?? [])].map(capture => capture.finish('stopped', 'disabled')))
    return this.get({ sessionId: id })
  }
  async open(input: unknown): Promise<void> {
    const id = sessionId(input)
    this.ports.readSession(id)
    const directory = this.folder(id)
    await mkdir(directory, { recursive: true })
    await this.ports.openDirectory(directory)
  }
  createFetch(context: ProviderResponseRecordingContext, transport: typeof fetch, secrets: readonly string[]): typeof fetch | undefined {
    const provider = context.provider
    if (!isGeminiProvider(provider)) return undefined
    try { if (!this.isEnabled(context.sessionId)) return undefined } catch { return undefined }
    return async (input, init) => {
      let capture: RawResponseCapture | undefined
      try {
        if (this.isEnabled(context.sessionId)) {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
          const body = init?.body
          const native = url.pathname.includes(':streamGenerateContent') || url.pathname.includes(':generateContent')
          let stream = native ? url.pathname.includes(':streamGenerateContent') : undefined
          const inspected = await inspectRecordingRequest(body, native, context.nativeGenerationConfig)
          if (this.isEnabled(context.sessionId)) {
            const parameters = inspected?.parameters ?? {}
            if (typeof parameters.stream === 'boolean') stream = parameters.stream
            const id = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID()}`
            const manifest: ResponseRecordingManifest = {
              schemaVersion: 1, id, sessionId: context.sessionId, turnId: context.turnId, requestId: context.requestId,
              provider, model: context.model, startedAt: new Date().toISOString(), status: 'recording',
              endpoint: `${url.origin}${url.pathname}`, requestBodySha256: inspected?.hash, requestParameters: parameters, stream,
              recordedBytes: 0, receivedBytes: 0, redactions: 0,
            }
            const captures = this.active.get(context.sessionId) ?? new Set<RawResponseCapture>()
            this.active.set(context.sessionId, captures)
            const current = new RawResponseCapture(path.join(this.folder(context.sessionId), id), manifest, secrets, saved => {
              const latest = this.latest.get(context.sessionId)
              if (!latest || saved.id >= latest.id) {
                this.latest.set(context.sessionId, saved)
                if (saved.error) this.errors.set(context.sessionId, saved.error)
                else if (saved.status === 'complete') this.errors.delete(context.sessionId)
              }
              if (saved.status !== 'recording') { captures.delete(current); if (!captures.size) this.active.delete(context.sessionId) }
            })
            capture = current
            captures.add(current)
            await current.start()
          }
        }
      } catch {
        this.errors.set(context.sessionId, 'Raw response recording could not start. The model request is unaffected.')
        await capture?.finish('failed', 'storage_error').catch(() => {})
        capture = undefined
      }
      let response: Response
      try {
        response = await transport(input, init)
      } catch (error) {
        try {
          await capture?.finish('interrupted', init?.signal?.aborted ? 'aborted' : 'network_error')
        } catch {
          // Diagnostic recording cleanup must never mask transport errors.
        }
        throw error
      }
      if (!capture) return response
      try {
        await capture.response(response)
        return capture.wrap(response)
      } catch {
        this.errors.set(context.sessionId, 'Raw response recording failed while wrapping response. The model request is unaffected.')
        await capture.finish('failed', 'wrap_error').catch(() => {})
        return response
      }
    }
  }
  async dispose() {
    this.closed = true
    await Promise.all([...this.active.values()].flatMap(captures => [...captures]).map(capture => capture.finish('interrupted', 'shutdown')))
  }
}

let installed: ProviderResponseRecordingService | undefined
export function installProviderResponseRecordingService(service: ProviderResponseRecordingService): () => void {
  installed = service
  return () => { if (installed === service) installed = undefined; void service.dispose() }
}
export function getProviderResponseRecordingFetch(context: ProviderResponseRecordingContext, transport: typeof fetch, secrets: readonly string[]): typeof fetch | undefined {
  return installed?.createFetch(context, transport, secrets)
}
