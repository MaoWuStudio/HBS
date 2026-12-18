// SPDX-License-Identifier: MPL-2.0
import { isJsonObject } from '@hongbaoshu/harness-core'
import { randomUUID } from 'node:crypto'
import type { HarnessMessage, HarnessModelRequest, HarnessModelUsage, HarnessSessionSnapshot, HarnessTurnInput, JsonObject } from '@hongbaoshu/harness-core'
import { sessionCacheRoute } from '@shared/providers/promptCacheOptions'

export interface ActivityTurn {
  assertCurrent?(request?: HarnessModelRequest, purpose?: 'answer' | 'compaction'): void
  projectContext?: NonNullable<HarnessTurnInput['lifecycle']>['projectContext']
  /** A committed host action can end the turn without sending the retired context to a provider. */
  localReply?(): string | undefined
  boundary?: HarnessTurnInput['historyBoundary']
  metadata?: JsonObject
  prefix?: string
  observe(request: HarnessModelRequest, purpose: 'answer' | 'compaction'): {
    (usage: HarnessModelUsage, final?: boolean): void
    finish?(status: 'completed' | 'failed' | 'interrupted'): void
  }
}

export type PrepareActivity = (input: {
  session: HarnessSessionSnapshot | null
  inputId: string
  turnId: string
  continuing: boolean
  recovered: boolean
  capacity?: number
}) => ActivityTurn

export function activityDuration(provider: string, model: string, channel: Parameters<typeof sessionCacheRoute>[2],
  override: number | null, fallback: number, protocol?: string) {
  if (override !== null) return { minutes: override, source: 'user' }
  const route = sessionCacheRoute(provider, model, channel)
  const ttl = route && (!protocol || route.protocol === protocol) ? route.channelDefault : undefined
  const minutes = ttl === '5m' ? 5 : ttl === '1h' ? 60 : ttl === '12h' ? 720 : ttl === '24h' ? 1440
    : ttl === '30m' || ttl === '12h_prefix' || ttl === 'in_memory' ? 30 : undefined
  if (minutes) return { minutes, source: 'channel', ttl }
  if (ttl !== 'off' && ttl !== 'no_write') {
    if (provider === 'anthropic' || provider === 'google' || protocol === 'anthropic-messages' || protocol === 'google-generate-content') {
      return { minutes: 5, source: 'preset' }
    }
    if (provider === 'openai' || provider === 'deepseek' || provider === 'openai-codex') return { minutes: 30, source: 'preset' }
  }
  return { minutes: fallback, source: 'fallback' }
}

function activityStamp(message: HarnessMessage | undefined): (JsonObject & { id: string }) | undefined {
  const value = message?.metadata?.hbsActivity
  if (isJsonObject(value) && typeof value.id === 'string') {
    return { ...value, id: value.id }
  }
}

/** An episode groups turns. A rebuild or a compression inside it does not increment its count. */
export function activityGroups(session: HarnessSessionSnapshot) {
  const messages = new Map(session.messages.map(message => [message.id, message]))
  const groups = new Map<string, { activityId: string; startedAt: number; lastActivityAt: number; turns: string[]
    firstMessageId: string; lastMessageId: string; checkpoints: string[] }>()
  const owner = new Map<string, string>()
  for (const turn of session.turns) {
    const stamp = activityStamp(messages.get(turn.inputMessageId))
    if (!stamp) continue
    const group = groups.get(stamp.id) ?? {
      activityId: stamp.id, startedAt: turn.startedAt, lastActivityAt: turn.startedAt, turns: [] as string[],
      firstMessageId: turn.inputMessageId, lastMessageId: turn.inputMessageId, checkpoints: [] as string[],
    }
    group.lastActivityAt = turn.completedAt ?? turn.startedAt
    group.turns.push(turn.id)
    group.lastMessageId = turn.outputMessageIds.at(-1) ?? turn.inputMessageId
    for (const id of [turn.inputMessageId, ...turn.steeringMessageIds ?? [], ...turn.outputMessageIds]) owner.set(id, stamp.id)
    groups.set(stamp.id, group)
  }
  let index = 0, current: string | undefined
  for (const checkpoint of session.contextCheckpoints) {
    while (index < checkpoint.sourceMessageCount) current = owner.get(session.messages[index++]!.id) ?? current
    if (current && checkpoint.summary.length) groups.get(current)?.checkpoints.push(checkpoint.id)
  }
  return [...groups.values()]
}

export function decideActivity(input: Parameters<PrepareActivity>[0], options: {
  now: number; minutes: number; deliveredAt?: number; pending: boolean; visibility: string
}) {
  const { session, continuing } = input
  const last = session?.turns.at(-1)
  let prior: ReturnType<typeof activityStamp>
  if (last && session) for (let i = session.messages.length - 1; i >= 0; i--) {
    if (session.messages[i]?.id === last.inputMessageId) { prior = activityStamp(session.messages[i]); break }
  }
  const lastActivityAt = Math.max(last?.completedAt ?? last?.startedAt ?? 0, options.deliveredAt ?? 0)
  const resume = continuing || options.pending || input.recovered || last?.status === 'running'
  const cold = !resume && (!prior || options.now - lastActivityAt >= options.minutes * 60_000)
  const changed = prior && prior.visibility !== options.visibility
  const rebuild = !continuing && (cold || Boolean(changed))
  const reason = continuing ? 'continuation' : !prior ? 'initial' : cold ? 'cooldown'
    : changed ? 'visibility' : resume ? 'resume' : 'append'
  const id = prior && !cold ? prior.id : randomUUID()
  return { id, prior, lastActivityAt, reason, rebuild,
    boundary: { mode: rebuild ? 'restart' as const : 'append' as const, expectedRevision: session?.revision ?? null } }
}
