// SPDX-License-Identifier: MPL-2.0
import { diagnosticServiceTier } from '../../harness/runtime-events/diagnostic-events'
import type { ProviderRequestManifest } from './provider-request-manifest'
import type { ResponsesWebSocketSample } from '@shared/providers/messageMetadata'

export type ProviderRequestManifestObserver = (manifest: ProviderRequestManifest, readWebSocket?: () => ResponsesWebSocketSample | undefined) => void
export type ProviderTransportProgress = (phase: 'sent' | 'connected', timing?: ProviderReceiveTiming) => void

type PreparationTiming = { imageInputMs?: number; projectionMs?: number; manifestMs?: number }

/** One per response. A chunk only updates local timestamps, never UI progress. */
export class ProviderReceiveTiming {
  preparation?: PreparationTiming
  connection?: {
    socketMode: 'new' | 'prepared' | 'reused'
    socketOpenMs?: number
    socketWaitMs: number
    serializeMs?: number
    socketSendMs?: number
  }
  media?: { filePreparationMs: number; imagePrepareMs: number; imageResolveMs: number; imageToSendMs: number; inlineImages: number; fileImages: number }
  socket?: { closeCode?: number; steerBytes?: number; steerState?: 'sent' | 'accepted' | 'applied' | 'failed' }
  engine?: { engineTtftMs?: number; engineGenerationMs?: number; engineServiceTtftMs?: number; engineServiceSamplingMs?: number }
  first?: number
  last?: number
  firstReasoning?: number
  reasoningEnd?: number
  firstActionable?: number
  constructor(readonly transport: 'http' | 'websocket') {}
  receive() {
    this.last = performance.now()
    this.first ??= this.last
  }
  noteReasoning(phase: 'start' | 'delta' | 'done') {
    const now = performance.now()
    this.firstReasoning ??= now
    if (phase !== 'start') this.reasoningEnd = now
  }
  noteActionable() {
    if (this.firstActionable !== undefined) return
    const now = performance.now()
    this.firstActionable = now
    if (this.firstReasoning !== undefined && this.reasoningEnd === undefined) {
      this.reasoningEnd = now
    }
  }
}

interface Registration {
  readonly observe: ProviderRequestManifestObserver
  readonly preparation?: PreparationTiming
  readonly progress?: ProviderTransportProgress
  readonly tier?: (phase: 'wire' | 'receipt', value: string | undefined) => void
  readonly thinkingTitle?: (title: string) => void
}

const observers = new WeakMap<object, Registration>()

/**
 * Main-only, turn-scoped observation channel. The Core cache-hint object is an
 * immutable identity shared by the wrapper and raw Provider model; no prompt,
 * manifest, or callback survives the active stream.
 */
export function observeProviderRequestManifests(
  cacheHint: object,
  observe: ProviderRequestManifestObserver,
  progress?: ProviderTransportProgress,
  tier?: Registration['tier'],
  thinkingTitle?: Registration['thinkingTitle'],
): () => void {
  const registration = Object.freeze({ observe, progress, tier, thinkingTitle, preparation: progress ? {} : undefined })
  observers.set(cacheHint, registration)
  return () => {
    if (observers.get(cacheHint) === registration) observers.delete(cacheHint)
  }
}

export function providerPreparationTiming(hint: object) {
  return observers.get(hint)?.preparation
}

export function reportThinkingTitle(hint: object, title: string) {
  try { observers.get(hint)?.thinkingTitle?.(title) } catch { /* Presentation must not interrupt the request. */ }
}

function tierFields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

/** Project only protocol tier fields. Never retain a provider payload. */
export function observeServiceTier(hint: object, phase: 'wire' | 'receipt', payload: unknown, header?: string) {
  const sink = observers.get(hint)?.tier
  if (!sink) return
  const root = tierFields(payload)
  const value = header ?? root.service_tier ?? root.serviceTier ?? root.speed
    ?? tierFields(root.response).service_tier ?? tierFields(root.interaction).service_tier
    ?? tierFields(root.usage).service_tier ?? tierFields(tierFields(root.message).usage).service_tier
    ?? tierFields(root.usageMetadata).serviceTier
  const tier = diagnosticServiceTier(value)
  if (phase === 'wire' || tier) sink(phase, tier)
}

export function hasProviderRequestManifestObserver(
  cacheHint: object | undefined,
): boolean {
  return Boolean(cacheHint && observers.has(cacheHint))
}

/** Give each credential its own callback lifetime, even when it reuses the
 * original cache hint. Restore the parent only if we still own the slot. */
export function observeProjectedProviderRequestManifests(original: object, projected: object): (() => void) | undefined {
  const parent = observers.get(original)
  if (!parent) return
  const child = { ...parent, preparation: parent.progress ? {} : undefined }
  observers.set(projected, child)
  return () => {
    if (observers.get(projected) !== child) return
    if (original === projected) observers.set(original, parent)
    else observers.delete(projected)
  }
}

/** Keep late responses from an aborted attempt or a previous credential out of the next attempt. */
export function providerTransportProgress(cacheHint: object): ProviderTransportProgress | undefined {
  const registration = observers.get(cacheHint)
  if (!registration?.progress) return
  return (...args) => {
    if (observers.get(cacheHint) !== registration) return
    if (args[1] && registration.preparation) args[1].preparation = { ...registration.preparation }
    try { registration.progress?.(...args) } catch { /* Presentation cannot interrupt transport. */ }
  }
}

export function observeProviderFetch(send: typeof fetch, progress?: ProviderTransportProgress): typeof fetch {
  if (!progress) return send
  let latest = 0
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const wire = ++latest
    const pending = send(input, init)
    if (!signal?.aborted) progress('sent')
    const response = await pending
    if (wire !== latest || !response.ok || signal?.aborted) return response
    return observeProviderResponse(response, progress)
  }
}

export function observeProviderResponse(response: Response, progress: ProviderTransportProgress): Response {
  const timing = new ProviderReceiveTiming('http')
  progress('connected', timing)
  if (!response.body) return response
  // Keep backpressure and forward the original bytes without a second reader.
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.byteLength) timing.receive()
      controller.enqueue(chunk)
    },
  }))
  const observed = new Response(body, response)
  for (const key of ['url', 'redirected', 'type'] as const) Object.defineProperty(observed, key, { value: response[key] })
  return observed
}

export function publishProviderRequestManifest(
  cacheHint: object | undefined,
  manifest: ProviderRequestManifest,
  readWebSocket?: () => ResponsesWebSocketSample | undefined,
): boolean {
  if (!cacheHint) return false
  const registration = observers.get(cacheHint)
  if (!registration) return false
  try {
    if (readWebSocket) registration.observe(manifest, readWebSocket)
    else registration.observe(manifest)
    return true
  } catch {
    return false
  }
}
