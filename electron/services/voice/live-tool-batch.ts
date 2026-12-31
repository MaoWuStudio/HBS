// SPDX-License-Identifier: MPL-2.0
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { liveRecord } from './live-perception-coordinator'
import { SCREEN_GUIDE } from './live-screen-guide'
import type { LiveToolDeclaration } from './live-voice-session-service'

// Reserve every ID before awaiting the first tool. The server can resend
// the entire event while an earlier call is waiting for the session agent.
export function reserveLiveToolBatch(
  items: readonly unknown[],
  claimed: Set<string>,
  keyOf: (item: Record<string, unknown>) => string | undefined,
  awaitingSpeech: boolean,
) {
  const batch: { key: string; item: Record<string, unknown>; index: number }[] = []
  for (const item of items) {
    if (!liveRecord(item)) continue
    const key = keyOf(item)
    if (key === undefined || claimed.has(key)) continue
    claimed.add(key)
    batch.push({ key, item, index: batch.length })
  }
  // Avoid blocking ordinary delegation on ASR. Preserve the order within
  // each group, and use the original index for the single ordered reply.
  if (awaitingSpeech) batch.sort((a, b) => Number(a.item.name === SCREEN_GUIDE) - Number(b.item.name === SCREEN_GUIDE))
  return batch
}

/** Only final Realtime calls reach this boundary. Both the single-call and
 * batched protocols carry a JSON string, never a stream of executable deltas. */
export function reserveRealtimeTools(
  items: readonly unknown[],
  claimed: Set<string>,
  declarations: readonly LiveToolDeclaration[],
  awaitingSpeech = false,
) {
  return reserveLiveToolBatch(items, claimed, item =>
    typeof item.call_id === 'string' && item.call_id ? item.call_id : undefined, awaitingSpeech)
    .map(({ item, index, key }) => {
      const name = typeof item.name === 'string' ? item.name : ''
      const declared = declarations.some(tool => tool.name === name)
      let args: Record<string, unknown> | undefined
      if (declared && typeof item.arguments === 'string') {
        try {
          const value: unknown = JSON.parse(item.arguments)
          if (liveRecord(value)) args = value
        } catch { /* Avoid echoing private argument fragments into UI events. */ }
      }
      return { key, index, name, declared, args }
    })
}

/** A tool receipt records dispatch, not the outcome of a background job. */
export function beginLiveTool(
  emit: (event: LiveVoiceEventDto) => void, callId: string, callKey: string, toolName: string,
) {
  const ticket = { type: 'tool_call' as const, callId, callKey, toolName }
  emit({ ...ticket, status: 'running' })
  return (receipt: Record<string, unknown>, summary?: string) => {
    emit({ ...ticket, status: receipt.ok === false ? 'failed' : 'completed', ...(summary && { summary }) })
  }
}
