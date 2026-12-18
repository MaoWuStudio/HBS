// SPDX-License-Identifier: MPL-2.0
import type { ProviderRequestManifest } from './provider-request-manifest'
import type { ResponsesWebSocketSample } from '@shared/providers/messageMetadata'

export type ProviderRequestManifestObserver = (manifest: ProviderRequestManifest, readWebSocket?: () => ResponsesWebSocketSample | undefined) => void
export type ProviderTransportProgress = (phase: 'sent' | 'connected', timing?: ProviderReceiveTiming) => void

/** One per response. A chunk only updates local timestamps, never UI progress. */
export class ProviderReceiveTiming {
  first?: number
  last?: number
  constructor(readonly transport: 'http' | 'websocket') {}
  receive() {
    this.last = performance.now()
    this.first ??= this.last
  }
}

interface Registration {
  readonly observe: ProviderRequestManifestObserver
  readonly progress?: ProviderTransportProgress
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
): () => void {
  const registration = Object.freeze({ observe, progress })
  observers.set(cacheHint, registration)
  return () => {
    if (observers.get(cacheHint) === registration) observers.delete(cacheHint)
  }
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
  const child = { ...parent }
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
