// SPDX-License-Identifier: MPL-2.0
import { Stream } from 'openai/core/streaming'
import { isResponsesBufferingFrame, isResponsesRemoteExecutionFrame } from '../openai-responses/types'
import { CodexTurnStates } from './openai-codex-turn-state'
import type { HarnessModel, HarnessModelCapabilities, HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { OPENAI_CODEX_MODEL } from '@shared/providers/providerDefaults'
import { readCodexAccessTokenAccountId, type ProviderOAuthCredentials } from '../auth/provider-oauth'
import { responsesFrameHasActivity, responsesProtocolFailure } from '../protocol/openai-protocol-error'
import { modelRequestFetch, resolveProviderHostFetch } from '../protocol/host-fetch'
import { observeProviderFetch } from '../protocol/provider-request-manifest-observer'
import { OpenAIInferenceClient } from '../protocol/openai-inference-client'
import { inheritProviderImageRequestPreparation } from '../assets/provider-image-request-budget'
import { createResponsesHarnessModel, type ResponsesHarnessModelTransport } from '../openai-responses/harness-model'
import { isModernOpenAIGptModel } from '../openai-responses/model-policy'
import { createSizeFallbackResponsesStream } from '../openai-responses/http-size-fallback'
import { createCodexResponsesEventNormalizer } from '../openai-responses/codex-terminal-event'
import { isInterruptedResponsesSocket, isReplayableSocketRejection, isResponsesSocketSizeRejection, ResponsesWebSocketTransport, unsentResponsesSocketFailure } from '../openai-responses/responses-websocket'
import type { OpenAIResponsesStreamEvent } from '../openai-responses/types'
import type { ProviderConfig } from '../../ai/types'
import type { ConnectResponsesSocket, OpenAIResponsesPrewarmRequest } from '../openai-responses/responses-websocket'
import {
  OPENAI_CODEX_TURN_STATE_HEADER,
  createOpenAICodexWireSessionHeaders,
  extractOpenAICodexTurnStateFromHeaders,
  isCodexMetadataEvent,
  redactCodexResponseError,
  resolveOpenAICodexResponsesBaseUrl,
  resolveOpenAICodexRuntimeModel,
} from './openai-codex-model-runtime'

interface CreateOpenAICodexHarnessModelOptions {
  readonly getConfig: () => Readonly<ProviderConfig>
  readonly resolveCredentials: (refresh?: { forceRefresh: true; expectedAccess: string }) => Promise<ProviderOAuthCredentials | null>
  readonly registerAbortController: (
    sessionId: string,
    controller: AbortController,
  ) => (() => void)
  readonly resolveSessionAffinitySessionId?: (sessionId: string) => string | undefined
  /** @internal Loopback injection for interactive protocol tests. */
  readonly connectResponsesSocket?: ConnectResponsesSocket
}

interface OpenAICodexHarnessModel extends HarnessModel {
  readonly capabilities: Readonly<HarnessModelCapabilities>
  readonly hasSession: (sessionId: string) => boolean
  readonly prepareSessionTransport: (sessionId: string, model: string, signal?: AbortSignal, turnId?: string) => void
  readonly prewarmSessionTransport: (sessionId: string, request: OpenAIResponsesPrewarmRequest, signal?: AbortSignal) => Promise<void>
  readonly close: () => void
}

/** Keep the outer status, retry hints and error type that SDK legacy streaming discards. */
async function* codexSseEvents(response: Response, signal: AbortSignal): AsyncGenerator<OpenAIResponsesStreamEvent> {
  const controller = new AbortController()
  const abort = () => controller.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    const events = Stream.fromSSEResponse<{ event: string | null; data: unknown }>(response, controller, undefined, true, 'events')
    for await (const { event, data } of events) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Codex SSE event.')
      const frame = data as Record<string, unknown>
      const type = event === 'error' || frame.error != null ? 'error' : frame.type ?? event
      if (typeof type !== 'string') throw new Error('Invalid Codex SSE event type.')
      if (type === 'error' || type === 'response.failed') {
        yield { ...frame, type, headers: frame.headers ?? response.headers } as unknown as OpenAIResponsesStreamEvent
      } else {
        yield { ...frame, type } as OpenAIResponsesStreamEvent
      }
    }
  } finally {
    signal.removeEventListener('abort', abort)
    controller.abort()
  }
}

/** Shares the Responses protocol implementation while retaining subscription credential ownership. */
export function createOpenAICodexHarnessModel(
  options: Readonly<CreateOpenAICodexHarnessModelOptions>,
): OpenAICodexHarnessModel {
  const httpFallbackTurns = new Map<string, { readonly route: string; readonly sizeRejected: boolean }>()
  const turnStates = new CodexTurnStates()
  const socketFailures = new Map<string, number>()
  const transports = new Map<string, ResponsesWebSocketTransport>()
  const latestCredentialsByRoute = new Map<string, ProviderOAuthCredentials>()
  const activeTurnKeysByRoute = new Map<string, Set<string>>()
  const addActiveTurnKey = (sessionRouteKey: string, turnKey: string): void => {
    let activeSet = activeTurnKeysByRoute.get(sessionRouteKey)
    if (!activeSet) {
      activeSet = new Set<string>()
      activeTurnKeysByRoute.set(sessionRouteKey, activeSet)
    }
    activeSet.add(turnKey)
  }

  const hasActiveTurnKeys = (sessionRouteKey: string): boolean => {
    const activeSet = activeTurnKeysByRoute.get(sessionRouteKey)
    return Boolean(activeSet && activeSet.size > 0)
  }

  const release = (sessionId: string, turnId: string) => {
    const turnKey = JSON.stringify([sessionId, turnId])
    httpFallbackTurns.delete(turnKey)
    socketFailures.delete(turnKey)
    turnStates.release(sessionId, turnId)
    for (const [routeKey, activeSet] of activeTurnKeysByRoute.entries()) {
      activeSet.delete(turnKey)
      if (activeSet.size === 0) activeTurnKeysByRoute.delete(routeKey)
    }
    for (const transport of transports.values()) {
      transport.release(sessionId, turnId)
    }
  }

  const close = () => {
    for (const transport of transports.values()) transport.close()
    httpFallbackTurns.clear()
    socketFailures.clear()
    transports.clear()
    latestCredentialsByRoute.clear()
    activeTurnKeysByRoute.clear()
    turnStates.clear()
  }

  const accountHeadersFor = (current: ProviderOAuthCredentials): Record<string, string> => {
    const accountId = current.accountId || readCodexAccessTokenAccountId(current.access)
    return accountId ? { 'chatgpt-account-id': accountId } : {}
  }

  const resolveSessionRoute = (sessionId: string, baseUrl: string, current: ProviderOAuthCredentials) => {
    const route = JSON.stringify([baseUrl, current.credentialId])
    const affinitySessionId = options.resolveSessionAffinitySessionId?.(sessionId)?.trim() || sessionId
    const sessionHeaders = createOpenAICodexWireSessionHeaders({
      sessionId, affinitySessionId, credentialId: current.credentialId, baseUrl,
    })
    const sessionRouteKey = JSON.stringify([sessionId, baseUrl, current.credentialId])
    return { route, sessionHeaders, sessionRouteKey }
  }

  const getOrCreateSessionTransport = (sessionId: string, baseUrl: string, current: ProviderOAuthCredentials) => {
    const { route, sessionHeaders, sessionRouteKey } = resolveSessionRoute(sessionId, baseUrl, current)
    latestCredentialsByRoute.set(sessionRouteKey, current)
    let connection = transports.get(sessionRouteKey)
    if (!connection) {
      const createdConnection = new ResponsesWebSocketTransport(
        baseUrl,
        (sid, turnId) => {
          const resolved = latestCredentialsByRoute.get(sessionRouteKey) ?? current
          const turnState = turnId ? turnStates.bind(sid, turnId, route).value : undefined
          return {
            Authorization: `Bearer ${resolved.access}`,
            ...accountHeadersFor(resolved),
            ...sessionHeaders,
            ...(turnState ? { [OPENAI_CODEX_TURN_STATE_HEADER]: turnState } : {}),
            originator: 'hongbaoshu',
            'OpenAI-Beta': 'responses_websockets=2026-02-06',
          }
        },
        options.connectResponsesSocket,
        {
          scope: 'session',
          onIdleEmpty: () => {
            if (!hasActiveTurnKeys(sessionRouteKey) && transports.get(sessionRouteKey) === createdConnection) {
              transports.delete(sessionRouteKey)
              latestCredentialsByRoute.delete(sessionRouteKey)
            }
          },
        },
      )
      connection = createdConnection
      transports.set(sessionRouteKey, createdConnection)
    }
    return { connection, route, sessionRouteKey }
  }

  const prepareSessionTransport = (sessionId: string, modelId: string, signal?: AbortSignal, turnId?: string): void => {
    if (signal?.aborted || !sessionId || !modelId) return
    const config = { ...options.getConfig() }
    if (config.model !== modelId || !isModernOpenAIGptModel(modelId)
      || (turnId && httpFallbackTurns.has(JSON.stringify([sessionId, turnId])))) return
    void (async () => {
      const credentials = await options.resolveCredentials().catch(() => null)
      if (signal?.aborted || !credentials?.access || credentials.provider !== 'openai-codex') return
      const runtimeModel = resolveOpenAICodexRuntimeModel(modelId, config.baseUrl)
      const baseUrl = resolveOpenAICodexResponsesBaseUrl(runtimeModel.baseUrl)
      const { connection } = getOrCreateSessionTransport(sessionId, baseUrl, credentials)
      connection.prepare(sessionId, runtimeModel.id, signal)
    })()
  }

  const prewarmSessionTransport = async (
    sessionId: string,
    request: OpenAIResponsesPrewarmRequest,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (signal?.aborted || !sessionId || !request.model) return
    const config = { ...options.getConfig() }
    if (config.model !== request.model || !isModernOpenAIGptModel(request.model)) return
    const credentials = await options.resolveCredentials().catch(() => null)
    if (signal?.aborted || !credentials?.access || credentials.provider !== 'openai-codex') return
    const runtimeModel = resolveOpenAICodexRuntimeModel(request.model, config.baseUrl)
    const baseUrl = resolveOpenAICodexResponsesBaseUrl(runtimeModel.baseUrl)
    const { connection } = getOrCreateSessionTransport(sessionId, baseUrl, credentials)
    await connection.prewarm(sessionId, { ...request, model: runtimeModel.id }, signal, {
      normalizeProviderEvent: createCodexResponsesEventNormalizer(),
    })
  }

  return {
    get capabilities() {
      const { model, finalOutputJsonSchemaCapabilityOverride } = options.getConfig()
      const modern = isModernOpenAIGptModel(model ?? OPENAI_CODEX_MODEL)
      return Object.freeze({
        toolCalls: true,
        reasoning: true,
        ...(modern ? { asyncToolCalls: true } : {}),
        ...(modern && finalOutputJsonSchemaCapabilityOverride !== false ? { finalOutputJsonSchema: true } : {}),
      })
    },
    hasSession: (sessionId: string) => {
      for (const transport of transports.values()) {
        if (transport.hasSession(sessionId, '')) return true
      }
      return false
    },
    prepareSessionTransport,
    prewarmSessionTransport,
    releaseTurn: release,
    close,
    async *stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
      const config = { ...options.getConfig() }
      const secrets = new Set([config.apiKey, config.authToken, config.oauthCredentials?.access, config.oauthCredentials?.refresh]
        .filter((value): value is string => Boolean(value)))
      const model = resolveOpenAICodexRuntimeModel(request.modelId ?? config.model, config.baseUrl)
      const baseUrl = resolveOpenAICodexResponsesBaseUrl(model.baseUrl)
      const turnKey = JSON.stringify([request.sessionId, request.turnId])
      let onSocketIdle: (() => void) | undefined
      const transport: ResponsesHarnessModelTransport = {
        async stream(wire, streamOptions) {
          let creation: OpenAIResponsesStreamEvent | undefined
          async function* authenticated(): AsyncGenerator<OpenAIResponsesStreamEvent> {
            const initialCredentials = await options.resolveCredentials()
            streamOptions.signal.throwIfAborted()
            if (!initialCredentials?.access || initialCredentials.provider !== 'openai-codex') {
              throw Object.assign(new Error('ChatGPT subscription credentials are unavailable.'), { code: 'openai_codex_credentials_missing' })
            }
            let credentials: ProviderOAuthCredentials = initialCredentials
            secrets.add(credentials.access)
            secrets.add(credentials.refresh)
            const accountHeaders = accountHeadersFor
            const resolveSessionIdentity = (current: ProviderOAuthCredentials) => resolveSessionRoute(request.sessionId, baseUrl, current)
            const sampleHttp = (current: ProviderOAuthCredentials, sizeRejected: boolean) => {
              onSocketIdle = undefined
              const { route, sessionHeaders } = resolveSessionIdentity(current)
              const state = turnStates.bind(request.sessionId, request.turnId, route)
              const turnState = state.value
              const baseFetch = observeProviderFetch(modelRequestFetch(config, resolveProviderHostFetch(config.providerFetch)), streamOptions.onTransportProgress)
              const observingFetch: typeof fetch = async (resource, init) => {
                const response = await baseFetch(resource, init)
                const extracted = extractOpenAICodexTurnStateFromHeaders(response.headers)
                state.value ??= extracted
                return response
              }
              const client = new OpenAIInferenceClient({
                baseURL: baseUrl,
                apiKey: current.access,
                organization: null,
                project: null,
                fetch: observingFetch,
                defaultHeaders: {
                  ...accountHeaders(current),
                  ...sessionHeaders,
                  ...(turnState ? { [OPENAI_CODEX_TURN_STATE_HEADER]: turnState } : {}),
                  originator: 'hongbaoshu',
                  'OpenAI-Beta': 'responses=experimental',
                  Accept: 'text/event-stream',
                },
              })
              if (sizeRejected) streamOptions.onHttpSizeFallbackSubmission?.()
              else streamOptions.onWebSocketSubmission?.(false)
              return createSizeFallbackResponsesStream(
                client,
                wire,
                streamOptions.signal,
                sizeRejected ? streamOptions.onHttpSizeFallbackResponse : undefined,
                response => codexSseEvents(response, streamOptions.signal),
              )
            }
            let refreshRequested = false
            const refreshUnauthorized = async (
              error: unknown,
              attempt: number,
              observed: boolean,
            ): Promise<boolean> => {
              if (refreshRequested || attempt !== 0 || observed || streamOptions.signal.aborted) return false
              if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 401) return false
              refreshRequested = true
              const refreshed = await options.resolveCredentials({ forceRefresh: true, expectedAccess: credentials.access })
              if (refreshed) {
                secrets.add(refreshed.access)
                secrets.add(refreshed.refresh)
              }
              streamOptions.signal.throwIfAborted()
              if (!refreshed || refreshed.provider !== 'openai-codex' || refreshed.credentialId !== credentials.credentialId || !refreshed.access) return false
              credentials = refreshed
              creation = undefined
              return true
            }
            const sampleHttpWithRefresh = async function* (
              baseAttempt: number,
              sizeRejected: boolean,
            ): AsyncGenerator<OpenAIResponsesStreamEvent> {
              for (let httpAttempt = 0; ; httpAttempt++) {
                let stream: AsyncIterable<OpenAIResponsesStreamEvent>
                try {
                  stream = await sampleHttp(credentials, sizeRejected)
                } catch (error) {
                  if (await refreshUnauthorized(error, baseAttempt + httpAttempt, false)) continue
                  throw error
                }
                const { route } = resolveSessionIdentity(credentials)
                const state = turnStates.bind(request.sessionId, request.turnId, route)
                const normalizeEvent = createCodexResponsesEventNormalizer()
                let activity = false
                let refreshed = false
                for await (const event of stream) {
                  if (isCodexMetadataEvent(event.type)) {
                    if ('headers' in event) state.value ??= extractOpenAICodexTurnStateFromHeaders(event.headers)
                    if (!isResponsesBufferingFrame(event)) continue
                  }
                  const normalized = normalizeEvent(event as unknown as Record<string, unknown>) as unknown as OpenAIResponsesStreamEvent
                  activity ||= responsesFrameHasActivity(normalized)
                  if (normalized.type === 'error' || normalized.type === 'response.failed') {
                    const failure = responsesProtocolFailure(normalized)
                    if (await refreshUnauthorized(failure, baseAttempt + httpAttempt, activity)) {
                      refreshed = true
                      break
                    }
                    if (sizeRejected && !activity && failure.status !== undefined && [401, 402, 403, 429].includes(failure.status)) {
                      streamOptions.onHttpSizeFallbackResponse?.(failure.status)
                    }
                    if (normalized.type === 'error') throw Object.assign(failure, { activityObserved: activity })
                  }
                  const terminal = normalized.type === 'response.completed'
                    || normalized.type === 'response.incomplete'
                    || normalized.type === 'response.failed'
                  yield normalized
                  if (terminal) return
                }
                if (refreshed) continue
                return
              }
            }
            for (let attempt = 0; attempt < 2; attempt++) {
              const { connection, route, sessionRouteKey } = getOrCreateSessionTransport(request.sessionId, baseUrl, credentials)
              const state = turnStates.bind(request.sessionId, request.turnId, route)
              addActiveTurnKey(sessionRouteKey, turnKey)
              const fallback = httpFallbackTurns.get(turnKey)
              if (fallback?.route === route) {
                yield* sampleHttpWithRefresh(attempt, fallback.sizeRejected)
                return
              }
              let observed = false
              let activity = false
              let refreshed = false
              let sideEffect = false
              let interrupted = false
              const interruptSocket = () => {
                if (interrupted || sideEffect || request.signal.aborted) return
                interrupted = true
                const failures = (socketFailures.get(turnKey) ?? 0) + 1
                socketFailures.set(turnKey, failures)
                if (failures >= 2) httpFallbackTurns.set(turnKey, { route, sizeRejected: false })
              }
              onSocketIdle = interruptSocket
              try {
                for await (const event of connection.stream(wire, {
                  ...streamOptions,
                  hostOwnsReconnect: true,
                  normalizeProviderEvent: createCodexResponsesEventNormalizer(),
                  getClientMetadata: () => state.value ? { [OPENAI_CODEX_TURN_STATE_HEADER]: state.value } : undefined,
                  onMetadataEvent: metadataEvent => {
                    const extracted = extractOpenAICodexTurnStateFromHeaders(metadataEvent.headers)
                    state.value ??= extracted
                  },
                })) {
                  observed = true
                  activity ||= responsesFrameHasActivity(event)
                  if (event.type === 'response.failed'
                    && await refreshUnauthorized(responsesProtocolFailure(event), attempt, activity)) {
                    refreshed = true
                    break
                  }
                  sideEffect ||= isResponsesRemoteExecutionFrame(event) || event.type === 'hbs.continuation'
                    || event.type === 'hbs.steering' && (event.status === 'accepted' || event.status === 'unknown')
                  yield event
                }
                if (refreshed) continue
                return
              } catch (error) {
                const active = activity || (error instanceof Error && 'activityObserved' in error && error.activityObserved === true)
                if (await refreshUnauthorized(error, attempt, active)) continue
                if (isInterruptedResponsesSocket(error)) {
                  interruptSocket()
                  throw error
                }
                if (isReplayableSocketRejection(error)) {
                  httpFallbackTurns.set(turnKey, { route, sizeRejected: false })
                  throw error
                }
                if (!observed && !streamOptions.signal.aborted && isResponsesSocketSizeRejection(error)) {
                  httpFallbackTurns.set(turnKey, { route, sizeRejected: true })
                  yield* sampleHttpWithRefresh(attempt, true)
                  return
                }
                // A rejected HTTP upgrade has not submitted a model response or any tools.
                const handshake = unsentResponsesSocketFailure(error)
                if (!handshake || observed || streamOptions.signal.aborted) throw error
                if (await refreshUnauthorized(handshake, attempt, false)) continue
                const status = 'status' in handshake ? handshake.status : undefined
                if (status !== undefined && ![404, 405, 426, 501, 502, 503, 504].includes(Number(status))) throw error
                httpFallbackTurns.set(turnKey, { route, sizeRejected: false })
                yield* sampleHttpWithRefresh(attempt, false)
                return
              }
            }
          }
          async function* admitted(): AsyncGenerator<OpenAIResponsesStreamEvent> {
            for await (const event of authenticated()) {
              // An empty acknowledgement can still be rejected for expired auth.
              // A new WS or POST attempt may send only a minimal terminal frame.
              if (event.type === 'response.created' && !responsesFrameHasActivity(event)) {
                creation = event
                if (isResponsesBufferingFrame(event)) yield { type: 'safety_buffering' }
                continue
              }
              if (creation && (responsesFrameHasActivity(event) || event.type === 'response.failed')) {
                yield creation
                creation = undefined
              }
              yield event
            }
          }
          return admitted()
        },
      }
      const adapter = createResponsesHarnessModel({
        getConfig: () => ({ ...config, provider: 'openai-codex', model: config.model ?? model.id, baseUrl }),
        getTransport: () => transport,
        onStreamIdleTimeout: () => onSocketIdle?.(),
        registerAbortController: options.registerAbortController,
      })
      const bound = request.modelId === model.id ? request : { ...request, modelId: model.id }
      const releasePreparation = inheritProviderImageRequestPreparation(request, bound)
      try {
        for await (const event of adapter.stream(bound)) {
          yield redactCodexResponseError(event, secrets)
        }
      } finally {
        releasePreparation()
      }
    },
  }
}
