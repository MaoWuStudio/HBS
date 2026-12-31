// SPDX-License-Identifier: MPL-2.0
import { HarnessAbortError, type HarnessModelEvent, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import { advancesProviderRequest, type ProviderRequestProgress } from '@shared/providers/providerRecovery'
import type { ProviderReceiveTiming, ProviderTransportProgress } from './provider-request-manifest-observer'
import type { ProviderRequestProtocol } from './provider-request-manifest'

interface ProviderResponseTiming {
  modelTurn: number
  attempt: number
  wire: number
  protocol?: ProviderRequestProtocol
  transport: 'http' | 'websocket'
  firstChunkMs: number
  streamMs: number
  requestToSendMs?: number
  localPrepMs?: number
  firstReasoningMs?: number
  reasoningStreamMs?: number
  firstOutputMs?: number
  preOutputWaitMs?: number
  outputStreamMs?: number
  networkAndGatewayMs?: number
  afterStreamMs: number
  wireServiceTier?: string
  observedServiceTier?: string
}

/** Usage, empty role frames and diagnostics are not model output. */
export function hasProviderOutput(event: HarnessModelEvent): boolean {
  return event.type !== 'metadata' && event.type !== 'error' && event.type !== 'usage' && event.type !== 'done' && event.type !== 'steering'
    && !((event.type === 'text_delta' || event.type === 'reasoning_delta') && event.delta.length === 0)
}

/** A Core request owns one terminal observation, even across multiple wire sends. */
export function createProviderRequestLifecycle(
  request: Pick<HarnessModelRequest, 'requestId' | 'signal'>,
  owner: { requestId: string; modelTurn: number; attempt: number } | undefined,
  emit?: (progress: ProviderRequestProgress) => void,
  recordTiming?: (timing: ProviderResponseTiming) => void,
) {
  if ((!emit && !recordTiming) || !owner || owner.requestId !== request.requestId) return
  const { requestId, modelTurn: turnSequence, attempt } = owner
  let last: ProviderRequestProgress | undefined
  let wire = 0
  let complete = false
  let protocol: ProviderRequestProtocol | undefined
  let nextTier: string | undefined
  let wireServiceTier: string | undefined
  let observedServiceTier: string | undefined
  const startedAt = performance.now()
  let sentAt = 0
  let received: ProviderReceiveTiming | undefined
  let wireProtocol: ProviderRequestProtocol | undefined
  const flushTiming = () => {
    if (!received) return
    const {
      first, last, firstReasoning, reasoningEnd, firstActionable,
      transport, media, socket, connection, preparation, engine,
    } = received
    received = undefined
    if (first === undefined || last === undefined) return
    try {
      const requestToSendMs = wire === 1 ? Math.max(0, Math.round(sentAt - startedAt)) : undefined
      const localPrepMs = requestToSendMs !== undefined
        ? Math.max(0, requestToSendMs - (connection?.socketWaitMs ?? 0))
        : undefined
      const firstChunkMs = Math.max(0, Math.round(first - sentAt))
      const streamMs = Math.max(0, Math.round(last - first))
      const clampedReasoningStart = firstReasoning !== undefined ? Math.min(Math.max(firstReasoning, first), last) : undefined
      const clampedReasoningEnd = reasoningEnd !== undefined && clampedReasoningStart !== undefined
        ? Math.min(Math.max(reasoningEnd, clampedReasoningStart), last)
        : undefined
      const clampedActionable = firstActionable !== undefined ? Math.min(Math.max(firstActionable, first), last) : undefined
      const firstReasoningMs = clampedReasoningStart !== undefined ? Math.max(0, Math.round(clampedReasoningStart - sentAt)) : undefined
      const reasoningStreamMs = clampedReasoningStart !== undefined && clampedReasoningEnd !== undefined
        ? Math.max(0, Math.round(clampedReasoningEnd - clampedReasoningStart))
        : undefined
      const firstOutputMs = clampedActionable !== undefined ? Math.max(0, Math.round(clampedActionable - sentAt)) : undefined
      const preOutputWaitMs = clampedActionable !== undefined ? Math.max(0, Math.round(clampedActionable - first)) : undefined
      const outputStreamMs = clampedActionable !== undefined ? Math.max(0, Math.round(last - clampedActionable)) : undefined
      const networkAndGatewayMs = engine?.engineTtftMs !== undefined && engine?.engineGenerationMs !== undefined
        ? Math.max(0, (firstChunkMs + streamMs) - (engine.engineTtftMs + engine.engineGenerationMs))
        : undefined
      recordTiming?.({
        modelTurn: turnSequence, attempt, wire, protocol: wireProtocol, transport, ...media, ...socket, ...connection, ...preparation, ...engine,
        // Only the first send measures local setup. A retry can include prior streaming and backoff.
        ...(requestToSendMs !== undefined ? { requestToSendMs, localPrepMs } : {}),
        ...(firstReasoningMs !== undefined ? { firstReasoningMs } : {}),
        ...(reasoningStreamMs !== undefined ? { reasoningStreamMs } : {}),
        ...(firstOutputMs !== undefined ? { firstOutputMs } : {}),
        ...(preOutputWaitMs !== undefined ? { preOutputWaitMs } : {}),
        ...(outputStreamMs !== undefined ? { outputStreamMs } : {}),
        ...(networkAndGatewayMs !== undefined ? { networkAndGatewayMs } : {}),
        afterStreamMs: Math.max(0, Math.round(performance.now() - last)),
        ...(wireServiceTier ? { wireServiceTier } : {}),
        ...(observedServiceTier ? { observedServiceTier } : {}),
        firstChunkMs, streamMs,
      })
    } catch { /* Diagnostics cannot interrupt sampling. */ }
  }
  const publish = (status: ProviderRequestProgress['status'], thinkingTitle?: string) => {
    if (request.signal.aborted) status = 'cancelled'
    const next = { requestId, turnSequence, attempt, wire, status,
      ...(status === 'responding' && thinkingTitle ? { thinkingTitle } : {}) }
    if (!advancesProviderRequest(last, next)) return
    last = next
    try { emit?.(next) } catch { /* Presentation must not interrupt sampling. */ }
  }
  const transport: ProviderTransportProgress = (phase, timing) => {
    if (request.signal.aborted) return
    if (phase === 'sent') {
      flushTiming()
      wireServiceTier = nextTier
      observedServiceTier = undefined
      sentAt = performance.now()
      wire++
    } else {
      if (last?.status !== 'sent') return
      wireProtocol = protocol
      received = timing
    }
    publish(phase)
  }
  return {
    transport,
    thinkingTitle(title: string) { publish('responding', title) },
    tier(phase: 'wire' | 'receipt', value: string | undefined) {
      if (phase === 'wire') nextTier = value
      else observedServiceTier = value
    },
    manifest(value: ProviderRequestProtocol) { protocol = value },
    observe(event: HarnessModelEvent) {
      if (event.type === 'reasoning_delta' && event.delta.length > 0) received?.noteReasoning('delta')
      else if ((event.type === 'text_delta' && event.delta.length > 0) || event.type === 'tool_call_delta') received?.noteActionable()
      if (event.type === 'error') publish('failed')
      else if (event.type === 'done' && event.finishReason === 'cancelled') publish('cancelled')
      else if (event.type === 'done') complete = event.nextAction !== 'incomplete' && !event.outcome
      else if ((last?.status !== 'responding' || last.thinkingTitle) && hasProviderOutput(event)) publish('responding')
    },
    ended() { publish(complete ? 'completed' : 'failed') },
    failed(error: unknown) { publish(error instanceof HarnessAbortError ? 'cancelled' : 'failed') },
    close() { flushTiming(); publish('cancelled') },
  }
}
