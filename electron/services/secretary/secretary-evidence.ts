// SPDX-License-Identifier: MPL-2.0
import type { HarnessMessage } from '@hongbaoshu/harness-core'
import { redactSensitiveReadbackText } from '@shared/runtime/readback/runtimeReadbackRedaction'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { getDb, getSessionMetadata } from '../persistence/database/app-database'
import { withVerifiedCoreSnapshot } from '../persistence/database/hbs-harness-storage'
import { activityGroups } from '../harness/sessions/conversation-activity'
import { redactWorkValue } from '../connections/account-oauth'
import { suppressedMessages } from './secretary-memory-history'
import { record, required } from './secretary-validation'
import { secretaryModelToolName } from './secretary-tool-disclosure'

function safeText(text: string) {
  return redactSensitiveReadbackText(text).text
}

function unavailable(): never { throw new Error('活动记录不可用或当前角色无权读取。') }

// A checkpoint may carry earlier summaries. Check the entire covered range
// since the last reset, including tools that are no longer enabled.
export function readSecretaryEvidence(actor: string, chapter: string, args: Record<string, unknown>, granted: readonly string[],
  onRead?: (chapter: string, ids: string[]) => void) {
  const db = getDb()
  if (getSessionMetadata(actor)?.secretaryBackground || getSessionMetadata(chapter)?.secretaryBackground) unavailable()
  const names = new Set(granted.map(name => secretaryModelToolName(resolveBuiltinToolLogicalName(name))))
  if (!names.has('secretary_history')) unavailable()
  const hidden = new Set(db.prepare('SELECT id FROM secretary_message_flags WHERE session=? AND hidden=1').pluck().all(chapter))
  for (const id of suppressedMessages(db,chapter)) hidden.add(id)
  const allowed = (name: string) => names.has(secretaryModelToolName(resolveBuiltinToolLogicalName(name)))
  const visible = (message: HarnessMessage) => !hidden.has(message.id) && message.modelVisibility !== 'history_only'
  return withVerifiedCoreSnapshot(db, chapter, session => {
    if (!session) {
      if (args.action === 'activities' && !args.activityId && !args.messageId) return { chapterSessionId:chapter,activities:[] }
      unavailable()
    }
    const groups = activityGroups(session)
    const messages = new Map(session.messages.map(message => [message.id, message]))
    const turnVisible = (turn: typeof session.turns[number]) => ![turn.inputMessageId, ...turn.steeringMessageIds ?? [], ...turn.outputMessageIds].some(id => hidden.has(id))
    const turnForMessage = (id: string) => session.turns.find(turn => turn.inputMessageId === id || turn.outputMessageIds.includes(id) || turn.steeringMessageIds?.includes(id))
    const sourceTurn = args.messageId ? turnForMessage(required(args.messageId)) : undefined
    const group = args.messageId ? groups.find(item => item.turns.includes(sourceTurn?.id ?? ''))
      : groups.find(item => item.activityId === args.activityId)
    const disallowed = (message:HarnessMessage) => message.toolResult && !allowed(message.toolResult.toolName)
      || message.toolCalls?.some(call => !allowed(call.name))
    if (args.action === 'turn') {
      if (!sourceTurn || !group || !turnVisible(sourceTurn)) unavailable()
      const ids = [sourceTurn.inputMessageId,...sourceTurn.steeringMessageIds ?? [],...sourceTurn.outputMessageIds]
      if (ids.some(id => {
        const message = messages.get(id)
        return !message || disallowed(message)
      })) unavailable()
      return {chapterSessionId:chapter,activityId:group.activityId,turnId:sourceTurn.id,inputId:sourceTurn.inputMessageId,
        messageIds:ids.filter(id => visible(messages.get(id)!))}
    }
    if (args.action === 'activities' || args.action === 'activity') {
      if (!args.activityId && !args.messageId) {
        const delivered = new Map<string,number>()
        for (const row of db.prepare(`SELECT activity, MAX(deliveredAt) AS at FROM secretary_context_requests
          WHERE session=? AND purpose='answer' AND deliveredAt IS NOT NULL GROUP BY activity`).iterate(chapter)) {
          if (record(row) && typeof row.activity === 'string' && typeof row.at === 'number') delivered.set(row.activity,row.at)
        }
        return {chapterSessionId:chapter,activities:groups.map(({ turns, ...item }) => ({
          ...item,turns:turns.length,lastActivityAt:Math.max(item.lastActivityAt,delivered.get(item.activityId) ?? 0),
        }))}
      }
      if (!group) unavailable()
      const ids = new Set(group.turns)
      const turns = session.turns.filter(turn => ids.has(turn.id) && turnVisible(turn)).map(turn => ({
        turnId: turn.id, inputId: turn.inputMessageId, steering: turn.steeringMessageIds, startedAt: turn.startedAt,
        completedAt: turn.completedAt, status: turn.status,
        outputs: turn.outputMessageIds.flatMap(messageId => {
          const message = messages.get(messageId)
          if (!message || !visible(message) || disallowed(message)) return []
          return [{ messageId, at: message.createdAt, role: message.role, result: message.toolResult,
            calls: message.toolCalls?.map(({ id, name }) => ({ callId: id, name })) }]
        }),
      }))
      const timing = db.prepare(`SELECT MAX(at) AS lastModelRequestAt, MAX(deliveredAt) AS deliveredAt
        FROM secretary_context_requests WHERE session=? AND activity=? AND purpose='answer'`).get(chapter, group.activityId) as
        { lastModelRequestAt: number | null; deliveredAt: number | null }
      // The management view loads individual bodies only when opened. Reset
      // boundaries delimit cumulative summaries, but aren't compactions themselves.
      const checkpoints = new Set(group.checkpoints)
      let start = 0
      const checkpointIndex = args.action === 'activity' ? session.contextCheckpoints.flatMap(point => {
        if (!point.summary.length) start = point.sourceMessageCount
        if (!checkpoints.has(point.id)) return []
        return [{ checkpointId:point.id,at:point.createdAt,from:start+1,to:point.sourceMessageCount,
          before:point.estimatedTokensBefore,after:point.estimatedTokensAfter,projection:point.sourceProjection }]
      }) : undefined
      return { chapterSessionId: chapter, ...group, turns, checkpointIndex, totalTurns:group.turns.length, lastModelRequestAt: timing.lastModelRequestAt,
        lastActivityAt: Math.max(group.lastActivityAt, timing.deliveredAt ?? 0) }
    }
    if (args.action === 'read_checkpoint') {
      const id = required(args.checkpointId)
      const point = session.contextCheckpoints.find(item => item.id === id && item.summary.length)
      const owner = groups.find(item => item.checkpoints.includes(id))
      if (!point || !owner) unavailable()
      const start = session.contextCheckpoints.slice(0, session.contextCheckpoints.indexOf(point))
        .reverse().find(item => !item.summary.length)?.sourceMessageCount ?? 0
      const range = session.messages.slice(start, point.sourceMessageCount)
      if (range.some(message => hidden.has(message.id) || disallowed(message))) unavailable()
      onRead?.(chapter,range.map(message => message.id))
      return { chapterSessionId: chapter, activityId: owner.activityId, checkpointId: id, at: point.createdAt,
        firstMessageId: range[0]?.id, lastMessageId: range.at(-1)?.id, count: range.length,
        from:start+1, to:point.sourceMessageCount, projection:point.sourceProjection,
        nextMessageId:session.messages[point.sourceMessageCount]?.id,
        estimatedTokensBefore: point.estimatedTokensBefore, estimatedTokensAfter: point.estimatedTokensAfter,
        summary: redactWorkValue(point.summary.flatMap(part => part.type === 'text' ? [safeText(part.text)] : [])) }
    }
    if (args.action !== 'read_tool') unavailable()
    const messageId = required(args.messageId)
    const target = messages.get(messageId)
    const result = target?.toolResult
    const turn = sourceTurn
    if (!target || !result || !group || !turn || !turnVisible(turn) || !visible(target) || !allowed(result.toolName)) unavailable()
    const call = turn.outputMessageIds.flatMap(id => messages.get(id)?.toolCalls ?? [])
      .find(item => item.id === result.callId && item.name === result.toolName)
    const parts = target.content.map(part => part.type === 'text' ? { text: safeText(part.text) }
      : { type: part.type, mediaType: part.source.mediaType, inline: false })
    onRead?.(chapter,[messageId])
    return { chapterSessionId: chapter, activityId: group.activityId, turnId: turn.id, messageId,
      at: target.createdAt, ...result, argumentsText: call && redactWorkValue(safeText(JSON.stringify(call.arguments, null, 2))), source: 'transcript', truncated: target.metadata?.truncated ?? null,
      content: redactWorkValue(parts) }
  })
}
