// SPDX-License-Identifier: MPL-2.0
import { HarnessAbortError, type HarnessModelEvent, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import {
  ProviderStreamIdleTimeoutError, withProviderStreamIdleTimeout,
} from '@shared/providers/provider-stream-idle-timeout'
import { createHarnessSessionAbortScope, isHarnessRequestAbort } from './harness-model-primitives'
import { afterProviderActivity } from './provider-request-failure'

/** One host attempt may have several wire streams (e.g. Gemini continuation hops).
 * Recovery schedules remain with the caller. A stream never resubmits a request. */
export function createProviderStreamAttempt(
  request: Pick<HarnessModelRequest, 'sessionId' | 'signal'>,
  register: Parameters<typeof createHarnessSessionAbortScope>[1],
  timeoutMs: number | undefined,
) {
  const scope = createHarnessSessionAbortScope(request, register)
  let timedOut = false
  const expire = () => {
    if (scope.signal.aborted) return
    timedOut = true
    scope.controller.abort()
  }
  return {
    ...scope,
    timeoutMs,
    expire,
    get timedOut() { return timedOut },
    cancelled(error: unknown) {
      return request.signal.aborted || error instanceof HarnessAbortError
        || (!timedOut && !(error instanceof ProviderStreamIdleTimeoutError) && isHarnessRequestAbort(error, scope.signal))
    },
    watch<T>(stream: AsyncIterable<T>, onIdle?: () => void) {
      return withProviderStreamIdleTimeout(stream, {
        signal: scope.signal,
        ...(timeoutMs !== undefined && { timeoutMs }),
        onTimeout: () => {
          if (scope.signal.aborted) return
          expire()
          onIdle?.()
        },
      })
    },
    /** Never turn a protocol rejection into an automatic retry after remote work. */
    failure(event: HarnessModelEvent, activityObserved: boolean): HarnessModelEvent {
      return activityObserved ? afterProviderActivity(event) : event
    },
  }
}
