// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { _iterSSEMessages } from 'openai/core/streaming'
import type { ProviderAdapterBaseProtocol } from '@shared/providers/providerAdapterContracts'
import type { ProviderConfig } from '../../ai/types'
import { resolveProviderAdapter, type ResolvedProviderAdapter } from './provider-adapter-registry'
import { createProviderAdapterRunner, ProviderAdapterError } from './provider-adapter-runner'

type Runner = ReturnType<typeof createProviderAdapterRunner>

/** Keep the original status and observation headers. The replacement body has a new encoding and length. */
function withBody(response: Response, body: BodyInit, contentType: string) {
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  headers.set('content-type', contentType)
  return new Response(body, { status: response.status, statusText: response.statusText, headers })
}

function sanitizeText(text: string, secrets: ReadonlySet<string>) {
  // Credential rotations can produce values with a common prefix.
  for (const secret of [...secrets].sort((left, right) => right.length - left.length)) {
    if (secret && text.includes(secret)) text = text.split(secret).join('[redacted]')
  }
  return text
}

export function redactJson<T>(input: T, secrets: ReadonlySet<string>): T {
  const json = JSON.stringify(input)
  if (!json || ![...secrets].some(secret => json.includes(secret))) return input
  return JSON.parse(json, (_key, value: unknown) => {
    if (typeof value === 'string') return sanitizeText(value, secrets)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).map(([name, field]) => [sanitizeText(name, secrets), field]))
    }
    return value
  }) as T
}

export function rememberSecret(secrets: Set<string>, value: string | undefined) {
  if (!value) return
  secrets.add(value)
  secrets.add(JSON.stringify(value).slice(1, -1))
  secrets.add(encodeURIComponent(value))
}

function transformedStream(
  response: Response,
  runner: Runner,
  signal: AbortSignal,
  secrets: ReadonlySet<string>,
  baseProtocol: ProviderAdapterBaseProtocol,
) {
  const upstream = new AbortController()
  const abort = () => upstream.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  const encoder = new TextEncoder()
  const isAnthropic = baseProtocol === 'anthropic-messages'
  async function* chunks() {
    try {
      for await (const frame of _iterSSEMessages(response, upstream)) {
        signal.throwIfAborted()
        const data = sanitizeText(frame.data, secrets)
        const event = frame.event === null ? undefined : sanitizeText(frame.event, secrets)
        const frames = await runner.transformSseEvent(event, data)
        if (frames === undefined) {
          if (isAnthropic && data === '[DONE]') return
          const prefix = event === undefined ? '' : 'event: ' + event + '\n'
          yield encoder.encode(prefix + data.split('\n').map(line => 'data: ' + line).join('\n') + '\n\n')
          if (data === '[DONE]') return
        } else {
          for (const item of frames) {
            if (item === '[DONE]') {
              if (!isAnthropic) yield encoder.encode('data: [DONE]\n\n')
              return
            }
            const eventPrefix = isAnthropic
              ? `event: ${typeof item.type === 'string' && item.type ? item.type : (event || 'message')}\n`
              : ''
            yield encoder.encode(`${eventPrefix}data: ${JSON.stringify(item)}\n\n`)
          }
        }
      }
      signal.throwIfAborted()
    } finally {
      signal.removeEventListener('abort', abort)
      upstream.abort()
    }
  }
  const iterator = chunks()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      } catch (error) { controller.error(error) }
    },
    async cancel(reason) {
      upstream.abort(reason)
      runner.dispose()
      signal.removeEventListener('abort', abort)
      await iterator.return(undefined)
      if (!response.bodyUsed) await response.body?.cancel(reason)
    },
  })
}

/** Owns a single sampling call. A compatibility retry gets a fresh guest and fresh SSE state. */
export class ProviderAdapterTransport {
  readonly fingerprint: string
  private readonly credentials = new Set<string>()
  private readonly revoked = new AbortController()
  private readonly signal: AbortSignal
  private readonly unsubscribe?: () => void
  private runner?: Runner
  private wire?: { body: string; stream: boolean; extraHeaders: Record<string, string>; observe?: (response: Response) => void }

  private constructor(private readonly adapter: ResolvedProviderAdapter, signal: AbortSignal, config: ProviderConfig) {
    this.signal = AbortSignal.any([signal, this.revoked.signal])
    this.fingerprint = createHash('sha256').update(JSON.stringify([
      adapter.id, adapter.contribution.baseProtocol, adapter.contribution.declarative, adapter.scriptSource,
    ])).digest('hex')
    for (const value of [config.apiKey, config.authToken, config.oauthCredentials?.access, config.oauthCredentials?.refresh]) rememberSecret(this.credentials, value)
    this.unsubscribe = adapter.onUnavailable?.(error => this.revoked.abort(new ProviderAdapterError(adapter.id, 'availability', error)))
  }

  static async open(
    id: string,
    signal: AbortSignal,
    config: ProviderConfig,
    expectedProtocol: ProviderAdapterBaseProtocol = 'openai-compatible',
  ) {
    try {
      const adapter = await resolveProviderAdapter(id, expectedProtocol)
      signal.throwIfAborted()
      return new ProviderAdapterTransport(adapter, signal, config)
    } catch (error) {
      signal.throwIfAborted()
      throw new ProviderAdapterError(id, 'load', error)
    }
  }

  assertCurrent() {
    this.signal.throwIfAborted()
    try { this.adapter.assertCurrent() } catch (error) { throw new ProviderAdapterError(this.adapter.id, 'availability', error) }
  }

  get unavailableError(): Error | undefined { return this.revoked.signal.aborted ? this.revoked.signal.reason : undefined }

  get recordingFingerprint() {
    return createHash('sha256').update(JSON.stringify([this.fingerprint, this.wire?.extraHeaders])).digest('hex')
  }

  redactRecording<T>(value: T): T { return redactJson(value, this.credentials) }

  observeAuthHeaders(headers: Headers) {
    for (const [name, value] of headers) {
      if (/authorization|api[-_]?key|cookie|token|secret/i.test(name)) {
        rememberSecret(this.credentials, value)
        rememberSecret(this.credentials, value.replace(/^(?:Bearer|Basic)\s+/i, ''))
        if (name === 'cookie') for (const cookie of value.split(';')) rememberSecret(this.credentials, cookie.trim().split('=').slice(1).join('='))
      }
    }
  }

  async prepare(body: Record<string, unknown>, observe?: (response: Response) => void) {
    this.runner?.dispose()
    this.wire = undefined
    this.assertCurrent()
    const runner = this.runner = createProviderAdapterRunner(this.adapter, this.signal)
    const stream = body.stream === true
    // Only the JSON body is visible to the guest, including when user input echoes a Host credential.
    const safeBody = this.adapter.scriptSource && this.credentials.size
      ? redactJson(body, this.credentials) : body
    const model = typeof safeBody.model === 'string' ? safeBody.model : ''
    const result = await runner.transformRequest(safeBody, stream, model)
    this.wire = { body: JSON.stringify(result.body), stream, extraHeaders: result.extraHeaders, observe }
    return result.body
  }

  async send(send: typeof fetch, url: RequestInfo | URL, init?: RequestInit) {
    const wire = this.wire, runner = this.runner
    if (!wire || !runner) throw new Error('Provider adapter request was not prepared.')
    this.signal.throwIfAborted()
    this.assertCurrent()
    const headers = new Headers(init?.headers)
    this.observeAuthHeaders(headers)
    for (const [name, value] of Object.entries(wire.extraHeaders)) if (!headers.has(name)) headers.set(name, value)
    headers.delete('content-length')
    const signal = init?.signal ? AbortSignal.any([init.signal, this.signal]) : this.signal
    const response = await send(url, { ...init, body: wire.body, headers, redirect: 'manual', signal })
    try {
      wire.observe?.(response)
      this.assertCurrent()
      if (!response.body) return response
      if (response.ok && !runner.hasResponseTransform(wire.stream ? 'transformSseEvent' : 'transformResponse')) return response
      if (!response.ok && !runner.hasResponseTransform('transformError') && !this.credentials.size) return response
      if (response.ok && wire.stream) {
        return withBody(
          response,
          transformedStream(response, runner, this.signal, this.credentials, this.adapter.contribution.baseProtocol),
          'text/event-stream',
        )
      }
      const text = sanitizeText(await response.text(), this.credentials)
      this.signal.throwIfAborted()
      if (!response.ok) {
        const error = await runner.transformError(response.status, text)
        const errorPayload = error
          ? this.adapter.contribution.baseProtocol === 'anthropic-messages'
            ? JSON.stringify({ type: 'error', error: { type: error.code ?? 'api_error', message: error.message } })
            : JSON.stringify({ error })
          : text
        return withBody(response, errorPayload, error ? 'application/json' : response.headers.get('content-type') ?? 'text/plain')
      }
      let json: unknown
      try { json = JSON.parse(text) } catch { /* The adapter can accept a non-JSON response body. */ }
      const transformed = await runner.transformResponse(response.status, text, json)
      return withBody(response, transformed === undefined ? text : JSON.stringify(transformed),
        transformed === undefined ? response.headers.get('content-type') ?? 'text/plain' : 'application/json')
    } catch (error) {
      if (!response.bodyUsed) await response.body?.cancel().catch(() => undefined)
      throw error
    }
  }

  dispose() {
    this.unsubscribe?.()
    this.runner?.dispose()
    this.runner = undefined
    this.wire = undefined
    this.credentials.clear()
  }
}
