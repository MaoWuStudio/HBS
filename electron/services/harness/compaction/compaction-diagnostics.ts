// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { cloneFrozenJsonValue, type HarnessModel, type JsonObject, type JsonValue } from '@hongbaoshu/harness-core'
import { patchMainSessionMetadataFields } from '../../persistence/database/app-database'
import { readProviderRequestFailure } from '../../providers/protocol/provider-request-failure'
import { observeProviderRequestManifests } from '../../providers/protocol/provider-request-manifest-observer'

const SAFE_DIAGNOSTIC_CODE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u

function safeCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return SAFE_DIAGNOSTIC_CODE.test(trimmed) ? trimmed : undefined
}

function persist(sessionId: string, observation: JsonObject): void {
  try {
    const set: Record<string, JsonObject> = { hbsHarnessCoreCompactionRequest: observation }
    if (
      observation.status === 'provider_error'
      || observation.status === 'stream_failed'
      || observation.status === 'stream_incomplete'
    ) {
      set.hbsHarnessCoreLastFailedCompactionRequest = observation
    }
    patchMainSessionMetadataFields(sessionId, { set })
  } catch {
    console.warn('[ContextCompaction] request_diagnostic_write_failed')
  }
}

/** Observes the actual summary sampling, independently of checkpoint success. */
export function withHbsCompactionDiagnostics(
  model: HarnessModel,
  options: Readonly<{
    prefix?: JsonObject | (() => JsonObject)
    modelId?: string
    observe?: (sessionId: string, observation: JsonObject) => void
  }> = {},
): HarnessModel {
  const observe = options.observe ?? persist
  return Object.freeze({
    ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
    ...(model.releaseTurn ? { releaseTurn: model.releaseTurn.bind(model) } : {}),
    async *stream(request: Parameters<HarnessModel['stream']>[0]) {
      const hash = (value: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex')}`
      let diagnostic: JsonObject = {
        startedAt: Date.now(), status: 'started',
        ...(request.requestId ? { hostRequestId: request.requestId } : {}),
        turnId: request.turnId,
        ...((options.modelId ?? request.modelId) ? { requestedModelId: options.modelId ?? request.modelId } : {}),
        ...(options.prefix ? { prefix: typeof options.prefix === 'function' ? options.prefix() : options.prefix } : {}),
        hostRequest: { systemHash: hash(request.systemPrompt), toolsHash: hash(request.tools),
          cacheKeyHash: hash(request.cacheHint.key), reasoning: (request.reasoning ?? null) as JsonValue },
      }
      const report = () => {
        const snapshot = cloneFrozenJsonValue(diagnostic)
        try { observe(request.sessionId, snapshot) } catch { /* Diagnostic only. */ }
        return { type: 'metadata' as const, metadata: { hbsCompactionRequest: snapshot } }
      }
      let pendingWireObservation = false
      const stop = observeProviderRequestManifests(request.cacheHint, manifest => {
        // The manifest owner supplies hashes/counts only, never wire text or cache keys.
        diagnostic = { ...diagnostic, wire: cloneFrozenJsonValue(manifest as unknown as JsonObject) }
        pendingWireObservation = true
      })
      try {
        yield report()
        for await (const event of model.stream(request)) {
          if (pendingWireObservation) {
            pendingWireObservation = false
            yield report()
          }
          if (event.type === 'error') {
            const upstream = readProviderRequestFailure(event)
            const errorCode = safeCode(event.code)
            const failureKind = safeCode(upstream?.kind)
            diagnostic = {
              ...diagnostic,
              status: 'provider_error',
              endedAt: Date.now(),
              ...(errorCode ? { errorCode } : {}),
              ...(upstream?.status !== undefined ? { httpStatus: upstream.status } : {}),
              ...(failureKind ? { failureKind } : {}),
              ...(typeof event.retryable === 'boolean' ? { retryable: event.retryable } : {}),
            }
            yield report()
          } else if (event.type === 'done') {
            const finishReason = safeCode(event.finishReason)
            const outcomeStatus = safeCode(event.outcome?.status)
            const outcomeReason = safeCode(event.outcome?.reason)
            diagnostic = {
              ...diagnostic,
              status: 'provider_done',
              endedAt: Date.now(),
              ...(finishReason ? { finishReason } : {}),
              ...(outcomeStatus ? { outcomeStatus } : {}),
              ...(outcomeReason ? { outcomeReason } : {}),
            }
            yield report()
          }
          yield event
        }
      } catch (error) {
        const errorCode = error && typeof error === 'object' && 'code' in error
          ? safeCode((error as { code?: unknown }).code)
          : undefined
        diagnostic = {
          ...diagnostic,
          status: request.signal.aborted ? 'cancelled' : 'stream_failed',
          endedAt: Date.now(),
          ...(errorCode ? { errorCode } : {}),
        }
        report()
        throw error
      } finally {
        if (diagnostic.status === 'started') {
          diagnostic = { ...diagnostic, status: request.signal.aborted ? 'cancelled' : 'stream_incomplete', endedAt: Date.now() }
          report()
        }
        stop()
      }
    },
  })
}
