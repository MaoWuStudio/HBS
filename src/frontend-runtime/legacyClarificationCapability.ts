// SPDX-License-Identifier: MPL-2.0
import type {
  HbsClarificationsCapabilityV1,
  HbsClarificationsView,
  HbsFrontendErrorCode,
  HbsFrontendResult,
} from '@hongbaoshu/frontend-api/experimental'
import {
  decodeFrontendClarificationSkipInput,
  decodeFrontendClarificationSubmitInput,
} from './frontendClarificationResponseInput'

export interface LegacyClarificationControl {
  respond(input: Readonly<{
    clarificationId: string
    status: 'submitted' | 'skipped'
    answers?: Readonly<Record<string, Readonly<{
      optionIds: readonly string[]
      otherText?: string
    }>>>
  }>): Promise<'responded' | 'not_found' | 'superseded' | 'unavailable'>
}

function frontendFailure<T>(
  code: HbsFrontendErrorCode,
  message: string,
  retryable = false,
): HbsFrontendResult<T> {
  return Object.freeze({
    ok: false,
    error: Object.freeze({ code, message, retryable }),
  })
}

function frontendSuccess<T>(value: T): HbsFrontendResult<T> {
  return Object.freeze({ ok: true, value })
}

export function createLegacyClarificationCapability(input: Readonly<{
  getSnapshot: () => HbsClarificationsView
  subscribe: (listener: () => void) => () => void
  control: LegacyClarificationControl
  diagnostic: (operation: string, error: unknown) => void
}>): HbsClarificationsCapabilityV1 {
  const respondingClarificationIds = new Set<string>()

  const respond = async (
    status: 'submitted' | 'skipped',
    rawRequest: unknown,
  ): Promise<HbsFrontendResult<void>> => {
    const snapshot = input.getSnapshot()
    let requestedId: unknown
    try { requestedId = rawRequest && typeof rawRequest === 'object' && 'clarificationId' in rawRequest ? rawRequest.clarificationId : undefined }
    catch { return frontendFailure<void>('invalid_input', 'The clarification identity could not be read.') }
    const current = snapshot.pending && typeof requestedId === 'string'
      ? snapshot.pending.find(request => request.id === requestedId) : snapshot.current
    if (!current) {
      return frontendFailure<void>('not_found', 'There is no current clarification request.')
    }

    let clarificationId: string
    let answers: Readonly<Record<string, Readonly<{
      optionIds: readonly string[]
      otherText?: string
    }>>> | undefined
    if (status === 'submitted') {
      const decoded = decodeFrontendClarificationSubmitInput(rawRequest, current)
      if (!decoded.ok) return frontendFailure<void>(decoded.code, decoded.message)
      clarificationId = decoded.value.clarificationId
      answers = decoded.value.answers
    } else {
      const decoded = decodeFrontendClarificationSkipInput(rawRequest, current)
      if (!decoded.ok) return frontendFailure<void>(decoded.code, decoded.message)
      clarificationId = decoded.clarificationId
    }

    if (respondingClarificationIds.has(clarificationId)) {
      return frontendFailure<void>(
        'not_ready',
        'The clarification response is already being submitted.',
        true,
      )
    }

    respondingClarificationIds.add(clarificationId)
    try {
      const outcome = await input.control.respond({
        clarificationId,
        status,
        ...(answers ? { answers } : {}),
      })
      if (outcome === 'responded') return frontendSuccess<void>(undefined)
      if (outcome === 'not_found') {
        return frontendFailure<void>(
          'not_found',
          'The clarification request is no longer available.',
        )
      }
      if (outcome === 'superseded') {
        return frontendFailure<void>(
          'cancelled',
          'The active conversation changed before the response was submitted.',
        )
      }
      return frontendFailure<void>(
        'unavailable',
        'The clarification response could not be submitted.',
        true,
      )
    } catch (error) {
      input.diagnostic('Clarification response', error)
      return frontendFailure<void>(
        'unavailable',
        'The clarification response could not be submitted.',
        true,
      )
    } finally {
      respondingClarificationIds.delete(clarificationId)
    }
  }

  return Object.freeze({
    getSnapshot: input.getSnapshot,
    subscribe: input.subscribe,
    submit: (request: unknown) => respond('submitted', request),
    skip: (request: unknown) => respond('skipped', request),
  })
}
