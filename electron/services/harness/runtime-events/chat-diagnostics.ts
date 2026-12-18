// SPDX-License-Identifier: MPL-2.0
import type { HarnessEvent } from '@hongbaoshu/harness-core'
import { diagnosticKey, statusFromCode, type DiagnosticInput } from './diagnostic-events'
import { recordDiagnostic } from './diagnostic-journal'

/** Per-stream state, released with the generator. Never retain a HarnessEvent or model content. */
export function observeChatDiagnostics(
  scope?: { transcriptKey?: string; protocol?: string; model?: string },
  record: (input: DiagnosticInput) => void = recordDiagnostic,
) {
  const calls = new Map<string, number>()
  let modelTurn: number | undefined
  let modelStart: number | undefined
  let firstOutput = false
  let started: number | undefined
  let usage: { modelTurn?: number; inputTokens?: number; outputTokens?: number } | undefined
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
          firstOutput = false
          break
        case 'usage':
          usage = { modelTurn, inputTokens: event.usage.inputTokens, outputTokens: event.usage.outputTokens }
          return
        case 'text_delta': case 'reasoning_delta': case 'tool_call_delta':
          if (firstOutput) return
          firstOutput = true
          break
        case 'turn_started': started = timestamp; break
        case 'tool_call': case 'tool_result': case 'turn_completed': case 'turn_failed':
        case 'turn_cancelled': case 'retry_scheduled': case 'context_compacted': break
        default: return
      }
      const base = {
        session: diagnosticKey(event.sessionId), turn: diagnosticKey(event.sessionId, event.turnId),
        transcript, protocol, modelTurn,
      }
      if (usage) {
        record({ ...base, kind: 'usage', ...usage })
        usage = undefined
      }
      switch (type) {
        case 'model_started': record({ ...base, kind: type, modelFamily, attempt: event.attempt }); break
        case 'turn_started': case 'context_compacted': record({ ...base, kind: type }); break
        case 'text_delta': case 'reasoning_delta': case 'tool_call_delta':
          record({ ...base, kind: 'first_output', durationMs: modelStart === undefined ? undefined : timestamp - modelStart })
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
            record({ ...base, kind: type, tool, call, scope: args?.scope, selector: args?.id,
              resource: args ? typeof args.resource === 'string' : undefined })
          } else {
            const start = calls.get(call)
            calls.delete(call)
            record({ ...base, kind: 'tool_result', tool, call, modelTurn: event.modelTurn ?? modelTurn,
              state: event.result.status, code: event.result.metadata?.reasonCode ?? event.result.metadata?.code,
              targetStarted: event.result.metadata?.targetStarted, retryable: event.result.retryable,
              durationMs: start === undefined ? undefined : timestamp - start })
          }
          break
        }
        case 'turn_cancelled': case 'turn_completed': case 'turn_failed': {
          const durationMs = started === undefined ? undefined : timestamp - started
          if (event.type === 'turn_failed') {
            record({ ...base, kind: type, state: 'failed', durationMs,
              httpStatus: httpStatus ?? statusFromCode(event.code), code: providerReason ?? event.code, retryable: event.retryable })
          } else if (event.type === 'turn_completed' && event.outcome) {
            record({ ...base, kind: 'turn_incomplete', state: 'incomplete', durationMs })
          } else {
            record({ ...base, kind: type, state: type === 'turn_cancelled' ? 'cancelled' : 'completed', durationMs })
          }
          break
        }
      }
    } catch { /* Diagnostic failures must not interrupt the stream. */ }
  }
}
