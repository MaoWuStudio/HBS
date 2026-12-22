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
  let sentAt = 0
  let received: ProviderReceiveTiming | undefined
  let wireProtocol: ProviderRequestProtocol | undefined
  const flushTiming = () => {
    if (!received) return
    const { first, last, transport, media, socket } = received
    received = undefined
    if (first === undefined || last === undefined) return
    try {
      recordTiming?.({ modelTurn: turnSequence, attempt, wire, protocol: wireProtocol, transport, ...media, ...socket,
        ...(wireServiceTier ? { wireServiceTier } : {}),
        ...(observedServiceTier ? { observedServiceTier } : {}),
        firstChunkMs: Math.round(first - sentAt), streamMs: Math.round(last - first) })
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
