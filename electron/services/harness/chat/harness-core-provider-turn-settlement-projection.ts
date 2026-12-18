// SPDX-License-Identifier: MPL-2.0
import type { ChatChunk } from '../../ai/types'
import type { ProviderTurnSettlementProjection } from '@shared/providers/providerTurnSettlementContract'
import { getCapabilityBroker } from '../../ai/capability-broker'
import {
  projectProviderTurnSettlementEvent,
  projectProviderTurnSettlementFromEvents,
} from '../../ai/provider-turn-settlement'

interface ProviderTurnSettlementProjectionSink {
  recordProviderTurnSettlementProjection(
    sessionId: string,
    projection: ProviderTurnSettlementProjection | null | undefined,
  ): void
}

export interface HarnessCoreProviderTurnSettlementProjectionController {
  observe(chunk: ChatChunk): void
  finalize(): void
}

function projectHarnessCoreSettlementEvent(chunk: ChatChunk) {
  if (chunk.type === 'error' && chunk.code === 'user_cancelled') {
    return projectProviderTurnSettlementEvent({
      type: 'done',
      content: '',
      finishReason: 'cancelled',
    })
  }
  return projectProviderTurnSettlementEvent(chunk)
}

/**
 * Rebuilds the existing read-only Provider settlement diagnostic from the
 * Core-projected ChatChunk stream. Durable turn, transcript, and usage state
 * remain owned by Harness Core and the normal Host persistence path.
 */
export function createHarnessCoreProviderTurnSettlementProjectionController(input: Readonly<{
  sessionId: string
  sink?: ProviderTurnSettlementProjectionSink
}>): HarnessCoreProviderTurnSettlementProjectionController {
  const sink = input.sink ?? getCapabilityBroker()
  const events: ReturnType<typeof projectProviderTurnSettlementEvent>[] = []
  let finalized = false

  sink.recordProviderTurnSettlementProjection(input.sessionId, undefined)

  return Object.freeze({
    observe(chunk: ChatChunk) {
      if (finalized) return
      events.push(projectHarnessCoreSettlementEvent(chunk))
    },
    finalize() {
      if (finalized) return
      finalized = true
      if (events.length === 0) return
      sink.recordProviderTurnSettlementProjection(
        input.sessionId,
        projectProviderTurnSettlementFromEvents(events),
      )
    },
  })
}
