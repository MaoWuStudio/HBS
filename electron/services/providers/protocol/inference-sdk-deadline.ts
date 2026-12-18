// SPDX-License-Identifier: MPL-2.0

/** Local sentinel intercepted by the inference SDK transport overrides. */
export const NO_SDK_INFERENCE_DEADLINE = 0

/** Retain both cancellation owners, including SDK stream-return cancellation. */
export function inferenceFetchWithoutDeadline(init: RequestInit | undefined, controller: AbortController): RequestInit {
  const { signal, method, ...options } = init ?? {}
  const body = options.body
  const streaming = body instanceof ReadableStream
    || (body !== null && typeof body === 'object' && Symbol.asyncIterator in body)
  return {
    ...(streaming ? { duplex: 'half' } : {}),
    ...options,
    method: method?.toUpperCase() ?? 'GET',
    signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
  }
}
