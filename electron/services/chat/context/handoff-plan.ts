// SPDX-License-Identifier: MPL-2.0
import { createHmac, randomBytes } from 'node:crypto'
import type { HandoffView } from '@shared/chat/sessionHandoff'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { getDb } from '../../persistence/database/app-database'
import { ChatTurnControlStore } from '../../persistence/database/chat-turn-control-store'
import { readCoreWakeStateInDatabase } from '../../persistence/database/hbs-harness-storage'
import { readHbsHarnessCoreInterruptedContinuation } from '../../persistence/database/hbs-harness-core-session-history-read'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { getActiveMainSessionOperationOwner } from '../../session-operations/main-session-operation-admission'
import { resolveSessionCompaction } from '../../harness/agents/agent-runtime-context-policy'
import { resolveSessionRoute } from '../../harness/chat/hbs-harness-core-manual-compaction'
import { resolveCompactionPrefixRoute } from '../../harness/chat/hbs-harness-core-request-prefix'
import { compactionSourceId } from '../../harness/chat/compaction-source'
import { routeStamp } from '../../providers/auxiliary-models'
import { loadConfig } from '../../config/config-store'
import { currentSettingsApprovalHost } from '../../config/settings-approval-host'
import { currentHumanToolApprovalHost } from '../../tools/permissions/human-tool-approval-host'
import { pendingClarificationRequests } from '../permissions/clarification'
import { digestHandoff, readHandoffSource, type HandoffSource } from './handoff-evidence'
import { listHandoffs, verifiedCoverage } from './handoff-journal'

const secret = randomBytes(32)
const stamp = (value: unknown) => createHmac('sha256', secret).update(JSON.stringify(value)).digest('hex')

export function handoffTarget(sessionId: string, focus?: string) {
  const db = getDb()
  const source = readHandoffSource(sessionId)
  if (!source || source.ids.length <= source.start) throw new Error('handoff_ineligible')
  const config = loadConfig()
  const { runtimeContextPolicy, compactionPrompt } = resolveSessionCompaction(config, source.metadata, undefined, undefined, undefined, { sessionId })
  if (compactionPrompt.mode !== 'host_summary') throw new Error('handoff_managed_history')
  const base = resolveSessionRoute(sessionId, source.metadata).executionRoute
  if (!base || base.kind !== 'direct_model') throw new Error('handoff_route_unavailable')
  const { executionRoute } = resolveCompactionPrefixRoute(sessionId, source.metadata, base, config)
  const target = runtimeContextPolicy.compaction?.summaryModel
  const provider = target?.apiProvider ?? executionRoute.providerId
  const model = target?.model ?? executionRoute.modelId ?? config.providers[provider]?.defaultModel ?? '默认模型'
  const policy = compactionSourceId(runtimeContextPolicy.compaction, focus)
  const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
  const binding = stamp([source.authority, generation, policy, executionRoute,
    routeStamp(config, executionRoute.providerId, executionRoute.modelId), routeStamp(config, provider, model),
    config.regexRules, source.metadata.permissionMode, source.metadata.preferredThinkingTier,
    source.metadata.preferredModelId, source.metadata.preferredApiProvider, source.metadata.preferredBackendType])
  const control = new ChatTurnControlStore(getDb).read(sessionId)
  const goal = control.goals?.records.find(item => item.id === control.goals?.currentId && !item.dismissed
    && item.status !== 'ended' && item.status !== 'achieved')
  const wake = readCoreWakeStateInDatabase(db, sessionId)
  const last = wake?.turns.at(-1)
  const user = wake && [...wake.messages].reverse().find(message => message.role === 'user')
  const waiting = getActiveMainSessionOperationOwner(sessionId) === 'chat_dispatch'
  const pending = control.queue.length > 0 || control.isolatedQueue?.some(item => !item.cancelled)
    || control.goalStorageIssue || currentHumanToolApprovalHost()?.hasPendingUserApproval(sessionId)
    || currentSettingsApprovalHost()?.hasPendingUserApproval(sessionId)
    || [...pendingClarificationRequests.values()].some(item => item.sessionId === sessionId)
  const assistant = !goal && !pending && !waiting && last && (last.outcome || last.status === 'failed' || last.status === 'cancelled')
    ? [...wake!.messages].reverse().find(message => message.role === 'assistant') : undefined
  const continuation = assistant && readHbsHarnessCoreInterruptedContinuation(sessionId, assistant.id)
  const continuationMessageId = continuation && continuation.turnId === last?.id && continuation.userMessageId === user?.id
    ? assistant?.id : undefined
  const canResume = !!continuationMessageId || !pending && goal && !goal.initialPending && !goal.pendingCompletion && !goal.delegated?.some(item => !item.finished)
    && (goal.status === 'running' || goal.status === 'paused' && !['approval', 'question', 'children'].includes(goal.waitReason ?? ''))
    && (waiting || !goal.works.some(work => work.finishedAt === undefined))
    && goal.sourceMessageId === user?.id
  const previous = source.checkpoints.at(-1)
  const id = stamp([binding, source.revision, source.hash(source.ids.length), previous?.id, control.revision, Boolean(pending)])
  return {
    id, source, policy, binding, model: provider + ' · ' + model, generation, instruction: compactionPrompt.title,
    summaryPrompt: compactionPrompt.instruction, waiting, goal, last, userId: user?.id, canResume, pending, continuationMessageId,
  }
}
export type HandoffTarget = ReturnType<typeof handoffTarget>

export function reusableHandoff(target: HandoffTarget) {
  const { source, policy, model } = target
  const latest = source.checkpoints.at(-1)
  if (latest?.metadata?.hbsCompactionSource === policy && verifiedCoverage(latest, source.ids)) {
    return { checkpoint: latest, id: latest.id }
  }
  const prepared = listHandoffs(source).find(item => item.policy === policy && item.model === model
    && item.sourceMessageCount === source.ids.length && item.sourceRevision === source.revision
    && item.previousCheckpoint === latest?.id && item.versions.at(-1)?.version === 1)
  if (prepared) return { text: prepared.versions.at(-1)!.text, id: prepared.operationId }
}

function estimateSource(source: HandoffSource, instruction: string, focus?: string) {
  const prior = source.checkpoints.at(-1)
  const carry = prior && !prior.sourceProjection ? prior : undefined
  const raw = getDb().prepare('SELECT SUM(length(CAST(content AS BLOB))) FROM messages WHERE session_id=? AND history_sequence>?')
    .pluck().get(source.sessionId, carry?.sourceMessageCount ?? source.start)
  return Math.ceil((typeof raw === 'number' ? raw : 0) / 4)
    + estimateTextTokens(carry?.summary.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'))
    + estimateTextTokens(instruction) + estimateTextTokens(focus)
}

export function inspectHandoff(sessionId: string, focus?: string): HandoffView {
  const db = getDb()
  return db.transaction(() => {
    const source = readHandoffSource(sessionId)
    const entries = source ? listHandoffs(source).map(({ policy: _policy, source: _source, ...entry }) => entry) : []
    try {
      const target = handoffTarget(sessionId, focus)
      const reuse = reusableHandoff(target)
      return { sessionId, entries, plan: {
        id: target.id, model: target.model, instruction: target.instruction,
        sourceMessageCount: target.source.ids.length, sourceStart: target.source.start,
        previousCheckpoint: target.source.checkpoints.at(-1)?.id,
        estimate: reuse ? 0 : estimateSource(target.source, target.summaryPrompt, focus),
        reusable: reuse?.id, waiting: target.waiting, goalId: target.canResume ? target.goal?.id : undefined,
        interrupted: Boolean(target.continuationMessageId),
      } }
    } catch (error) {
      return { sessionId, entries, error: error instanceof Error && error.message.startsWith('handoff_') ? error.message : 'handoff_unavailable' }
    }
  }).deferred()
}

export function sameTask(first: HandoffTarget, next: HandoffTarget) {
  return first.binding === next.binding && first.goal?.id === next.goal?.id
    && first.goal?.intentRevision === next.goal?.intentRevision && first.userId === next.userId
    && first.last?.id === next.last?.id && first.continuationMessageId === next.continuationMessageId && !next.pending
    && first.source.hash(first.source.ids.length) === next.source.hash(first.source.ids.length)
}

export function sameSource(entry: HandoffTarget, next: HandoffTarget) {
  return sameTask(entry, next) && entry.source.revision === next.source.revision
    && digestHandoff(entry.source.ids) === digestHandoff(next.source.ids)
}
