// SPDX-License-Identifier: MPL-2.0
import type { HarnessEvent } from '@hongbaoshu/harness-core'
import type { SamplingAttemptSignal } from '@shared/chat/workbenchMessageProtocol'
import type { ProviderRequestUsageMetadata, ReasoningTierChange } from '@shared/providers/messageMetadata'
import { classifyToolFaultCode } from '@shared/diagnostics/toolFaultClassification'
import { diagnosticKey, statusFromCode, type DiagnosticInput, type SpeedDiagnostics, type TurnPrepDiagnostics } from './diagnostic-events'
import { recordDiagnostic } from './diagnostic-journal'

/** One receipt per host request. A corrected usage snapshot replaces all previous counters. */
export function createReasoningTierDiagnostics(
  sessionId: string, turnId: string | undefined,
  record: (input: DiagnosticInput) => void = recordDiagnostic,
) {
  let active: Pick<SamplingAttemptSignal, 'requestId' | 'modelTurn' | 'attempt'> | undefined
  let pending: DiagnosticInput | undefined
  function flush() {
    if (pending) record(pending)
    pending = undefined
    active = undefined
  }
  return {
    flush,
    begin({ requestId, modelTurn, attempt }: SamplingAttemptSignal) {
      flush()
      active = { requestId, modelTurn, attempt }
    },
    observe(request: ProviderRequestUsageMetadata, reasoningTierChange: ReasoningTierChange) {
      if (!turnId || !active?.requestId || active.requestId !== request.providerRequestId) return
      pending = {
        kind: 'reasoning_tier_change', session: diagnosticKey(sessionId), turn: diagnosticKey(sessionId, turnId),
        request: diagnosticKey(sessionId, active.requestId), modelTurn: active.modelTurn, attempt: active.attempt,
        reasoningTierChange, inputTokens: request.inputTokens, cacheRead: request.cacheReadInputTokens,
        cacheInput: request.cacheMeasuredInputTokens ?? request.inputTokens,
      }
    },
  }
}

/** Per-stream state, released with the generator. Never retain a HarnessEvent or model content. */
export function observeChatDiagnostics(
  scope?: {
    readSpeedReceipt?: () => SpeedDiagnostics
    readTurnPrepTiming?: () => TurnPrepDiagnostics | undefined
    transcriptKey?: string
    protocol?: string
    model?: string
  },
  record: (input: DiagnosticInput) => void = recordDiagnostic,
) {
  const calls = new Map<string, number>()
  const argumentStart = new Map<string, number>()
  let modelTurn: number | undefined
  let modelStart: number | undefined
  let firstOutput = false
  let started: number | undefined
  let hadFailedToolInTurn = false
  let usage: { modelTurn?: number; inputTokens?: number; outputTokens?: number; reasoningTokens?: number } | undefined
  const transcript = scope?.transcriptKey && diagnosticKey(scope.transcriptKey)
  const protocol = scope?.protocol
  const modelFamily = scope?.model?.split('/').at(-1)?.match(/^[a-z]+/iu)?.[0].toLowerCase()
  return (event: HarnessEvent, httpStatus?: number, providerReason?: string) => {
    try {
      const { type, timestamp } = event
      switch (type) {
        case 'model_started':
          modelTurn = event.modelTurn
          modelStart = timestamp
          argumentStart.clear()
          firstOutput = false
          break
        case 'usage':
          usage = {
            modelTurn,
            inputTokens: event.usage.inputTokens,
            outputTokens: event.usage.outputTokens,
            ...(event.usage.reasoningOutputTokens !== undefined ? { reasoningTokens: event.usage.reasoningOutputTokens } : {}),
          }
          return
        case 'text_delta': case 'reasoning_delta': case 'tool_call_delta':
          if (type === 'tool_call_delta' && event.argumentsDelta && modelStart !== undefined && !argumentStart.has(event.callId)) {
            argumentStart.set(event.callId, timestamp - modelStart)
          }
          if (firstOutput) return
          firstOutput = true
          break
        case 'turn_started':
          started = timestamp
          hadFailedToolInTurn = false
          break
        case 'tool_call': case 'tool_result': case 'turn_completed': case 'turn_failed':
        case 'turn_cancelled': case 'retry_scheduled': case 'context_compacted': break
        default: return
      }
      const base = {
        session: diagnosticKey(event.sessionId), turn: diagnosticKey(event.sessionId, event.turnId),
        transcript, protocol, modelTurn,
      }
      if (usage) {
        record({ ...base, kind: 'usage', ...usage, ...scope?.readSpeedReceipt?.() })
        usage = undefined
      }
      switch (type) {
        case 'model_started': record({ ...base, kind: type, modelFamily, attempt: event.attempt,
          request: diagnosticKey(event.sessionId, event.requestId) }); break
        case 'turn_started': record({ ...base, kind: type, ...scope?.readTurnPrepTiming?.() }); break
        case 'context_compacted': record({ ...base, kind: type }); break
        case 'text_delta': case 'reasoning_delta': case 'tool_call_delta':
          record({
            ...base,
            kind: 'first_output',
            outputKind: type === 'reasoning_delta' ? 'reasoning' : type === 'tool_call_delta' ? 'tool_call' : 'text',
            durationMs: modelStart === undefined ? undefined : timestamp - modelStart,
          })
          break
        case 'retry_scheduled':
          record({ ...base, kind: type, attempt: event.attempt, delayMs: event.delayMs, code: event.code, httpStatus: httpStatus ?? statusFromCode(event.code) })
          break
        case 'tool_call': case 'tool_result': {
          const call = diagnosticKey(event.call.id)
          const tool = event.call.name
          if (event.type === 'tool_call') {
            calls.set(call, timestamp)
            const args = tool === 'skills_read' ? event.call.arguments : undefined
            const guide = tool === 'act' && event.call.arguments?.action === 'annotate' ? event.call.arguments : undefined
            record({ ...base, kind: type, tool, call, first_argument_ms: argumentStart.get(event.call.id),
              annotationCount: guide ? Array.isArray(guide.annotations) ? guide.annotations.length : 1 : undefined, scope: args?.scope, selector: args?.id,
              resource: args ? typeof args.resource === 'string' : undefined })
          } else {
            const start = calls.get(call)
            calls.delete(call)
            const rawCode = event.result.metadata?.reasonCode ?? event.result.metadata?.code
            const code = typeof rawCode === 'string' ? rawCode : undefined
            const isFailureOrCancel = event.result.status === 'failed'
              || event.result.status === 'indeterminate'
              || event.result.status === 'cancelled'
            const faultOrigin = isFailureOrCancel ? classifyToolFaultCode(code, event.result.status) : undefined
            if (event.result.status === 'failed' || event.result.status === 'indeterminate') {
              hadFailedToolInTurn = true
            }
            record({ ...base, kind: 'tool_result', tool, call, modelTurn: event.modelTurn ?? modelTurn,
              state: event.result.status, code: rawCode, faultOrigin,
              targetStarted: event.result.metadata?.targetStarted, retryable: event.result.retryable,
              durationMs: start === undefined ? undefined : timestamp - start })
          }
          break
        }
        case 'turn_cancelled': case 'turn_completed': case 'turn_failed': {
          const durationMs = started === undefined ? undefined : timestamp - started
          const recoveredInTurn = hadFailedToolInTurn
            ? event.type === 'turn_completed' && !event.outcome
            : undefined
          hadFailedToolInTurn = false
          if (event.type === 'turn_failed') {
            record({ ...base, kind: type, state: 'failed', durationMs, recoveredInTurn,
              httpStatus: httpStatus ?? statusFromCode(event.code), code: providerReason ?? event.code, retryable: event.retryable })
          } else if (event.type === 'turn_completed' && event.outcome) {
            record({ ...base, kind: 'turn_incomplete', state: 'incomplete', durationMs, recoveredInTurn })
          } else {
            record({ ...base, kind: type, state: type === 'turn_cancelled' ? 'cancelled' : 'completed', durationMs, recoveredInTurn })
          }
          break
        }
      }
    } catch { /* Diagnostic failures must not interrupt the stream. */ }
  }
}
