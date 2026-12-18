// SPDX-License-Identifier: MPL-2.0
import type { HarnessModelMessage } from './types.js'

/** Nearest later (id, name) result, bounded by the next declaration of that id. */
function completedAsyncBatches(messages: readonly HarnessModelMessage[], firstAsync: number) {
  const batches = new Map<number, number[]>()
  const nearest = new Map<string, Map<string, number>>()
  for (let index = messages.length - 1; index >= firstAsync; index--) {
    const message = messages[index]!
    const calls = message.toolCalls
    if (calls?.some(call => call.async)) {
      const positions: number[] = []
      for (const call of calls) {
        const result = nearest.get(call.id)?.get(call.name)
        if (result === undefined) break
        positions.push(result)
      }
      if (positions.length === calls.length) batches.set(index, positions)
    }
    const result = message.toolResult
    if (result) {
      let names = nearest.get(result.callId)
      if (!names) {
        names = new Map()
        nearest.set(result.callId, names)
      }
      names.set(result.toolName, index)
    }
    for (const call of calls ?? []) nearest.delete(call.id)
  }
  return batches
}

/** Completed async history can be consumed by a synchronous tool protocol without losing results. */
export function synchronousToolHistory(messages: readonly HarnessModelMessage[]): readonly HarnessModelMessage[] {
  return synchronousToolHistoryWithTurnStart(messages).messages
}

export function synchronousToolHistoryWithTurnStart(
  messages: readonly HarnessModelMessage[],
  turnStartMessageIndex?: number,
): Readonly<{
  messages: readonly HarnessModelMessage[]
  turnStartMessageIndex?: number
}> {
  const moved = new Set<number>()
  const projected: HarnessModelMessage[] = []
  let batches: Map<number, number[]> | undefined
  let projectedTurnStart: number | undefined
  for (const [index, message] of messages.entries()) {
    if (turnStartMessageIndex !== undefined && projectedTurnStart === undefined && index >= turnStartMessageIndex) {
      projectedTurnStart = projected.length
    }
    if (moved.has(index)) continue
    if (!message.toolCalls?.some(call => call.async)) { projected.push(message); continue }
    batches ??= completedAsyncBatches(messages, index)
    const results = batches.get(index)
    // Pending work keeps its actual contract. Absence is never a fabricated result.
    if (!results) { projected.push(message); continue }
    const { providerContinuation: _native, ...portable } = message
    projected.push({ ...portable, toolCalls: message.toolCalls.map(({ async: _async, ...call }) => call) })
    for (const result of results) { moved.add(result); projected.push(messages[result]!) }
  }
  if (turnStartMessageIndex !== undefined && projectedTurnStart === undefined) {
    projectedTurnStart = projected.length
  }
  return Object.freeze({
    messages: projected,
    ...(projectedTurnStart === undefined ? {} : { turnStartMessageIndex: projectedTurnStart }),
  })
}
