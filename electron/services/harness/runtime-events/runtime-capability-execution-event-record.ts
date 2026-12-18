// SPDX-License-Identifier: MPL-2.0
import type { RuntimeEventDraftRecord } from '@shared/runtime/events/runtimeEventDraftIngestion'
import type { RuntimeCapabilityExecutionBridgePayload } from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'

export interface RuntimeCapabilityExecutionDiagnosticLineage {
  messageId: string
  messageTimestamp: number
  traceId?: string
  traceEventId?: string
}

export function buildRuntimeCapabilityExecutionEventDraftRecord(
  payload: RuntimeCapabilityExecutionBridgePayload,
  lineage: RuntimeCapabilityExecutionDiagnosticLineage,
): RuntimeEventDraftRecord {
  const messageId = lineage.messageId.trim()
  if (!messageId) {
    throw new Error('Runtime capability execution event record requires a persisted system diagnostic message id.')
  }
  if (!Number.isFinite(lineage.messageTimestamp)) {
    throw new Error('Runtime capability execution event record requires a finite system diagnostic message timestamp.')
  }
  const traceId = lineage.traceId?.trim()
  const traceEventId = lineage.traceEventId?.trim()
  return {
    draft: payload.runtime_event_draft,
    draftId: payload.runtime_event_draft.id,
    messageId,
    messageRole: 'system',
    messageTimestamp: lineage.messageTimestamp,
    ingestionSource: 'runtime-capability-execution',
    ...(traceId ? { traceId } : {}),
    ...(traceEventId ? { traceEventId } : {}),
  }
}
