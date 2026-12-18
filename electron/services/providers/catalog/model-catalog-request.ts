// SPDX-License-Identifier: MPL-2.0
import { MAX_HOST_TIMER_DELAY_MS } from '@shared/runtime/hostTimerDelay'

export type ModelCatalogRequestOptions = Readonly<{ signal?: AbortSignal; timeoutMs?: number }>

/** Only a caller-selected deadline may interrupt catalog discovery. */
export function createModelCatalogRequestSignal(options: ModelCatalogRequestOptions = {}): AbortSignal | undefined {
  options.signal?.throwIfAborted()
  if (options.timeoutMs === undefined) return options.signal
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_HOST_TIMER_DELAY_MS) {
    throw new Error('provider_catalog_request_timeout_invalid')
  }
  const timeout = AbortSignal.timeout(options.timeoutMs)
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
}
