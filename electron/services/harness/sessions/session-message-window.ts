// SPDX-License-Identifier: MPL-2.0
import type { HarnessModelRequest, HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import type { RuntimeContextCompactionPolicy } from '@shared/runtime/runtimeContextPolicy'

/** Transcript offsets identify real user turns across retries, continuations and in-turn steering. */
export function recentTurnWindowStart(session: HarnessSessionSnapshot | null | undefined, inputId: string,
  newInput: boolean, policy?: RuntimeContextCompactionPolicy): number {
  if (!session || !policy?.keepRecentTurns || policy.mode !== 'sliding_window' && policy.mode !== 'plugin_managed') return 0
  const steering = new Set(session.turns.flatMap(turn => turn.steeringMessageIds ?? []))
  const starts: number[] = []
  let existingInput = false
  for (const [index, message] of session.messages.entries()) {
    if (message.id === inputId) existingInput = true
    if (message.role === 'user' && !steering.has(message.id) && message.modelVisibility !== 'history_only') starts.push(index)
  }
  if (newInput && !existingInput) starts.push(session.messages.length)
  return starts.at(-policy.keepRecentTurns) ?? 0
}

export function projectRecentTurnWindow(request: HarnessModelRequest, sourceStart: number): HarnessModelRequest {
  if (!sourceStart || !request.messageTimeline) return request
  const timeline = request.messageTimeline
  const boundary = timeline.project(sourceStart)
  const open = new Set<string>()
  let start = 0
  for (let index = 0; index <= boundary && index < request.messages.length; index++) {
    const message = request.messages[index]!
    if (message.role === 'user' && !open.size) start = index
    for (const call of message.toolCalls ?? []) open.add(call.id)
    if (message.toolResult) open.delete(message.toolResult.callId)
  }
  if (!start) return request
  const shift = (index: number) => Math.max(0, index - start)
  return { ...request, messages: request.messages.slice(start),
    messageTimeline: { sourceMessageCount: timeline.sourceMessageCount, project: count => shift(timeline.project(count)) },
    ...(request.turnStartMessageIndex !== undefined && { turnStartMessageIndex: shift(request.turnStartMessageIndex) }),
    cacheHint: { ...request.cacheHint, stablePrefixMessageCount: shift(request.cacheHint.stablePrefixMessageCount) },
    context: request.context.map(entry => typeof entry.metadata?.forkMessageIndex === 'number'
      ? { ...entry, metadata: { ...entry.metadata, forkMessageIndex: shift(entry.metadata.forkMessageIndex) } } : entry),
  }
}
