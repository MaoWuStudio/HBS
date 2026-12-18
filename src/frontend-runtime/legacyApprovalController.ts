// SPDX-License-Identifier: MPL-2.0
import type {
  HbsApprovalsCapabilityV1,
  HbsApprovalsView,
  HbsFrontendErrorCode,
  HbsFrontendResult,
} from '@hongbaoshu/frontend-api/experimental'
import type {
  HbsToolApprovalRequestedEvent,
  HbsToolApprovalResolvedEvent,
  RespondHbsToolApprovalInput,
  RespondHbsToolApprovalResult,
} from '@shared/permissions/toolApprovals'
import {
  createLegacyApprovalProjection,
  decodeLegacyApprovalRequestedEvent,
  presentLegacyApprovalProjection,
  resolveLegacyApprovalResponse,
  type LegacyApprovalProjection,
  type LegacyApprovalTranslator,
} from './legacyApprovalProjection'

export interface LegacyApprovalHostPort {
  onHbsToolApprovalRequested(
    listener: (event: HbsToolApprovalRequestedEvent) => void,
  ): () => void
  onHbsToolApprovalResolved(
    listener: (event: HbsToolApprovalResolvedEvent) => void,
  ): () => void
  respondHbsToolApproval(
    input: RespondHbsToolApprovalInput,
  ): Promise<RespondHbsToolApprovalResult>
}

export interface LegacyApprovalController {
  readonly capability: HbsApprovalsCapabilityV1
  /** Product work surfaces bind an existing public session without changing the active v1 view. */
  forSession(sessionId: string): HbsApprovalsCapabilityV1
  /** Reference-counted Host observation, safe for React StrictMode attach cycles. */
  attach(): () => void
  /** Re-evaluates active/public session gating after legacy Store changes. */
  refreshContext(): void
  /** Rebuilds display strings without changing opaque identities or queue order. */
  setTranslator(translator: LegacyApprovalTranslator): void
}

type PendingApproval = {
  readonly projection: LegacyApprovalProjection
  phase: 'awaiting' | 'applying'
  view: ReturnType<typeof presentLegacyApprovalProjection>
}

const EMPTY_APPROVALS_VIEW: HbsApprovalsView = Object.freeze({ current: null })

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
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

function decodeResolvedIdentity(value: unknown): Readonly<{
  requestId: string
  sessionId: string
}> | null {
  if (
    !isRecord(value)
    || value.schemaVersion !== 1
    || typeof value.requestId !== 'string'
    || !value.requestId.trim()
    || typeof value.sessionId !== 'string'
    || !value.sessionId.trim()
    || (value.status !== 'approved'
      && value.status !== 'rejected'
      && value.status !== 'expired'
      && value.status !== 'aborted'
      && value.status !== 'unavailable')
  ) return null
  return Object.freeze({
    requestId: value.requestId,
    sessionId: value.sessionId,
  })
}

function acceptedHostResponse(value: unknown): value is RespondHbsToolApprovalResult & {
  ok: true
  status: 'accepted'
} {
  return isRecord(value) && value.ok === true && value.status === 'accepted'
}

function defaultOpaqueId(): string {
  return globalThis.crypto.randomUUID()
}

export function createLegacyApprovalController(input: Readonly<{
  host: LegacyApprovalHostPort
  /** Returns null for a draft, missing, archived-only or internal-only selection. */
  getActivePublicSessionId: () => string | null
  isPublicSessionId?: (sessionId: string) => boolean
  translator: LegacyApprovalTranslator
  createOpaqueId?: () => string
  /** Optional display observation; never participates in the approval decision. */
  onRequested?: (view: NonNullable<HbsApprovalsView['current']>) => void
  onResolved?: (approvalId: string) => void
  diagnostic?: (operation: string, detail: unknown) => void
}>): LegacyApprovalController {
  const queues = new Map<string, PendingApproval[]>()
  const pendingHostRequestIds = new Set<string>()
  const respondingApprovalIds = new Set<string>()
  const listeners = new Set<() => void>()
  const scopedListeners = new Set<() => void>()
  const createOpaqueId = input.createOpaqueId ?? defaultOpaqueId
  let translator = input.translator
  let snapshot = EMPTY_APPROVALS_VIEW
  let attachCount = 0
  let observationGeneration = 0
  let stopRequested: (() => void) | undefined
  let stopResolved: (() => void) | undefined

  const report = (operation: string, detail: unknown) => {
    input.diagnostic?.(operation, detail)
  }

  const activeEntry = (): PendingApproval | null => {
    const sessionId = input.getActivePublicSessionId()
    if (!sessionId) return null
    return queues.get(sessionId)?.[0] ?? null
  }

  const publish = () => {
    const current = activeEntry()?.view ?? null
    if (snapshot.current !== current) {
      snapshot = current ? Object.freeze({ current }) : EMPTY_APPROVALS_VIEW
      for (const listener of listeners) listener()
    }
    for (const listener of scopedListeners) listener()
  }

  const containsEntry = (entry: PendingApproval): boolean => (
    queues.get(entry.projection.sessionId)?.includes(entry) === true
  )

  const handleRequested = (value: unknown) => {
    const event = decodeLegacyApprovalRequestedEvent(value)
    if (!event) {
      report('Approval requested event', 'invalid_event')
      return
    }
    if (pendingHostRequestIds.has(event.requestId)) return

    try {
      const projection = createLegacyApprovalProjection({
        event,
        translator,
        createOpaqueId,
      })
      const entry: PendingApproval = {
        projection,
        phase: 'awaiting',
        view: presentLegacyApprovalProjection(projection, translator, 'awaiting'),
      }
      const sessionQueue = queues.get(event.sessionId) ?? []
      sessionQueue.push(entry)
      queues.set(event.sessionId, sessionQueue)
      pendingHostRequestIds.add(event.requestId)
      try { input.onRequested?.(entry.view) } catch (error) { report('Approval display observation', error) }
      publish()
    } catch (error) {
      report('Approval requested event', error)
    }
  }

  const handleResolved = (value: unknown) => {
    const resolution = decodeResolvedIdentity(value)
    if (!resolution) {
      report('Approval resolved event', 'invalid_event')
      return
    }
    const queue = queues.get(resolution.sessionId)
    if (!queue) return
    const index = queue.findIndex((entry) => (
      entry.projection.hostRequestId === resolution.requestId
    ))
    if (index < 0) return

    const [removed] = queue.splice(index, 1)
    if (queue.length === 0) queues.delete(resolution.sessionId)
    pendingHostRequestIds.delete(resolution.requestId)
    if (removed) respondingApprovalIds.delete(removed.projection.publicApprovalId)
    publish()
    if (removed) {
      try { input.onResolved?.(removed.projection.publicApprovalId) } catch (error) { report('Approval display observation', error) }
    }
  }

  const startObservation = () => {
    const generation = ++observationGeneration
    try {
      stopRequested = input.host.onHbsToolApprovalRequested((event) => {
        if (generation === observationGeneration) handleRequested(event)
      })
      stopResolved = input.host.onHbsToolApprovalResolved((event) => {
        if (generation === observationGeneration) handleResolved(event)
      })
    } catch (error) {
      observationGeneration += 1
      try {
        stopRequested?.()
      } catch (cleanupError) {
        report('Approval requested listener cleanup', cleanupError)
      }
      stopRequested = undefined
      stopResolved = undefined
      report('Approval Host observation', error)
    }
  }

  const stopObservation = () => {
    observationGeneration += 1
    try {
      stopRequested?.()
    } catch (error) {
      report('Approval requested listener cleanup', error)
    }
    try {
      stopResolved?.()
    } catch (error) {
      report('Approval resolved listener cleanup', error)
    }
    stopRequested = undefined
    stopResolved = undefined
  }

  const chooseEntry = async (rawInput: unknown, readEntry: () => PendingApproval | null): Promise<HbsFrontendResult<void>> => {
    publish()
    const entry = readEntry()
    if (!entry) {
      return frontendFailure<void>(
        'not_found',
        'There is no current approval request.',
      )
    }
    if (entry.phase === 'applying') {
      return frontendFailure<void>(
        'not_ready',
        'The approval choice is already being applied.',
        true,
      )
    }

    const resolvedInput = resolveLegacyApprovalResponse(entry.projection, rawInput)
    if (!resolvedInput.ok) {
      return frontendFailure<void>(resolvedInput.code, resolvedInput.message)
    }
    const publicApprovalId = entry.projection.publicApprovalId
    if (respondingApprovalIds.has(publicApprovalId)) {
      return frontendFailure<void>(
        'not_ready',
        'The approval choice is already being submitted.',
        true,
      )
    }

    respondingApprovalIds.add(publicApprovalId)
    try {
      const result = await input.host.respondHbsToolApproval(resolvedInput.input)
      if (acceptedHostResponse(result)) {
        // Most Host approval kinds can resolve synchronously before the invoke
        // acknowledgement returns. Never resurrect a terminal entry.
        if (containsEntry(entry)) {
          entry.phase = 'applying'
          entry.view = presentLegacyApprovalProjection(
            entry.projection,
            translator,
            'applying',
          )
          publish()
        }
        return frontendSuccess<void>(undefined)
      }

      report(
        'Approval choice response',
        isRecord(result) && typeof result.reasonCode === 'string'
          ? result.reasonCode
          : 'invalid_response',
      )
      if (!containsEntry(entry)) {
        return frontendFailure<void>(
          'cancelled',
          'The approval request was resolved before this choice completed.',
        )
      }
      return frontendFailure<void>(
        'unavailable',
        'The approval choice was not accepted by the Host.',
        true,
      )
    } catch (error) {
      report('Approval choice response', error)
      if (!containsEntry(entry)) {
        return frontendFailure<void>(
          'cancelled',
          'The approval request was resolved before this choice completed.',
        )
      }
      return frontendFailure<void>(
        'unavailable',
        'The approval choice could not be submitted.',
        true,
      )
    } finally {
      respondingApprovalIds.delete(publicApprovalId)
    }
  }

  const capability: HbsApprovalsCapabilityV1 = Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    choose: (rawInput: unknown) => chooseEntry(rawInput, activeEntry),
  })

  return Object.freeze({
    capability,
    forSession: (sessionId: string): HbsApprovalsCapabilityV1 => {
      let scopedSnapshot = EMPTY_APPROVALS_VIEW
      const readEntry = () => {
        const available = input.isPublicSessionId ? input.isPublicSessionId(sessionId) : input.getActivePublicSessionId() === sessionId
        return available ? queues.get(sessionId)?.[0] ?? null : null
      }
      return Object.freeze({
        getSnapshot: () => {
          const current = readEntry()?.view ?? null
          if (scopedSnapshot.current !== current) scopedSnapshot = current ? Object.freeze({ current }) : EMPTY_APPROVALS_VIEW
          return scopedSnapshot
        },
        subscribe: (listener: () => void) => { scopedListeners.add(listener); return () => scopedListeners.delete(listener) },
        choose: (rawInput: unknown) => chooseEntry(rawInput, readEntry),
      })
    },
    attach: () => {
      attachCount += 1
      if (attachCount === 1) startObservation()
      let released = false
      return () => {
        if (released) return
        released = true
        attachCount = Math.max(0, attachCount - 1)
        if (attachCount === 0) stopObservation()
      }
    },
    refreshContext: publish,
    setTranslator: (nextTranslator: LegacyApprovalTranslator) => {
      translator = nextTranslator
      for (const queue of queues.values()) {
        for (const entry of queue) {
          try {
            entry.view = presentLegacyApprovalProjection(
              entry.projection,
              translator,
              entry.phase,
            )
          } catch (error) {
            report('Approval presentation refresh', error)
          }
        }
      }
      publish()
    },
  })
}
