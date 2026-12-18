// SPDX-License-Identifier: MPL-2.0
interface NormalizeCodexResponsesTerminalEventOptions {
  /** Keep omitted status on `response.completed` rejected for callers requiring explicit terminal confirmation. */
  readonly requireExplicitCompletedStatus?: boolean
}

interface OutputSlot {
  readonly index: number
  pendingKey?: string
  wireIndex?: number
}

/** One normalizer per response, shared by the socket's replay prefix and the turn assembler. */
export function createCodexResponsesEventNormalizer() {
  const used = new Set<number>()
  const indexed = new Map<number, OutputSlot>()
  const identified = new Map<string, OutputSlot>()
  const open = new Map<string, Set<OutputSlot>>()
  let nextIndex = 0
  let responseId: string | undefined

  function allocate(wireIndex: number | undefined): OutputSlot {
    while (used.has(nextIndex)) nextIndex = nextIndex === Number.MAX_SAFE_INTEGER ? 0 : nextIndex + 1
    const index = wireIndex !== undefined && !used.has(wireIndex) ? wireIndex : nextIndex
    used.add(index)
    if (index < Number.MAX_SAFE_INTEGER) nextIndex = Math.max(nextIndex, index + 1)
    return { index, wireIndex }
  }

  return (event: Record<string, unknown>, options?: Readonly<NormalizeCodexResponsesTerminalEventOptions>) => {
    const terminal = normalizeCodexResponsesTerminalEvent(event, options)
    // A fresh normalizer belongs to one upstream attempt, including a 401 retry.
    // Reject a foreign terminal before the socket can commit its id and prefix.
    const response = terminal.response
    if (response && typeof response === 'object' && 'id' in response && typeof response.id === 'string' && response.id.trim()) {
      responseId ??= response.id
      if (responseId !== response.id) {
        return { type: 'error', code: 'response_id_mismatch', message: 'Codex response ID changed during sampling.' }
      }
    }
    if (terminal !== event) return terminal
    const added = event.type === 'response.output_item.added'
    const done = event.type === 'response.output_item.done'
    const wireIndex = typeof event.output_index === 'number' && Number.isSafeInteger(event.output_index) && event.output_index >= 0
      ? event.output_index : undefined
    const item = (added || done) && event.item && typeof event.item === 'object' && !Array.isArray(event.item)
      ? event.item as Record<string, unknown> : undefined
    const itemId = item?.id ?? event.item_id
    const callId = item?.call_id ?? event.call_id
    const anonymousKey = item ? 'anonymous:' + String(item.type) : undefined
    const pendingKey = typeof callId === 'string' ? 'call:' + callId : typeof itemId === 'string' ? undefined : anonymousKey
    let slot = wireIndex === undefined ? undefined : indexed.get(wireIndex)
    if (!slot) {
      let prior = typeof itemId === 'string' ? identified.get(itemId) : undefined
      if (!prior && !added && pendingKey) prior = open.get(pendingKey)?.values().next().value
      // Anonymous added items acquire their identity when completed, in arrival order.
      if (!prior && done && anonymousKey) prior = open.get(anonymousKey)?.values().next().value
      if (prior && (wireIndex === undefined || prior.wireIndex === undefined)) slot = prior
    }
    if (!slot) {
      if (!item) return event
      slot = allocate(wireIndex)
    }
    if (typeof itemId === 'string' && item) identified.set(itemId, slot)
    if (wireIndex !== undefined) {
      indexed.set(wireIndex, slot)
      slot.wireIndex = wireIndex
    }
    if (added && pendingKey) {
      const pending = open.get(pendingKey) ?? new Set<OutputSlot>()
      pending.add(slot)
      open.set(pendingKey, pending)
      slot.pendingKey = pendingKey
    } else if (done && slot.pendingKey) {
      const pending = open.get(slot.pendingKey)
      pending?.delete(slot)
      if (!pending?.size) open.delete(slot.pendingKey)
      delete slot.pendingKey
    }
    return slot.index === wireIndex ? event : { ...event, output_index: slot.index }
  }
}

function hasNonEmptyResponseId(response: Record<string, unknown>): boolean {
  return typeof response.id === 'string' && response.id.trim().length > 0
}

/** Normalize ChatGPT subscription terminal envelopes (`response.done` and minimal terminal frames). */
function normalizeCodexResponsesTerminalEvent(
  event: Record<string, unknown>,
  options?: Readonly<NormalizeCodexResponsesTerminalEventOptions>,
): Record<string, unknown> {
  if (
    event.type !== 'response.done'
    && event.type !== 'response.completed'
    && event.type !== 'response.failed'
    && event.type !== 'response.incomplete'
  ) return event
  const value = event.response
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...event, type: 'error', code: 'response_terminal_payload_mismatch', message: 'Codex terminal event is missing its response.' }
  }
  const response = value as Record<string, unknown>
  if (event.type === 'response.done') {
    if (response.status === 'cancelled') {
      return { ...event, type: 'response.failed', response: {
        ...response, status: 'failed', error: response.error ?? { code: 'response_cancelled', message: 'The provider cancelled the response.' },
      } }
    }
    if (response.status === 'failed' || response.status === 'incomplete') {
      return { ...event, type: `response.${response.status}` }
    }
    // A `response.done` envelope without a status is the older spelling of completion,
    // including for callers that still require explicit status on `response.completed`.
    if (response.status == null) {
      if (!hasNonEmptyResponseId(response)) {
        return { ...event, type: 'error', code: 'response_terminal_payload_mismatch', message: 'Codex terminal event is missing a response id.' }
      }
      return { ...event, type: 'response.completed', response: { ...response, status: 'completed' } }
    }
    return { ...event, type: 'response.completed', response }
  }
  // Minimal ChatGPT subscription failure and incomplete envelopes may omit the inner
  // `response.status` while still carrying the error or `incomplete_details` payload.
  // Explicit contradictory statuses still pass through terminal validation unchanged.
  if (event.type === 'response.failed') {
    if (response.status == null) {
      return { ...event, type: 'response.failed', response: { ...response, status: 'failed' } }
    }
    return { ...event, type: 'response.failed', response }
  }
  if (event.type === 'response.incomplete') {
    if (response.status == null) {
      return { ...event, type: 'response.incomplete', response: { ...response, status: 'incomplete' } }
    }
    return { ...event, type: 'response.incomplete', response }
  }
  // ChatGPT subscription `response.completed` envelopes can omit status on minimal terminal frames,
  // provided they carry a non-empty string response id (matching Codex 0.175.0 ResponseCompleted).
  // Explicit contradictory statuses or failure/incomplete details still pass through terminal validation unchanged.
  if (response.status == null) {
    if (options?.requireExplicitCompletedStatus) {
      return { ...event, type: 'response.completed', response }
    }
    if (!hasNonEmptyResponseId(response)) {
      return { ...event, type: 'error', code: 'response_terminal_payload_mismatch', message: 'Codex minimal completion event is missing a response id.' }
    }
    return { ...event, type: 'response.completed', response: { ...response, status: 'completed' } }
  }
  return { ...event, type: 'response.completed', response }
}
