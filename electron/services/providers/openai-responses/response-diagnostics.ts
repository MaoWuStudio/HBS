// SPDX-License-Identifier: MPL-2.0
import { isJsonObject, type HarnessSteeringInput, type JsonObject } from '@hongbaoshu/harness-core'
import type { ResponsesWebSocketSample } from '@shared/providers/messageMetadata'
import { readVoiceDelegatedTurnMetadata } from '@shared/contracts/voiceRouting'
import { diagnosticKey, type DiagnosticInput } from '../../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../../harness/runtime-events/diagnostic-journal'

type Scope = { sessionId: string; turnId: string; requestId?: string }
type Inputs = readonly HarnessSteeringInput[]

function reference(scope: Scope, id: unknown) {
  return typeof id === 'string' && id ? diagnosticKey(scope.sessionId, id) : undefined
}

function identity(scope: Scope, connection?: string) {
  return {
    session: diagnosticKey(scope.sessionId), turn: diagnosticKey(scope.sessionId, scope.turnId),
    request: reference(scope, scope.requestId), connection: reference(scope, connection),
  }
}

// A receipt describes the provider's raw counters, never an extra usage event.
// Absent counters stay absent. A successor may have no outgoing request at all.
export function recordResponseReceipt(scope: Scope, socket: ResponsesWebSocketSample | undefined,
  status: string, usage: JsonObject, diagnostics?: JsonObject, subscription = false, reasoningEffort?: unknown) {
  try {
    const detail = isJsonObject(usage.input_tokens_details) ? usage.input_tokens_details : undefined
    const outputDetail = isJsonObject(usage.output_tokens_details) ? usage.output_tokens_details : undefined
    const writes = isJsonObject(detail?.cache_write_tokens_details) ? detail.cache_write_tokens_details : undefined
    recordDiagnostic({
      kind: 'response_receipt', ...identity(scope, socket?.connectionId),
      protocol: subscription ? 'openai-codex-responses' : 'openai-responses',
      transport: socket ? 'websocket' : 'http', responseMode: socket?.mode, responseReason: socket?.reason,
      response: reference(scope, usage.responseId), parentResponse: reference(scope, usage.previousResponseId),
      comparisonResponse: reference(scope, usage.comparisonResponseId),
      responseStatus: status, incompleteReason: isJsonObject(usage.incomplete_details) ? usage.incomplete_details.reason : undefined,
      wireServiceTier: usage.requestedServiceTier, observedServiceTier: usage.service_tier,
      reasoningEffort,
      receiptInput: usage.input_tokens, receiptOutput: usage.output_tokens,
      reasoningTokens: outputDetail?.reasoning_tokens,
      cacheRead: detail?.cached_tokens, cacheWrite: detail?.cache_write_tokens,
      cacheWrite30m: writes?.ttl_30m_tokens, cacheWrite12h: writes?.ttl_12h_tokens,
      cacheStatus: diagnostics?.status, cacheReason: diagnostics?.reason,
    })
  } catch { /* Never let diagnostics affect a terminal event. */ }
}

// An accepted frame can outlive its sampling request. Keep only opaque
// references, never the input, its contents or a request callback.
export class SteeringDiagnostics {
  private sequence = 0
  private readonly pending = new Map<string, DiagnosticInput>()
  constructor(private readonly connectionId: string) {}

  disconnect(scope: Scope, responseId: string | undefined, closeCode?: number) {
    try {
      recordDiagnostic({ kind: 'response_disconnect', ...identity(scope, this.connectionId),
        transport: 'websocket', response: reference(scope, responseId), closeCode })
    } catch { /* An early disconnect may precede any response or timing record. */ }
  }

  sent(scope: Scope, inputs: Inputs, target: string, bytes: number) {
    try {
      const steerFrame = diagnosticKey(this.connectionId, String(++this.sequence))
      const base = { ...identity(scope, this.connectionId), steerFrame, parentResponse: reference(scope, target) }
      for (const [index, input] of inputs.entries()) {
        const steerInput = diagnosticKey(scope.sessionId, input.id)
        const link: DiagnosticInput = { ...base, kind: 'steering', steerInput }
        this.pending.set(steerInput, link)
        const images = input.message.filter(part => part.type === 'image').length
          + (input.context ?? []).reduce((sum, entry) => sum + entry.content.filter(part => part.type === 'image').length, 0)
        // Each input has its own row. Charge the frame bytes only once.
        recordDiagnostic({ ...link, steerState: 'sent', steerImages: images,
          ...(index === 0 && { steerBytes: bytes, steerItems: inputs.length }) })
      }
    } catch { /* Sending is authoritative. */ }
  }

  recovered(scope: Scope, inputIds: readonly string[], responseId: string) {
    try {
      for (const id of inputIds) recordDiagnostic({
        kind: 'steering', ...identity(scope, this.connectionId), steerInput: reference(scope, id),
        steerState: 'recovered', response: reference(scope, responseId), recoveredInTurn: true, voiceDelegated: true,
      })
    } catch { /* A recovered sample is authoritative. */ }
  }

  observe(scope: Scope, inputs: Inputs, state: 'accepted' | 'pending' | 'failed' | 'applied' | 'unknown' | 'deferred' | 'boundary',
    steerId?: string, responseId?: string, closeCode?: number) {
    try {
      for (const input of inputs) {
        const steerInput = diagnosticKey(scope.sessionId, input.id)
        const link: DiagnosticInput = this.pending.get(steerInput)
          ?? { kind: 'steering', ...identity(scope, this.connectionId), steerInput }
        if (steerId) link.steerId = reference(scope, steerId)
        if (state !== 'accepted' && state !== 'pending') this.pending.delete(steerInput)
        recordDiagnostic({ ...link, steerState: state, response: reference(scope, responseId), closeCode,
          ...(state === 'boundary' && { voiceDelegated: Boolean(readVoiceDelegatedTurnMetadata(input.metadata)?.callId) }) })
      }
    } catch { /* Delivery decisions belong to the socket. */ }
  }

  close(closeCode?: number) {
    try {
      for (const link of this.pending.values()) recordDiagnostic({ ...link, steerState: 'unknown', closeCode })
    } catch { /* Connection cleanup must always proceed. */ }
    finally { this.pending.clear() }
  }
}
