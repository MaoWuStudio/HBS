// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'
import type { ChatContinueParams } from '../dispatch/chat-dispatch-support'
import type { HandoffRequest, HandoffState, HandoffView } from '@shared/chat/sessionHandoff'
import { getDb } from '../../persistence/database/app-database'
import { registerMainSessionRuntimeAuthorityRevoker } from '../../persistence/session-runtime-authority-lifecycle'
import { subscribeMainSessionOperationChanges } from '../../session-operations/main-session-operation-admission'
import { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { compactHbsHarnessCoreSession } from '../../harness/compaction/manual-compaction-runtime'
import { executeManualCompaction } from './manual-compaction'
import { readHandoffSource } from './handoff-evidence'
import { handoffTarget, inspectHandoff, reusableHandoff, sameSource, sameTask, type HandoffTarget } from './handoff-plan'
import {
  beginHandoff, bindCompletedTurn, editHandoff, finishHandoff, handoffReplay, listHandoffs, saveHandoffAsset, verifyHandoff,
} from './handoff-journal'

type Execute = Extract<HandoffRequest, { type: 'execute' }>
type ContinueTurn = (request: ChatContinueParams) => Promise<{ ok: boolean }>
type Active = { operationId: string; controller: AbortController }
const active = new Map<string, Active>()

/** Interrupted payments are never retried on inspection. A checkpoint can prove a commit, never a resume. */
function reconcile(sessionId: string) {
  const source = readHandoffSource(sessionId)
  if (!source) return
  for (const entry of listHandoffs(source)) {
    if (active.get(sessionId)?.operationId === entry.operationId) continue
    const id = entry.operationId
    if (entry.state === 'waiting') finishHandoff(id, 'cancelled', 'handoff_interrupted')
    if (entry.state === 'generating') finishHandoff(id, 'unknown', entry.attempts ? 'handoff_billed_unknown' : 'handoff_interrupted')
    if (entry.state === 'prepared') {
      const proof = source.checkpoints.find(cp => verifyHandoff(entry, cp))
      if (entry.mode === 'record') finishHandoff(id, 'saved')
      else if (proof) finishHandoff(id, 'compacted', 'handoff_reconciled')
      else finishHandoff(id, 'unknown', 'handoff_checkpoint_unverified')
    }
    if (entry.state === 'resuming') finishHandoff(id, 'unknown', 'handoff_resume_unknown')
  }
}

function waitForTurn(sessionId: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const off = subscribeMainSessionOperationChanges((id, owner) => {
      if (sessionId !== id || owner) return
      off()
      signal.removeEventListener('abort', cancel)
      resolve()
    })
    function cancel() { off(); reject(new Error('handoff_cancelled')) }
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
}

function assertTask(condition: unknown): asserts condition {
  if (!condition) throw new Error('handoff_changed')
}

function controlGoal(target: HandoffTarget, action: 'pause' | 'resume') {
  const goal = target.goal
  const controller = currentChatGoalController()
  assertTask(goal && controller && target.canResume)
  controller.act({ type: 'goal_action', sessionId: target.source.sessionId, goalId: goal.id,
    expectedIntentRevision: goal.intentRevision, action })
}

async function execute(request: Execute, windowGetter: () => BrowserWindow | null, authorized: () => boolean, continueTurn?: ContinueTurn) {
  const { sessionId, operationId, mode, planId, focus } = request
  const db = getDb()
  const read = () => db.transaction(() => handoffTarget(sessionId, focus)).deferred()
  const initial = read()
  if (initial.id !== planId || initial.pending || mode === 'continue' && (!initial.canResume || initial.continuationMessageId && !continueTurn)) throw new Error('handoff_changed')
  if (active.has(sessionId)) throw new Error('handoff_busy')
  const controller = new AbortController()
  const signal = controller.signal
  const done = (state: HandoffState, reason?: string) => finishHandoff(operationId, state, reason)
  beginHandoff(request, initial, initial.waiting || initial.goal?.status === 'running')
  active.set(sessionId, { controller, operationId })
  const off = registerMainSessionRuntimeAuthorityRevoker(change => {
    if (change.sessionId === sessionId) controller.abort()
  })
  let prepared = false
  try {
    if (initial.waiting) await waitForTurn(sessionId, signal)
    signal.throwIfAborted()
    let target = read()
    assertTask(authorized() && sameTask(initial, target) && !target.waiting
      && (initial.waiting ? target.last?.status === 'completed' : target.id === initial.id))
    // A running Goal is paused at the completed-turn boundary. Only the explicit third mode may restart it.
    if (target.goal?.status === 'running') {
      controlGoal(target, 'pause')
      const paused = read()
      assertTask(paused.goal?.id === target.goal.id && paused.goal.status === 'paused'
        && paused.goal.intentRevision === target.goal.intentRevision + 1 && paused.binding === target.binding)
      target = paused
    }
    if (initial.waiting || initial.goal?.status === 'running') bindCompletedTurn(operationId, target)
    const reuse = reusableHandoff(target)
    const { source } = target
    const assertCurrent = () => {
      signal.throwIfAborted()
      assertTask(authorized() && sameSource(target, read()))
    }
    let failure: HandoffState | undefined
    const result = await executeManualCompaction(windowGetter, {
      async compactContext(input) {
        assertCurrent()
        if (reuse?.checkpoint) {
          saveHandoffAsset(operationId, source, reuse.checkpoint, reuse.id)
          prepared = true
          const cp = reuse.checkpoint
          return { status: 'compacted', checkpointId: cp.id, sourceTokens: cp.estimatedTokensBefore,
            replacementTokens: cp.estimatedTokensAfter, savedTokens: 0, reason: 'handoff_checkpoint_reused' }
        }
        return compactHbsHarnessCoreSession(input, {
          operationId, signal, authority: { sessionId, generation: target.generation },
          assertCurrent, preparedText: reuse?.text,
          beforeCommit(cp, snapshot) {
            try {
              assertCurrent()
              assertTask(snapshot.id === sessionId && snapshot.revision === source.revision
                && cp.metadata?.hbsCompactionSource === target.policy && cp.metadata.hbsHandoffOperation === operationId)
              saveHandoffAsset(operationId, source, cp, reuse?.id)
              prepared = true
              assertCurrent()
              return mode === 'record' ? 'retain' : 'commit'
            } catch (error) {
              failure = error instanceof Error && error.message === 'handoff_changed' ? 'stale' : 'failed'
              throw error
            }
          },
        })
      },
    }, { mode: 'commit', sessionId, focusInstruction: focus })

    if (failure) return done(failure, failure === 'stale' ? 'handoff_changed' : 'handoff_write_failed')
    if (!prepared) {
      if (signal.aborted) return done('cancelled')
      if (!sameSource(target, read())) return done('stale', 'handoff_changed')
      return done(result.reason === 'insufficient_compressible_history' ? 'unchanged' : result.status === 'not_viable' ? 'not_viable' : 'failed',
        result.reason)
    }
    if (mode === 'record') return done('saved')
    const confirmed = read()
    const entry = listHandoffs(confirmed.source).find(item => item.operationId === operationId)
    const proof = confirmed.source.checkpoints.at(-1)
    if (!entry || !proof || !verifyHandoff(entry, proof)) {
      if (signal.aborted) return done('cancelled')
      return done(result.status === 'failed' ? 'failed' : 'unknown', result.reason ?? 'handoff_checkpoint_unverified')
    }
    done('compacted', reuse?.checkpoint ? 'handoff_checkpoint_reused' : undefined)
    if (mode !== 'continue') return
    if (result.status !== 'compacted' || result.checkpointId !== proof.id || signal.aborted || !authorized()
        || !sameTask(target, confirmed) || confirmed.source.ids.length !== source.ids.length
        || confirmed.source.revision !== source.revision + (reuse?.checkpoint ? 0 : 1)
        || !confirmed.canResume || !confirmed.continuationMessageId && confirmed.goal?.status !== 'paused') return done('compacted', 'handoff_resume_blocked')
    // Mark consumption before delegating. A crash here remains indeterminate and cannot dispatch twice.
    done('resuming')
    try {
      if (confirmed.continuationMessageId && continueTurn) {
        const admission = await continueTurn({ sessionId, continuationMessageId: confirmed.continuationMessageId,
          waitFor: 'admission', continuationReason: 'manual' })
        if (!admission.ok) return done('compacted', 'handoff_resume_blocked')
      } else controlGoal(confirmed, 'resume')
      done('resumed')
    } catch { done('unknown', 'handoff_resume_unknown') }
  } catch (error) {
    if (error instanceof Error && error.message === 'handoff_changed') done('stale', 'handoff_changed')
    else if (signal.aborted) done('cancelled')
    else done(prepared ? 'unknown' : 'failed', 'handoff_unavailable')
  } finally {
    active.delete(sessionId)
    off()
  }
}

export async function handleHandoff(request: HandoffRequest, windowGetter: () => BrowserWindow | null, authorized: () => boolean,
  continueTurn?: ContinueTurn): Promise<HandoffView> {
  const { sessionId } = request
  let error: string | undefined
  try {
    assertTask(authorized())
    getDb().transaction(() => reconcile(sessionId)).deferred()
    if (request.type === 'cancel') {
      const job = active.get(sessionId)
      if (job?.operationId === request.operationId) job.controller.abort()
    } else if (request.type === 'edit') {
      getDb().transaction(() => {
        const source = readHandoffSource(sessionId)
        assertTask(source)
        editHandoff(source, request)
      }).immediate()
    } else if (request.type === 'execute' && !handoffReplay(request)) {
      await execute(request, windowGetter, authorized, continueTurn)
    }
  } catch (cause) {
    error = cause instanceof Error && cause.message.startsWith('handoff_') ? cause.message : 'handoff_unavailable'
  }
  if (!authorized()) return { sessionId, entries: [], error: 'handoff_changed' }
  const view = inspectHandoff(sessionId, 'focus' in request ? request.focus : undefined)
  return error ? { ...view, error } : view
}
