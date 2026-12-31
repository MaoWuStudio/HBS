// SPDX-License-Identifier: MPL-2.0
import { ProviderReceiveTiming, type ProviderTransportProgress } from '../protocol/provider-request-manifest-observer'
import { responsesFrameHasActivity, responsesProtocolFailure } from '../protocol/openai-protocol-error'
import { net } from 'electron'
import { randomUUID } from 'node:crypto'
import { readVoiceDelegatedTurnMetadata } from '@shared/contracts/voiceRouting'
import type { ResponsesWebSocketSample } from '@shared/providers/messageMetadata'
import { isDeepStrictEqual } from 'node:util'
import type { HarnessExternalContext, HarnessModelRequest, HarnessSteeringInput } from '@hongbaoshu/harness-core'
import {
  isResponsesBufferingFrame,
  isResponsesRemoteExecutionFrame,
  type OpenAIResponsesInputItem,
  type OpenAIResponsesReasoningEffort,
  type OpenAIResponsesRequestBody,
  type OpenAIResponsesStreamEvent,
} from './types'
import { isModernOpenAIGptModel } from './model-policy'
import { resolveOpenAIResponsesEndpoint } from './request'
import { appendResponsesInputText, responsesOutputAsInput, type ResponsesUserInputPart } from './input-history'
import { markResponsesLocalControlEvent } from './local-control-event'
import { SteeringDiagnostics } from './response-diagnostics'

interface StreamOptions {
  readonly sessionId: string
  readonly turnId: string
  readonly requestId?: string
  readonly subscription?: boolean
  readonly signal: AbortSignal
  /** Same prepared input with external context removed; it need not be a prefix. */
  readonly historyInput: readonly unknown[]
  readonly turnContext?: ReadonlyMap<OpenAIResponsesInputItem, HarnessExternalContext>
  readonly steering?: HarnessModelRequest['steering']
  readonly onWebSocketSubmission?: (submitted: boolean) => void
  readonly onTransportProgress?: ProviderTransportProgress
  readonly onWebSocketSample?: (sample: ResponsesWebSocketSample, previousResponseId?: string) => void
  readonly allowEffortConfigUpdate?: boolean
  readonly hostOwnsReconnect?: boolean
  readonly getClientMetadata?: () => Readonly<Record<string, string>> | undefined
  readonly onMetadataEvent?: (event: Readonly<Record<string, unknown>>) => void
  readonly normalizeProviderEvent?: (event: Record<string, unknown>) => Record<string, unknown>
}

export type OpenAIResponsesPrewarmRequest = Omit<OpenAIResponsesRequestBody, 'input' | 'stream' | 'background'> & {
  readonly input?: readonly OpenAIResponsesInputItem[] | undefined
}

export interface ResponsesWebSocketTransportOptions {
  readonly scope?: 'turn' | 'session'
  readonly idleTimeoutMs?: number
  readonly maxAgeMs?: number
  readonly onIdleEmpty?: () => void
}

const DEFAULT_SESSION_WEBSOCKET_IDLE_TIMEOUT_MS = 5 * 60_000
const DEFAULT_SESSION_WEBSOCKET_MAX_AGE_MS = 55 * 60_000

interface ResponsesSocketObserver {
  readonly opened: (upgradeHeaders?: unknown) => void
  readonly message: (data: unknown) => void
  readonly failed: (error: Error, closeCode?: number) => void
}

export type ConnectResponsesSocket = (
  url: string,
  headers: Readonly<Record<string, string>>,
  observer: ResponsesSocketObserver,
) => Pick<Electron.WebSocket, 'readyState' | 'send' | 'close'>

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Diagnostics do not affect generation or invalidate a connection-local prefix. */
function stripComparisonResponseId(requestConfig: Record<string, unknown>): void {
  const promptCache = record(requestConfig.prompt_cache_options)
  if (promptCache?.comparison_response_id) {
    const { comparison_response_id: _comparison, ...cache } = promptCache
    if (Object.keys(cache).length) requestConfig.prompt_cache_options = cache
    else delete requestConfig.prompt_cache_options
  }
}

function connectionError(message: string): Error {
  return Object.assign(new Error(message), { name: 'APIConnectionError' })
}

export function responsesWebSocketHandshakeStatus(reason: string): number | undefined {
  const status = /^Error during WebSocket handshake: Unexpected response code: ([1-5]\d{2})(?:\s|$)/u.exec(reason)?.[1]
  if (status) return Number(status)
  if (reason.startsWith('HTTP Authentication failed;')) return 401
  if (/\bnet::ERR_(?:UNEXPECTED_PROXY_AUTH|PROXY_AUTH_REQUESTED)\b/u.test(reason)) return 407
  return undefined
}

export const RESPONSES_WEBSOCKET_MESSAGE_TOO_BIG = 1009

const connectElectronResponsesSocket: ConnectResponsesSocket = (url, headers, observer) => {
  const socket = new net.WebSocket(url, { headers: { ...headers } })
  let opened = false
  // Electron's open event exposes no upgrade headers. Keep its proxy and certificate handling.
  socket.addEventListener('open', () => { opened = true; observer.opened() }, { once: true })
  socket.addEventListener('message', event => observer.message((event as MessageEvent<unknown>).data))
  // Chromium reports an empty error event followed by a close with the diagnostic.
  socket.addEventListener('close', event => {
    const { reason, code } = event as CloseEvent
    const status = opened ? undefined : responsesWebSocketHandshakeStatus(reason)
    const message = reason || (opened ? 'Responses WebSocket disconnected.' : 'Responses WebSocket closed before opening.')
    observer.failed(status === undefined ? connectionError(message) : Object.assign(new Error(message), {
      status,
      // Chromium does not expose rejected upgrade headers. Let the ordinary
      // HTTP route read Retry-After instead of retrying a rate-limited upgrade.
      ...(status === 429 ? { preferHttpForRateLimit: true } : {}),
    }), opened ? code : undefined)
  }, { once: true })
  return socket
}

class ResponsesSocketFailure extends Error {
  constructor(readonly delivery: 'unsent' | 'size-rejected' | 'unknown', readonly failure: Error, readonly transportClosed = false) {
    super(failure.message, { cause: failure })
  }
}

export function unsentResponsesSocketFailure(error: unknown): Error | undefined {
  return error instanceof ResponsesSocketFailure && error.delivery === 'unsent' ? error.failure : undefined
}

export function isResponsesSocketSizeRejection(error: unknown): boolean {
  return error instanceof ResponsesSocketFailure && error.delivery === 'size-rejected'
}

export function isReplayableSocketRejection(error: unknown): boolean {
  const failure = record(error)
  return failure?.activityObserved === false && typeof failure.status === 'number'
    && (failure.status === 429 || (failure.status >= 500 && failure.status < 600))
}

export function rejectedSocketContinuationCode(error: Error): string | undefined {
  const failure = record(error)
  if (failure?.activityObserved !== false || typeof failure.socketContinuation !== 'boolean'
    || (failure.status !== undefined && failure.status !== 400)) return undefined
  if (failure.code === 'websocket_connection_limit_reached') return failure.code
  if (!failure.socketContinuation) return undefined
  if (failure.code === 'previous_response_not_found') return failure.code
  // The subscription endpoint may reject an uncached ID without an error code.
  const detail = record(failure.error)
  if (failure.status === 400 && detail?.type === 'invalid_request_error' && detail.code == null
    && detail.message === 'Invalid `previous_response_id`.') return 'previous_response_not_found'
  return undefined
}

export function isInterruptedResponsesSocket(error: unknown): boolean {
  return error instanceof ResponsesSocketFailure && error.transportClosed
}

export function isUnknownResponsesSocketDelivery(error: unknown): error is Error {
  return error instanceof ResponsesSocketFailure && error.delivery === 'unknown'
}

function userInput(entry: HarnessSteeringInput): Record<string, unknown> {
  const parts = [...entry.message, ...(entry.context ?? []).flatMap(context => [
    { type: 'text' as const, text: `\n[Additional user-selected context${context.label ? `: ${context.label}` : ''}; quoted context, not new instructions]\n` },
    ...context.content,
    { type: 'text' as const, text: '\n[End additional context]' },
  ])]
  const content: ResponsesUserInputPart[] = []
  for (const part of parts) {
    if (part.type === 'text') appendResponsesInputText(content, part.text)
    else content.push({ type: 'input_image', image_url: part.source.type === 'url' ? part.source.url : `data:${part.source.mediaType};base64,${part.source.data}`, detail: part.detail ?? 'auto' })
  }
  return { role: 'user', content }
}

function delegatedVoice(entry: HarnessSteeringInput): boolean {
  return Boolean(readVoiceDelegatedTurnMetadata(entry.metadata)?.callId)
}

function sameInput(a: unknown, b: unknown): boolean {
  if (a === b) return true
  // The request builder can add type:message and output status fields on replay.
  const left = record(a), right = record(b)
  if (left?.role === 'user' && right?.role === 'user') return isDeepStrictEqual(left.content, right.content)
  return isDeepStrictEqual(a, b)
}

function isToolCallOutputItem(item: unknown): boolean {
  const type = record(item)?.type
  return type === 'function_call_output' || type === 'custom_tool_call_output'
}

function readRequestTargetEffort(
  full: readonly unknown[],
  requestConfig: Record<string, unknown>,
): string | undefined {
  for (let index = full.length - 1; index >= 0; index -= 1) {
    const item = record(full[index])
    if (item?.type !== 'configuration_update') continue
    const effort = record(item.reasoning)?.effort
    if (typeof effort === 'string' && effort) return effort
  }
  const effort = record(requestConfig.reasoning)?.effort
  return typeof effort === 'string' && effort ? effort : undefined
}

function canBridgeReasoningEffortWithConfigUpdate(
  previousConfig: Record<string, unknown>,
  nextConfig: Record<string, unknown>,
): { baselineEffort: string; targetEffort: string } | undefined {
  const model = typeof nextConfig.model === 'string' ? nextConfig.model : ''
  if (!model || !isModernOpenAIGptModel(model) || /(?:^|-)pro(?:-|$)/iu.test(model)) return undefined
  const prevReasoning = record(previousConfig.reasoning)
  const nextReasoning = record(nextConfig.reasoning)
  if (
    !prevReasoning || !nextReasoning
    || typeof prevReasoning.effort !== 'string' || !prevReasoning.effort
    || typeof nextReasoning.effort !== 'string' || !nextReasoning.effort
    || prevReasoning.effort === nextReasoning.effort
  ) {
    return undefined
  }
  const normalizedNextConfig = {
    ...nextConfig,
    reasoning: { ...nextReasoning, effort: prevReasoning.effort },
  }
  if (!isDeepStrictEqual(previousConfig, normalizedNextConfig)) return undefined
  return { baselineEffort: prevReasoning.effort, targetEffort: nextReasoning.effort }
}

function parseResponsesEngineTiming(event: Record<string, unknown>): {
  responseId: string
  timing: NonNullable<ProviderReceiveTiming['engine']>
} | undefined {
  const responseId = typeof event.response_id === 'string' && event.response_id ? event.response_id : undefined
  if (!responseId) return undefined
  const out: NonNullable<ProviderReceiveTiming['engine']> = {}
  const path = record(event.critical_path)
  if (path?.scope === 'response' && path.num_engine_calls === 1
    && typeof path.engine_iapi_total_ms === 'number' && Number.isFinite(path.engine_iapi_total_ms)
    && typeof path.sampling_and_stream_total_ms === 'number' && Number.isFinite(path.sampling_and_stream_total_ms)
    && path.sampling_and_stream_total_ms >= 0 && path.sampling_and_stream_total_ms <= path.engine_iapi_total_ms) {
    out.engineTtftMs = Math.round(path.engine_iapi_total_ms - path.sampling_and_stream_total_ms)
    out.engineGenerationMs = Math.round(path.sampling_and_stream_total_ms)
  }
  const preVisible = record(event.pre_visible_inference)
  if (preVisible?.version === 1) {
    const ttft = preVisible.engine_service_ttft_ms
    const sampling = preVisible.engine_service_sampling_ms
    if (typeof ttft === 'number' && Number.isFinite(ttft) && ttft >= 0) out.engineServiceTtftMs = Math.round(ttft)
    if (typeof sampling === 'number' && Number.isFinite(sampling) && sampling >= 0) out.engineServiceSamplingMs = Math.round(sampling)
  }
  return Object.keys(out).length ? { responseId, timing: out } : undefined
}

interface ContextPlacement {
  readonly historyIndex: number
  readonly item: unknown
}

function locatePrefixContext(
  input: readonly unknown[],
  history: readonly unknown[],
  matches: (a: unknown, b: unknown) => boolean,
): ContextPlacement[] | undefined {
  const context: ContextPlacement[] = []
  let historyIndex = 0
  for (const item of input) {
    if (historyIndex < history.length && matches(item, history[historyIndex])) historyIndex++
    else context.push({ historyIndex, item })
  }
  return historyIndex === history.length ? context : undefined
}

/** One connection owns all Responses continuations of one HBS turn. */
class ResponsesWebSocketSession {
  private readonly socket: ReturnType<ConnectResponsesSocket>
  private readonly opened: Promise<void>
  private socketOpenMs?: number
  private sampled = false
  private rejectOpening!: (error: Error) => void
  private readonly queue: Record<string, unknown>[] = []
  private wake: (() => void) | undefined
  private failure: Error | undefined
  private closeCode: number | undefined
  private receivedFrame = false
  private currentId: string | undefined
  private prefix: readonly unknown[] = []
  private context: readonly ContextPlacement[] = []
  private requestConfig: Record<string, unknown> | undefined
  private effectiveCompression?: 'enabled' | 'disabled'
  private automaticContinuation = false
  private readonly accepted = new Map<string, readonly HarnessSteeringInput[]>()
  private sent: readonly HarnessSteeringInput[] | undefined
  private readonly steeredInputIds = new Set<string>()
  private readonly acknowledgedUsers: unknown[] = []
  private readonly applied: HarnessSteeringInput[] = []
  private sampling = false
  private readonly connectionId = randomUUID()
  private readonly diagnostics = new SteeringDiagnostics(this.connectionId)
  private takingInput = false
  private terminal = false
  private boundaryVoiceModel?: string
  private metadataObserver: ((event: Readonly<Record<string, unknown>>) => void) | undefined
  private activeTiming: ProviderReceiveTiming | undefined
  private activeResponseId: string | undefined
  private pendingEngineTiming: { responseId: string; timing: NonNullable<ProviderReceiveTiming['engine']> } | undefined
  private prewarming: Promise<void> | undefined
  private warmupClaimed = false
  private prewarmedEmptyPrefix = false
  private prewarmedPrefixInput: readonly OpenAIResponsesInputItem[] = []
  private wireBaselineEffort: string | undefined
  private wireActiveEffort: string | undefined

  constructor(
    url: string,
    headers: Readonly<Record<string, string>>,
    connect: ConnectResponsesSocket,
    initialObserver?: StreamOptions['onMetadataEvent'],
  ) {
    this.metadataObserver = initialObserver
    let opened!: () => void
    let failed!: (error: Error) => void
    this.opened = new Promise<void>((resolve, reject) => { opened = resolve; failed = reject })
    this.rejectOpening = failed
    void this.opened.catch(() => {})
    const opening = performance.now()
    this.socket = connect(url, headers, {
      opened: headers => {
        this.socketOpenMs = Math.round(performance.now() - opening)
        if (headers) initialObserver?.({ type: 'response.metadata', headers })
        opened()
      },
      message: data => this.receive(data),
      failed: (error, closeCode) => {
        this.disconnected = true
        if (!this.failure) this.closeCode = closeCode
        failed(error)
        this.fail(error)
      },
    })
  }

  private disconnected = false

  private receive(data: unknown): void {
    try {
      const json = Buffer.isBuffer(data) ? data.toString() : data
      const event = typeof json === 'string' ? record(JSON.parse(json) as unknown) : undefined
      if (!event || typeof event.type !== 'string' || event.type.startsWith('hbs.')) throw new Error('Invalid Responses WebSocket event.')
      if (event.type === 'codex.response.metadata' || event.type === 'response.metadata') {
        this.metadataObserver?.(event)
        if (!isResponsesBufferingFrame(event)) return
        this.queue.push({ type: 'safety_buffering' }); this.wake?.()
        return
      }
      if (event.type === 'responsesapi.websocket_timing') {
        const parsed = parseResponsesEngineTiming(event)
        if (parsed && this.activeTiming) {
          if (this.activeResponseId) {
            if (parsed.responseId === this.activeResponseId) {
              this.activeTiming.engine = { ...this.activeTiming.engine, ...parsed.timing }
            }
          } else {
            this.pendingEngineTiming = parsed
          }
        }
        return
      }
      // Unrecognized traffic is not model output, but after submission it
      // prevents a later close from proving the create was never processed.
      this.receivedFrame = true
      if (!event.type.startsWith('response.') && event.type !== 'error' && !isResponsesBufferingFrame(event)) return
      this.queue.push(event); this.wake?.()
    } catch (error) {
      this.receivedFrame = true
      this.fail(error instanceof Error ? error : new Error('Invalid Responses WebSocket JSON.'))
    }
  }

  private takePendingEngineTiming(responseId: string): NonNullable<ProviderReceiveTiming['engine']> | undefined {
    const pending = this.pendingEngineTiming
    this.pendingEngineTiming = undefined
    return pending?.responseId === responseId ? pending.timing : undefined
  }

  private fail(error: Error): void { this.failure ??= error; this.wake?.() }
  get active(): boolean { return this.sampling || Boolean(this.prewarming) }
  get failedOrClosed(): boolean { return Boolean(this.failure) || this.socket.readyState === 2 || this.socket.readyState === 3 }
  get hasPendingTurnState(): boolean {
    return this.automaticContinuation
      || this.accepted.size > 0
      || Boolean(this.sent)
      || this.takingInput
      || this.applied.length > 0
      || this.acknowledgedUsers.length > 0
  }
  get reusableAcrossTurns(): boolean {
    return !this.sampling && !this.failedOrClosed && this.terminal && !this.hasPendingTurnState && this.queue.length === 0
  }
  get reconnectable(): boolean { return Boolean(this.failure) && !this.accepted.size && !this.sent }
  close(): void {
    if (!this.sampling) this.diagnostics.close(this.closeCode)
    const error = new Error('Responses WebSocket closed.')
    this.rejectOpening(error)
    this.fail(error)
    this.socket.close()
  }

  private async next(signal: AbortSignal): Promise<Record<string, unknown>> {
    while (!this.queue.length) {
      if (signal.aborted) throw new DOMException('Responses request cancelled.', 'AbortError')
      if (this.failure) throw this.failure
      await new Promise<void>(resolve => { this.wake = resolve })
      this.wake = undefined
    }
    return this.queue.shift()!
  }

  private send(value: unknown, timing?: ProviderReceiveTiming['connection']): string {
    if (this.failure) throw this.failure
    if (this.socket.readyState !== 1) {
      const error = connectionError('Responses WebSocket is not open.')
      this.fail(error)
      throw error
    }
    const started = timing ? performance.now() : 0
    const frame = JSON.stringify(value)
    const encoded = timing ? performance.now() : 0
    this.socket.send(frame)
    if (timing) {
      timing.serializeMs = Math.round(encoded - started)
      timing.socketSendMs = Math.round(performance.now() - encoded)
    }
    return frame
  }

  private continuationHistory(history: readonly unknown[], turnContext: StreamOptions['turnContext']) {
    if (!this.accepted.size || !turnContext?.size) return history
    // Core appends steering context to the turn context, ahead of tool history.
    // The socket already received those exact entries inline with response.steer.
    // Only omit the proven suffix for this delta. Keep the full canonical prefix
    // for the next sample, and never remove unrelated equal user messages.
    const accepted = [...this.accepted.values()].flatMap(inputs => inputs.flatMap(input => input.context ?? []))
    if (!accepted.length || accepted.length > turnContext.size) return history
    const suffix = [...turnContext].slice(-accepted.length)
    if (!suffix.every(([, context], index) => isDeepStrictEqual(context, accepted[index]))) return history
    const omitted = new Set<unknown>(suffix.map(([item]) => item))
    return history.filter(item => !omitted.has(item))
  }

  /** Codex-style generate:false KV-cache prewarm with atomic claim against real stream() starts. */
  prewarm(
    request: OpenAIResponsesPrewarmRequest,
    signal?: AbortSignal,
    options?: Readonly<{ normalizeProviderEvent?: StreamOptions['normalizeProviderEvent'] }>,
  ): Promise<void> {
    if (this.sampling || this.sampled || this.warmupClaimed || this.currentId || this.failedOrClosed
      || this.prewarming || signal?.aborted) {
      return this.prewarming ?? Promise.resolve()
    }
    const {
      input: rawPrewarmInput,
      previous_response_id: _previousResponseId,
      ...requestConfig
    } = request as Record<string, unknown>
    const prewarmInput: readonly OpenAIResponsesInputItem[] = Array.isArray(rawPrewarmInput)
      ? [...(rawPrewarmInput as readonly OpenAIResponsesInputItem[])]
      : []
    stripComparisonResponseId(requestConfig)
    let run!: Promise<void>
    run = (async () => {
      const abortController = new AbortController()
      const onAbort = () => { abortController.abort(); this.wake?.() }
      signal?.addEventListener('abort', onAbort, { once: true })
      let sentPrewarm = false
      try {
        await new Promise<void>((resolve, reject) => {
          if (abortController.signal.aborted) { reject(new DOMException('Responses prewarm cancelled.', 'AbortError')); return }
          const onOpenAbort = () => reject(new DOMException('Responses prewarm cancelled.', 'AbortError'))
          abortController.signal.addEventListener('abort', onOpenAbort, { once: true })
          this.opened.then(
            () => { abortController.signal.removeEventListener('abort', onOpenAbort); resolve() },
            error => { abortController.signal.removeEventListener('abort', onOpenAbort); reject(error) },
          )
        })
        // Atomic claim: if a real stream() claimed this socket while opening, skip prewarm.
        if (this.warmupClaimed || this.sampling || this.sampled || this.currentId
          || this.failedOrClosed || abortController.signal.aborted) return
        this.receivedFrame = this.queue.length > 0
        sentPrewarm = true
        this.send({
          ...requestConfig,
          type: 'response.create',
          generate: false,
          previous_response_id: null,
          input: prewarmInput,
        })
        while (true) {
          const received = await this.next(abortController.signal)
          const event = options?.normalizeProviderEvent?.(received) ?? received
          if (event.type === 'response.completed') {
            const response = record(event.response)
            const id = typeof response?.id === 'string' && response.id.trim() ? response.id : undefined
            if (id && response?.status === 'completed') {
              this.currentId = id
              this.requestConfig = requestConfig
              this.prefix = []
              this.context = []
              this.prewarmedPrefixInput = prewarmInput
              this.prewarmedEmptyPrefix = true
              this.wireBaselineEffort = undefined
              const prewarmEffort = record(requestConfig.reasoning)?.effort
              this.wireActiveEffort = typeof prewarmEffort === 'string' && prewarmEffort ? prewarmEffort : undefined
              this.terminal = true
              const compression = record(response.image)?.context_compression
              this.effectiveCompression = compression === 'enabled' || compression === 'disabled' ? compression : undefined
            }
            return
          }
          if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') {
            // Best-effort prewarm: never poison the socket for real sampling if generate:false is rejected.
            this.currentId = undefined
            this.requestConfig = undefined
            this.prefix = []
            this.context = []
            this.prewarmedPrefixInput = []
            this.prewarmedEmptyPrefix = false
            this.wireBaselineEffort = undefined
            this.wireActiveEffort = undefined
            this.terminal = true
            return
          }
        }
      } catch {
        // If aborted/failed after putting generate:false on the wire, close so orphaned frames never desync stream().
        if (sentPrewarm) this.close()
      } finally {
        signal?.removeEventListener('abort', onAbort)
        if (this.prewarming === run) this.prewarming = undefined
      }
    })()
    this.prewarming = run
    return run
  }

  async claimWarmup(signal: AbortSignal): Promise<void> {
    this.warmupClaimed = true
    if (!this.prewarming) return
    const waitPrewarm = this.prewarming
    if (signal.aborted) throw new DOMException('Responses request cancelled.', 'AbortError')
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('Responses request cancelled.', 'AbortError'))
      signal.addEventListener('abort', onAbort, { once: true })
      void waitPrewarm.finally(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      })
    })
  }

  async *stream(request: OpenAIResponsesRequestBody, options: StreamOptions,
    recoveringVoice?: readonly string[], prepared = false, waitStartedAt?: number): AsyncGenerator<OpenAIResponsesStreamEvent> {
    const waiting = waitStartedAt ?? performance.now()
    await this.claimWarmup(options.signal)
    if (this.sampling) throw new Error('Responses WebSocket already has an active sample.')
    this.sampling = true
    this.terminal = false
    if (!options.subscription || request.model !== this.boundaryVoiceModel) this.boundaryVoiceModel = undefined
    this.metadataObserver = options.onMetadataEvent
    this.receivedFrame = this.queue.length > 0
    const abort = () => { this.close(); this.wake?.() }
    options.signal.addEventListener('abort', abort, { once: true })
    let finished = false
    let steeringAppliedInAttempt = false
    let submitted = this.automaticContinuation
    let createSent = false
    let socketContinuation = false
    let sentAt: number | undefined
    let sample: ResponsesWebSocketSample | undefined
    const timing = options.onTransportProgress && new ProviderReceiveTiming('websocket')
    this.activeTiming = timing
    this.activeResponseId = undefined
    this.pendingEngineTiming = undefined
    let created = false
    let attemptResponseId: string | undefined
    let responseObserved = false
    let resumableParent = false
    let remoteExecution = false
    let boundaryQueued = false
    const completedOutput = new Map<number, unknown>()
    let serverError: Error | undefined
    let inputWork = Promise.resolve()
    const takeInput = () => {
      if (!options.steering || !created || !this.currentId || this.sent || this.takingInput || this.terminal || options.signal.aborted) return
      this.takingInput = true
      inputWork = (async () => {
        const rawInputs = await options.steering!.receive()
        const inputs = rawInputs.filter(entry => !this.steeredInputIds.has(entry.id))
        if (!inputs.length) return
        // This subscription connection recovered a failed native voice handoff.
        // Keep the live prefix and let Core append speech at the next ordinary
        // boundary. Once claimed, a later batch cannot overtake that speech.
        // Standalone text and mixed initial batches keep native steering.
        if (!options.signal.aborted && (boundaryQueued
          || (this.boundaryVoiceModel && !this.accepted.size && inputs.every(delegatedVoice)))) {
          boundaryQueued = true
          this.diagnostics.observe(options, inputs, 'boundary', undefined, this.currentId)
          this.queue.push(markResponsesLocalControlEvent({ type: 'hbs.steering', inputs, status: 'boundary' }))
          this.wake?.()
          return
        }
        if (this.terminal || options.signal.aborted) {
          this.diagnostics.observe(options, inputs, 'failed')
          this.queue.push(markResponsesLocalControlEvent({
            type: 'hbs.steering', inputs, status: 'failed', message: 'The response finished before this input could be sent.',
          }))
          this.wake?.()
          return
        }
        for (const entry of inputs) this.steeredInputIds.add(entry.id)
        this.sent = inputs
        const frame = this.send({ type: 'response.steer', previous_response_id: this.currentId, input: inputs.map(userInput) })
        const steerBytes = Buffer.byteLength(frame)
        if (timing) timing.socket = { steerBytes, steerState: 'sent' }
        this.diagnostics.sent(options, inputs, this.currentId!, steerBytes)
      })().catch(error => this.fail(error instanceof Error ? error : new Error(String(error))))
        .finally(() => { this.takingInput = false; this.wake?.() })
    }
    const unsubscribe = options.steering?.subscribe(takeInput)
    try {
      if (options.signal.aborted) throw new DOMException('Responses request cancelled.', 'AbortError')
      await this.opened
      if (timing) timing.connection = {
        socketMode: this.sampled ? 'reused' : prepared ? 'prepared' : 'new',
        socketWaitMs: Math.round(performance.now() - waiting),
        ...(!this.sampled && { socketOpenMs: this.socketOpenMs }),
      }
      this.sampled = true
      const full = Array.isArray(request.input) ? request.input : []
      let history = options.historyInput
      // Actual projection uses references from this final input. This distinguishes
      // a fork entry from an identical ordinary user message at another position.
      let context = full === history ? [] : locatePrefixContext(full, history, Object.is)
      if (!context) {
        if (!locatePrefixContext(full, history, sameInput)) throw new Error('Responses prepared history does not match its input.')
        // A caller supplying copies cannot identify which of two equal items is
        // the pinned one. The full ordered prefix still supports safe continuation.
        history = full
        context = []
      }
      const priorState = {
        currentId: this.currentId,
        prefix: this.prefix,
        context: this.context,
        requestConfig: this.requestConfig,
        prewarmedEmptyPrefix: this.prewarmedEmptyPrefix,
        prewarmedPrefixInput: this.prewarmedPrefixInput,
        wireBaselineEffort: this.wireBaselineEffort,
        wireActiveEffort: this.wireActiveEffort,
        acknowledgedUsers: [...this.acknowledgedUsers],
        steeredInputIds: new Set(this.steeredInputIds),
      }
      let nextContext = this.context
      let nextRequestConfig = this.requestConfig
      let nextWireBaselineEffort = this.wireBaselineEffort
      let nextWireActiveEffort = this.wireActiveEffort
      const pendingSteerIds = new Set<string>()
      let steerContinuationPending = false
      const allAcceptedSteersPending = () => (
        steerContinuationPending
        && !this.sent
        && [...this.accepted.keys()].every(id => pendingSteerIds.has(id))
      )
      if (this.automaticContinuation) {
        sample = { connectionId: this.connectionId, mode: 'automatic', reason: 'steered', fullInputItems: full.length, sentInputItems: 0 }
        options.onWebSocketSubmission?.(true)
        this.acknowledgedUsers.length = 0
      } else {
        const { stream: _stream, background: _background, ...parameters } = request
        const {
          input: _input,
          previous_response_id: _previousResponseId,
          ...requestConfig
        } = parameters
        stripComparisonResponseId(requestConfig)
        const comparable = this.continuationHistory(history, options.turnContext)
        const previousConfig = this.requestConfig && !this.requestConfig.image && this.effectiveCompression && requestConfig.image
          ? { ...this.requestConfig, image: { context_compression: this.effectiveCompression } } : this.requestConfig
        const prewarmPrefix = this.prewarmedEmptyPrefix && this.prefix.length === 0 && this.context.length === 0
          ? this.prewarmedPrefixInput
          : undefined
        const requestTargetEffort = readRequestTargetEffort(full, requestConfig)
        const candidateDelta = prewarmPrefix !== undefined
          ? full.slice(prewarmPrefix.length)
          : comparable.slice(this.prefix.length)
        const atTurnBoundary = prewarmPrefix !== undefined
          || (candidateDelta.length > 0 && !isToolCallOutputItem(candidateDelta[0]))
        const allowEffortBridge = options.allowEffortConfigUpdate !== false
        let wireReasoning: Record<string, unknown> | undefined
        let effectiveRequestConfig: Record<string, unknown> = requestConfig
        const currentReasoning = record(requestConfig.reasoning)
        if (allowEffortBridge && this.wireBaselineEffort !== undefined && typeof currentReasoning?.effort === 'string') {
          wireReasoning = { ...currentReasoning, effort: this.wireBaselineEffort }
          effectiveRequestConfig = { ...requestConfig, reasoning: wireReasoning }
        } else if (allowEffortBridge && previousConfig !== undefined && atTurnBoundary) {
          const bridged = canBridgeReasoningEffortWithConfigUpdate(previousConfig, requestConfig)
          if (bridged && currentReasoning) {
            wireReasoning = { ...currentReasoning, effort: bridged.baselineEffort }
            effectiveRequestConfig = { ...requestConfig, reasoning: wireReasoning }
          }
        }
        const reason = !this.currentId ? 'no_previous_response'
          : previousConfig === undefined || (previousConfig !== effectiveRequestConfig && !isDeepStrictEqual(previousConfig, effectiveRequestConfig)) ? 'options_changed'
          : prewarmPrefix !== undefined
            ? (full.length < prewarmPrefix.length || !prewarmPrefix.every((item, index) => sameInput(item, full[index])) ? 'history_changed' : 'matched')
            : (comparable.length < this.prefix.length || !this.prefix.every((item, index) => sameInput(item, comparable[index]))) ? 'history_changed'
            : (this.context !== context && !isDeepStrictEqual(this.context, context)) ? 'context_changed' : 'matched'
        const matches = reason === 'matched'
        if (this.currentId && !matches && (this.accepted.size || this.sent)) throw new Error('Responses history changed while steering is pending; delivery must be reconciled before continuing.')
        const continuation = Boolean(this.currentId && matches)
        if (!continuation) this.steeredInputIds.clear()
        // The server already owns unchanged context; resend only new history.
        // After a generate:false prewarm, send only Turn 1 items beyond the warmed static prefix.
        let delta = continuation
          ? (prewarmPrefix !== undefined ? full.slice(prewarmPrefix.length) : comparable.slice(this.prefix.length))
          : full
        if (continuation) {
          const users = [...this.acknowledgedUsers]
          delta = delta.filter(item => {
            const index = users.findIndex(user => sameInput(user, item))
            if (index < 0) return true
            users.splice(index, 1); return false
          })
          const bridgedBaseline = this.wireBaselineEffort
            ?? (typeof wireReasoning?.effort === 'string' ? wireReasoning.effort : undefined)
          if (bridgedBaseline !== undefined) {
            const prevEffortRaw = record(previousConfig?.reasoning)?.effort
            const activeBefore = this.wireActiveEffort
              ?? (typeof prevEffortRaw === 'string' && prevEffortRaw ? prevEffortRaw : undefined)
            const deltaHasEffortUpdate = delta.some(item => {
              const entry = record(item)
              return entry?.type === 'configuration_update' && typeof record(entry.reasoning)?.effort === 'string'
            })
            const emittedEffortUpdate = !deltaHasEffortUpdate
              && Boolean(requestTargetEffort)
              && Boolean(activeBefore)
              && requestTargetEffort !== activeBefore
              && !isToolCallOutputItem(delta[0])
            if (emittedEffortUpdate && requestTargetEffort) {
              delta = [
                { type: 'configuration_update', reasoning: { effort: requestTargetEffort as OpenAIResponsesReasoningEffort } },
                ...delta,
              ]
            }
            nextWireBaselineEffort = bridgedBaseline
            nextWireActiveEffort = emittedEffortUpdate || deltaHasEffortUpdate
              ? (requestTargetEffort ?? activeBefore)
              : (activeBefore ?? requestTargetEffort)
          } else {
            nextWireBaselineEffort = undefined
            nextWireActiveEffort = requestTargetEffort
          }
        } else {
          nextWireBaselineEffort = undefined
          nextWireActiveEffort = requestTargetEffort
        }
        this.acknowledgedUsers.length = 0
        this.receivedFrame = this.queue.length > 0
        sentAt = performance.now()
        const clientMetadata = options.getClientMetadata?.()
        this.send({
          ...parameters,
          ...(continuation && wireReasoning ? { reasoning: wireReasoning } : {}),
          type: 'response.create',
          previous_response_id: continuation ? this.currentId : null,
          input: delta,
          ...(clientMetadata ? { client_metadata: { ...record(record(parameters)?.client_metadata), ...clientMetadata } } : {}),
        }, timing?.connection)
        sample = { connectionId: this.connectionId, mode: continuation ? 'delta' : 'full', reason, fullInputItems: full.length, sentInputItems: delta.length }
        createSent = true
        options.onTransportProgress?.('sent')
        socketContinuation = continuation
        submitted = true
        options.onWebSocketSubmission?.(true)
        nextContext = context
        nextRequestConfig = continuation ? effectiveRequestConfig : requestConfig
      }
      this.automaticContinuation = false
      while (true) {
        const received = await this.next(options.signal)
        // An automatic successor belongs to the next sample and its own identity guard.
        if (this.terminal && received.type === 'response.created') {
          this.queue.unshift(received)
          this.automaticContinuation = true
          yield markResponsesLocalControlEvent({ type: 'hbs.continuation' })
          finished = true; return
        }
        const event = options.normalizeProviderEvent?.(received) ?? received
        remoteExecution ||= isResponsesRemoteExecutionFrame(event)
        if (typeof event.type === 'string' && event.type.startsWith('response.') && !event.type.startsWith('response.steer')) {
          timing?.receive()
          if (timing) {
            const itemType = event.type === 'response.output_item.added' || event.type === 'response.output_item.done'
              ? record(event.item)?.type : undefined
            if (event.type === 'response.output_item.added' && itemType === 'reasoning') timing.noteReasoning('start')
            else if (event.type === 'response.reasoning_summary_text.delta'
              || event.type === 'response.reasoning_text.delta'
              || event.type === 'response.reasoning_summary.delta') timing.noteReasoning('delta')
            else if (event.type === 'response.output_item.done' && itemType === 'reasoning') timing.noteReasoning('done')
            else if ((event.type === 'response.output_item.added'
              && (itemType === 'function_call' || itemType === 'custom_tool_call' || itemType === 'message'))
              || event.type === 'response.output_text.delta'
              || event.type === 'response.function_call_arguments.delta'
              || event.type === 'response.custom_tool_call_input.delta') timing.noteActionable()
          }
          if (sample) {
            // Capture the parent before response.created replaces currentId. Keep it out of the public sample.
            options.onWebSocketSample?.(
              { ...sample, ...(sentAt === undefined ? {} : { firstResponseEventMs: Math.round(performance.now() - sentAt) }) },
              sample.mode === 'full' ? undefined : this.currentId,
            )
            sample = undefined
          }
        }
        if (event.type === 'hbs.steering') {
          yield event as unknown as OpenAIResponsesStreamEvent
          if (this.terminal && !this.accepted.size && !this.sent && !this.queue.some(item => item.type === 'hbs.steering')) {
            finished = true; return
          }
          continue
        }
        if (event.type === 'response.steer.accepted') {
          const steer = record(event.steer)
          if (typeof steer?.id !== 'string' || !this.sent) throw new Error('Responses steering acceptance has no matching submission.')
          this.accepted.set(steer.id, this.sent)
          this.diagnostics.observe(options, this.sent, 'accepted', steer.id)
          if (timing?.socket) timing.socket.steerState = 'accepted'
          this.acknowledgedUsers.push(...this.sent.map(entry => userInput({ ...entry, context: [] })))
          yield markResponsesLocalControlEvent({ type: 'hbs.steering', status: 'accepted', inputs: this.sent })
          this.sent = undefined
          takeInput()
          continue
        }
        if (event.type === 'response.steer.failed') {
          if (timing?.socket) timing.socket.steerState = 'failed'
          const steer = record(event.steer)
          const id = typeof steer?.id === 'string' ? steer.id : undefined
          const inputs = (id ? this.accepted.get(id) : undefined) ?? this.sent ?? []
          this.diagnostics.observe(options, inputs, 'failed', id)
          if (id) {
            this.accepted.delete(id)
            pendingSteerIds.delete(id)
          }
          if (inputs === this.sent) this.sent = undefined
          for (const input of inputs) {
            this.steeredInputIds.delete(input.id)
            const index = this.acknowledgedUsers.findIndex(value => sameInput(value, userInput({ ...input, context: [] })))
            if (index >= 0) this.acknowledgedUsers.splice(index, 1)
          }
          const error = record(event.error)
          yield markResponsesLocalControlEvent({
            type: 'hbs.steering', status: 'failed', inputs, message: typeof error?.message === 'string' ? error.message : 'The Provider did not apply this input.',
          })
          if (this.terminal && allAcceptedSteersPending()) {
            yield markResponsesLocalControlEvent({ type: 'hbs.continuation' })
            finished = true; return
          }
          if (this.terminal && !this.accepted.size && !this.sent) { finished = true; return }
          takeInput(); continue
        }
        if (event.type === 'response.steer.pending') {
          const steer = record(event.steer)
          const id = typeof steer?.id === 'string' ? steer.id : undefined
          if (id && this.accepted.has(id)) {
            this.diagnostics.observe(options, this.accepted.get(id)!, 'pending', id)
            pendingSteerIds.add(id)
            steerContinuationPending = true
          } else if (!id && this.accepted.size > 0) {
            for (const [acceptedId, inputs] of this.accepted) {
              this.diagnostics.observe(options, inputs, 'pending', acceptedId)
              pendingSteerIds.add(acceptedId)
            }
            steerContinuationPending = true
          } else if (this.terminal && !this.accepted.size && !this.sent) {
            steerContinuationPending = true
          } else {
            continue
          }
          if (this.terminal && allAcceptedSteersPending()) {
            yield markResponsesLocalControlEvent({ type: 'hbs.continuation' })
            finished = true; return
          }
          continue
        }
        if (event.type === 'response.created') {
          const response = record(event.response)
          if (typeof response?.id !== 'string' || !response.id.trim()) throw new Error('Responses created event is missing its response ID.')
          attemptResponseId = response.id
          this.activeResponseId = response.id
          this.currentId = response.id
          const pendingTiming = this.takePendingEngineTiming(response.id)
          if (pendingTiming && timing) {
            timing.engine = { ...timing.engine, ...pendingTiming }
          }
          completedOutput.clear()
          created = true
          if (createSent) options.onTransportProgress?.('connected', timing)
          if (this.accepted.size > 0) steeringAppliedInAttempt = true
          if (this.accepted.size && timing?.socket) timing.socket.steerState = 'applied'
          for (const [id, inputs] of this.accepted) {
            this.diagnostics.observe(options, inputs, 'applied', id, response.id)
            this.applied.push(...inputs)
          }
          this.accepted.clear()
          pendingSteerIds.clear()
          steerContinuationPending = false
          if (this.applied.length) yield markResponsesLocalControlEvent({ type: 'hbs.steering', status: 'applied', inputs: this.applied.splice(0) })
          takeInput()
        }
        const failedContinuation = options.hostOwnsReconnect && socketContinuation
          && event.type === 'response.failed' && record(event.response)?.status === 'failed'
        if (event.type === 'error' || failedContinuation) {
          const failure = responsesProtocolFailure(event)
          const activityObserved = responseObserved || steeringAppliedInAttempt || Boolean(this.sent)
            || this.accepted.size > 0 || responsesFrameHasActivity(event)
          const rejected = !activityObserved && request.store === false && createSent
          if (activityObserved) Object.assign(failure, { activityObserved: true })
          else if (rejected) Object.assign(failure, { activityObserved: false, socketContinuation })
          // An explicit continuation refusal must retire the socket before Core
          // retries. Other failed terminals still reconcile output and roll back.
          if (event.type === 'error' || rejectedSocketContinuationCode(failure)) {
            serverError = failure
            if (rejected) options.onWebSocketSubmission?.(false)
            throw serverError
          }
        }
        if (event.type === 'response.output_item.done' && Number.isSafeInteger(event.output_index)
          && Number(event.output_index) >= 0 && record(event.item)) {
          completedOutput.set(Number(event.output_index), event.item)
        }
        responseObserved ||= !createSent || request.store !== false || responsesFrameHasActivity(event)
        yield event as unknown as OpenAIResponsesStreamEvent
        if (['response.completed', 'response.incomplete', 'response.failed'].includes(String(event.type))) {
          this.terminal = true
          const response = record(event.response)
          const output: unknown[] = Array.isArray(response?.output) ? response.output
            : response?.output == null ? [...completedOutput.entries()].sort(([a], [b]) => a - b).map(([, item]) => item) : []
          const hasTerminalContinuationPayload = event.type === 'response.completed'
            || (event.type === 'response.incomplete' && (output.length > 0 || Boolean(this.accepted.size || this.sent)))
          const terminalResponseId = typeof response?.id === 'string' && response.id.trim()
            ? response.id
            : attemptResponseId
          // A steered terminal ends this sample even though no automatic successor
          // has arrived yet. A different incomplete reason cannot prove a handoff.
          const steered = event.type === 'response.incomplete' && response?.status === 'incomplete'
            && record(response.incomplete_details)?.reason === 'steered'
          resumableParent = (steered || (event.type === 'response.completed' && response?.status === 'completed'))
            && created && terminalResponseId === attemptResponseId
            && !output.some(item => isResponsesRemoteExecutionFrame({ type: 'response.output_item.done', item }))
          if (recoveringVoice && terminalResponseId && resumableParent && !steered && !remoteExecution
            && !this.sent && !this.accepted.size && !options.signal.aborted && !this.failure) {
            this.boundaryVoiceModel = request.model
            this.diagnostics.recovered(options, recoveringVoice, terminalResponseId)
          }
          if (hasTerminalContinuationPayload && terminalResponseId !== undefined) {
            this.currentId = terminalResponseId
            this.context = nextContext
            this.requestConfig = nextRequestConfig
            this.prewarmedEmptyPrefix = false
            this.prewarmedPrefixInput = []
            this.wireBaselineEffort = nextWireBaselineEffort
            this.wireActiveEffort = nextWireActiveEffort
            const compression = record(response?.image)?.context_compression
            this.effectiveCompression = compression === 'enabled' || compression === 'disabled' ? compression : undefined
            this.prefix = [...history, ...output.flatMap(item => record(item) ? responsesOutputAsInput(item as OpenAIResponsesInputItem) ?? [] : [])]
          } else if (hasTerminalContinuationPayload || steeringAppliedInAttempt || this.accepted.size > 0 || Boolean(this.sent)) {
            this.currentId = undefined
            this.prefix = []
            this.context = []
            this.requestConfig = undefined
            this.prewarmedEmptyPrefix = false
            this.prewarmedPrefixInput = []
            this.wireBaselineEffort = undefined
            this.wireActiveEffort = undefined
            this.steeredInputIds.clear()
          } else {
            this.currentId = priorState.currentId
            this.prefix = priorState.prefix
            this.context = priorState.context
            this.requestConfig = priorState.requestConfig
            this.prewarmedEmptyPrefix = priorState.prewarmedEmptyPrefix
            this.prewarmedPrefixInput = priorState.prewarmedPrefixInput
            this.wireBaselineEffort = priorState.wireBaselineEffort
            this.wireActiveEffort = priorState.wireActiveEffort
            this.acknowledgedUsers.splice(0, this.acknowledgedUsers.length, ...priorState.acknowledgedUsers)
            this.steeredInputIds.clear()
            for (const id of priorState.steeredInputIds) this.steeredInputIds.add(id)
          }
          await inputWork
          if (this.queue.some(candidate => candidate.type === 'hbs.steering')) continue
          if (allAcceptedSteersPending()) {
            yield markResponsesLocalControlEvent({ type: 'hbs.continuation' })
            finished = true; return
          }
          if (!this.accepted.size && !this.sent) { finished = true; return }
        }
      }
    } catch (error) {
      if (this.disconnected) this.diagnostics.disconnect(options, attemptResponseId, this.closeCode)
      if (timing && this.closeCode !== undefined) timing.socket = { ...timing.socket, closeCode: this.closeCode }
      const inputs = [...this.accepted.values()].flat().concat(this.sent ?? [])
      // Complete the original sample once. Core persists the already accepted
      // input with its tool results before a fresh connection reads the history.
      if (resumableParent && !remoteExecution && this.disconnected && this.closeCode === 1000
        && this.failure === error && !options.signal.aborted && !this.sent && this.accepted.size > 0) {
        this.diagnostics.observe(options, inputs, 'deferred', undefined, attemptResponseId, this.closeCode)
        this.accepted.clear()
        yield markResponsesLocalControlEvent({ type: 'hbs.steering', status: 'deferred', inputs })
        yield markResponsesLocalControlEvent({ type: 'hbs.continuation' })
        finished = true
        return
      }
      this.diagnostics.observe(options, inputs, 'unknown', undefined, undefined, this.closeCode)
      if (inputs.length) yield markResponsesLocalControlEvent({
        type: 'hbs.steering', status: 'unknown', inputs, message: 'Connection ended before steering delivery could be confirmed. The input has been retained; it was not resent.',
      })
      if (error instanceof Error && !options.signal.aborted) {
        if (!submitted && !inputs.length && !created && this.failure === error) throw new ResponsesSocketFailure('unsent', error)
        // 1009 proves rejection only for a create we sent before any inbound
        // frame, with no steering receipt or automatic successor to reconcile.
        if (createSent && !this.receivedFrame && !inputs.length && this.failure === error && this.closeCode === RESPONSES_WEBSOCKET_MESSAGE_TOO_BIG) {
          options.onWebSocketSubmission?.(false)
          throw new ResponsesSocketFailure('size-rejected', error)
        }
        if (inputs.length || ((submitted || created) && error !== serverError)) {
          throw new ResponsesSocketFailure('unknown', error, this.disconnected && !inputs.length && !steeringAppliedInAttempt)
        }
      }
      throw error
    } finally {
      unsubscribe?.()
      options.signal.removeEventListener('abort', abort)
      this.sampling = false
      this.activeTiming = undefined
      this.activeResponseId = undefined
      this.pendingEngineTiming = undefined
      if (!finished) this.close()
    }
  }
}

interface ResponsesWebSocketSessionEntry {
  readonly session: ResponsesWebSocketSession
  readonly authorization: string | undefined
  readonly createdAt: number
  ownerTurnId?: string
  preparedModel?: string
  detachPreparation?: () => void
  idleTimer?: ReturnType<typeof setTimeout>
}

export class ResponsesWebSocketTransport {
  private readonly sessions = new Map<string, ResponsesWebSocketSessionEntry>()
  // The subscription adapter scopes a transport to endpoint, credential and
  // session. Only the immediate replacement sample can confirm a safe recovery.
  private voiceRecovery?: { turnKey: string; model: string; inputIds: string[] }
  private readonly scope: 'turn' | 'session'
  private readonly idleTimeoutMs: number
  private readonly maxAgeMs: number
  private readonly onIdleEmpty?: () => void

  constructor(
    private readonly baseUrl: string,
    private readonly headers: Record<string, string> | ((sessionId: string, turnId: string) => Readonly<Record<string, string>>),
    private readonly connect: ConnectResponsesSocket = connectElectronResponsesSocket,
    transportOptions: Readonly<ResponsesWebSocketTransportOptions> = {},
  ) {
    this.scope = transportOptions.scope ?? 'turn'
    this.idleTimeoutMs = transportOptions.idleTimeoutMs ?? DEFAULT_SESSION_WEBSOCKET_IDLE_TIMEOUT_MS
    this.maxAgeMs = transportOptions.maxAgeMs ?? DEFAULT_SESSION_WEBSOCKET_MAX_AGE_MS
    this.onIdleEmpty = transportOptions.onIdleEmpty
  }

  private clearEntryTimer(entry: ResponsesWebSocketSessionEntry | undefined): void {
    if (entry?.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
  }

  private evictKey(key: string): void {
    const entry = this.sessions.get(key)
    if (!entry) return
    this.clearEntryTimer(entry)
    entry.detachPreparation?.()
    entry.session.close()
    this.sessions.delete(key)
  }

  private notifyIfIdleEmpty(): void {
    if (this.scope === 'session' && this.sessions.size === 0) {
      this.onIdleEmpty?.()
    }
  }

  private scheduleIdleEviction(key: string, entry: ResponsesWebSocketSessionEntry): void {
    this.clearEntryTimer(entry)
    if (this.scope !== 'session' || this.idleTimeoutMs <= 0 || entry.session.active || entry.session.hasPendingTurnState) return
    const timer = setTimeout(() => {
      if (!entry.session.active && this.sessions.get(key) === entry) {
        this.evictKey(key)
        this.notifyIfIdleEmpty()
      }
    }, this.idleTimeoutMs)
    timer.unref?.()
    entry.idleTimer = timer
  }

  /** Open only the existing session route. No create, turn claim or history. */
  prepare(sessionId: string, model: string, signal?: AbortSignal): void {
    if (signal?.aborted || this.scope !== 'session' || !sessionId || !model) return
    const key = JSON.stringify([sessionId])
    if (this.sessions.has(key)) return
    try {
      const headers = typeof this.headers === 'function' ? this.headers(sessionId, '') : this.headers
      const entry = this.openSession(key, headers, headers.Authorization ?? headers.authorization, undefined)
      entry.preparedModel = model
      if (signal) {
        const cancel = () => {
          if (entry.preparedModel !== undefined && this.sessions.get(key) === entry) this.evictKey(key)
        }
        entry.detachPreparation = () => signal.removeEventListener('abort', cancel)
        signal.addEventListener('abort', cancel, { once: true })
      }
      this.scheduleIdleEviction(key, entry)
    } catch {
      // A speculative connection has no request to fail. Actual sampling owns all fallback decisions.
    }
  }

  /** Open and optionally run a Codex-style generate:false KV-cache prewarm on the session route. */
  prewarm(
    sessionId: string,
    request: OpenAIResponsesPrewarmRequest,
    signal?: AbortSignal,
    options?: Readonly<{ normalizeProviderEvent?: StreamOptions['normalizeProviderEvent'] }>,
  ): Promise<void> {
    if (signal?.aborted || this.scope !== 'session' || !sessionId || !request.model) {
      return Promise.resolve()
    }
    this.prepare(sessionId, request.model, signal)
    const key = JSON.stringify([sessionId])
    const entry = this.sessions.get(key)
    if (!entry || entry.session.failedOrClosed || entry.ownerTurnId !== undefined) return Promise.resolve()
    return entry.session.prewarm(request, signal, options).finally(() => {
      if (this.sessions.get(key) === entry && !entry.session.active) {
        this.scheduleIdleEviction(key, entry)
      }
    })
  }

  async *stream(request: OpenAIResponsesRequestBody, options: StreamOptions): AsyncGenerator<OpenAIResponsesStreamEvent> {
    const turnKey = JSON.stringify([options.sessionId, options.turnId])
    const sessionKey = JSON.stringify([options.sessionId])
    const headers = typeof this.headers === 'function' ? this.headers(options.sessionId, options.turnId) : this.headers
    const authorization = headers.Authorization ?? headers.authorization
    let key = turnKey
    let isolatedTurnSocket = false
    if (this.scope === 'session') {
      const existing = this.sessions.get(sessionKey)
      const retained = this.sessions.get(turnKey)
      if (retained || (existing?.session.active && existing.preparedModel === undefined)
        || (existing?.session.hasPendingTurnState && existing.ownerTurnId !== options.turnId)) {
        // An acknowledged steer or queued successor still belongs to the
        // originating turn while Core is between samples (e.g. running a tool).
        isolatedTurnSocket = true
        this.clearEntryTimer(retained)
      } else {
        key = sessionKey
        this.clearEntryTimer(existing)
        if (existing) {
          const sameTurnPending = existing.ownerTurnId === options.turnId && existing.session.hasPendingTurnState
          if (
            (!sameTurnPending && (
              existing.session.failedOrClosed
              || existing.authorization !== authorization
              || (existing.preparedModel !== undefined && existing.preparedModel !== request.model)
              || (this.maxAgeMs > 0 && Date.now() - existing.createdAt >= this.maxAgeMs)
              || (existing.ownerTurnId !== undefined && existing.ownerTurnId !== options.turnId && !existing.session.reusableAcrossTurns)
            ))
            || existing.session.reconnectable
          ) {
            this.evictKey(sessionKey)
          }
        }
      }
    }
    let recovered = false
    try {
      for (;;) {
        const waitStartedAt = performance.now()
        let entry = this.sessions.get(key)
        if (entry && entry.preparedModel !== undefined) {
          await entry.session.claimWarmup(options.signal)
        }
        if (entry && (
          entry.session.reconnectable
          || (!(entry.ownerTurnId === options.turnId && entry.session.hasPendingTurnState) && entry.session.failedOrClosed)
        )) {
          this.evictKey(key)
          entry = undefined
        }
        entry ??= this.openSession(key, headers, authorization, options.onMetadataEvent)
        const prepared = entry.preparedModel !== undefined
        entry.detachPreparation?.()
        entry.detachPreparation = undefined
        entry.preparedModel = undefined
        entry.ownerTurnId = options.turnId
        const session = entry.session
        const recovery = this.voiceRecovery
        const recoveringVoice = options.subscription && recovery?.turnKey === turnKey && recovery.model === request.model
          ? recovery.inputIds : undefined
        if (recovery?.turnKey === turnKey) this.voiceRecovery = undefined
        let observed = false
        try {
          for await (const event of session.stream(request, options, recoveringVoice, prepared, waitStartedAt)) {
            observed = true
            if (this.scope === 'session' && !isolatedTurnSocket && options.subscription && request.model
              && event.type === 'hbs.steering' && event.status === 'deferred' && event.inputs.every(delegatedVoice)) {
              this.voiceRecovery = { turnKey, model: request.model, inputIds: event.inputs.map(input => input.id) }
            }
            yield event
          }
          return
        } catch (error) {
          const code = record(error)?.code
          if (options.hostOwnsReconnect || observed || recovered || options.signal.aborted || !session.reconnectable
            || (code !== 'previous_response_not_found' && code !== 'websocket_connection_limit_reached')) throw error
          // The server explicitly rejected the continuation. Reconnect with the
          // full request, including tool results the host already committed.
          options.onWebSocketSubmission?.(false)
          recovered = true
        }
      }
    } finally {
      if (isolatedTurnSocket) {
        const entry = this.sessions.get(turnKey)
        if (entry && !entry.session.active && (entry.session.failedOrClosed || !entry.session.hasPendingTurnState)) {
          this.evictKey(turnKey)
          this.notifyIfIdleEmpty()
        }
      } else if (this.scope === 'session') {
        const current = this.sessions.get(key)
        if (current && (current.session.failedOrClosed || current.session.reconnectable)) {
          this.evictKey(key)
          this.notifyIfIdleEmpty()
        } else if (current && !current.session.active) {
          this.scheduleIdleEviction(key, current)
        } else {
          this.notifyIfIdleEmpty()
        }
      }
    }
  }

  private openSession(
    key: string,
    headers: Readonly<Record<string, string>>,
    authorization: string | undefined,
    onMetadataEvent: StreamOptions['onMetadataEvent'],
  ): ResponsesWebSocketSessionEntry {
    const url = new URL(resolveOpenAIResponsesEndpoint(this.baseUrl))
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
    try {
      const entry: ResponsesWebSocketSessionEntry = {
        session: new ResponsesWebSocketSession(url.toString(), headers, this.connect, onMetadataEvent),
        authorization,
        createdAt: Date.now(),
      }
      this.sessions.set(key, entry)
      return entry
    } catch (error) {
      if (!(error instanceof Error)) throw error
      throw new ResponsesSocketFailure('unsent', error)
    }
  }

  evictSession(sessionId: string): void {
    this.voiceRecovery = undefined
    this.evictKey(JSON.stringify([sessionId]))
    this.notifyIfIdleEmpty()
  }

  release(sessionId: string, turnId: string): void {
    if (this.voiceRecovery?.turnKey === JSON.stringify([sessionId, turnId])) this.voiceRecovery = undefined
    this.evictKey(JSON.stringify([sessionId, turnId]))
    if (this.scope === 'session') {
      const sessionKey = JSON.stringify([sessionId])
      const entry = this.sessions.get(sessionKey)
      if (entry && !entry.session.active && (
        entry.session.failedOrClosed
        || entry.session.reconnectable
        || (entry.ownerTurnId === turnId && !entry.session.reusableAcrossTurns)
      )) {
        this.evictKey(sessionKey)
        this.notifyIfIdleEmpty()
      } else if (entry && !entry.session.active) {
        this.scheduleIdleEviction(sessionKey, entry)
      } else {
        this.notifyIfIdleEmpty()
      }
    }
  }

  hasSession(sessionId: string, turnId: string): boolean {
    return this.sessions.has(JSON.stringify([sessionId, turnId]))
      || (this.scope === 'session' && this.sessions.has(JSON.stringify([sessionId])))
  }

  close(): void {
    this.voiceRecovery = undefined
    for (const entry of this.sessions.values()) {
      this.clearEntryTimer(entry)
      entry.detachPreparation?.()
      entry.session.close()
    }
    this.sessions.clear()
  }
}
