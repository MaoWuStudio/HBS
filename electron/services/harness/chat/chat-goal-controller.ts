// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { HarnessAbortError, type HarnessModelUsage } from '@hongbaoshu/harness-core'
import { isAgentExecutionActive, type AgentTask } from '@shared/agents/agentTasks'
import type { ChatGoal, ChatGoalActionRequest, ChatGoalCreateRequest, ChatGoalWaitReason, ChatQueuedMessage } from '@shared/chat/chatTurnControl'
import type { ChatGoalModelUpdate } from '@shared/chat/chatGoalTools'
import type { RendererChatCommandResult } from '@shared/chat/chatTurnCommand'
import { ChatTurnControlStore, type ChatTurnControlDocument, type StoredChatGoal, type ChatGoalWorkRecord, type ChatGoalUsageRecord } from '../../persistence/database/chat-turn-control-store'
import { readGoalNonFinalRequestIds, recordGoalSampleUsageFinality } from '../../persistence/database/session-async-state-store'

export interface ChatGoalWorkRef { readonly sessionId: string; readonly goalId: string; readonly workId: string; readonly intentRevision: number }
export interface ChatGoalSampleObservation {
  readonly requestId: string
  readonly kind: 'answer' | 'summary'
  readonly phase: 'started' | 'usage' | 'finished'
  readonly hasActivity?: boolean
  readonly usage?: HarnessModelUsage
  readonly usageFinal?: boolean
}
export interface ChatGoalControllerPorts {
  readonly store: ChatTurnControlStore
  readonly now?: () => number
  readonly assertSession: (sessionId: string) => void
  readonly normalizeSend: (value: unknown) => ChatQueuedMessage['send']
  readonly readUser: (sessionId: string, messageId: string) => { id: string; content: string; timestamp: number } | null
  readonly isBusy: (sessionId: string) => boolean
  readonly userMessagesPending: (sessionId: string) => boolean
  readonly hasActiveAgentTasks?: (sessionId: string, goalId: string) => boolean
  readonly dispatch: (goal: StoredChatGoal, work: ChatGoalWorkRef) => {
    admission: Promise<RendererChatCommandResult>; completion: Promise<RendererChatCommandResult>
  }
  readonly changed: (sessionId: string) => void
  readonly onError: (error: unknown) => void
  readonly interrupt?: (sessionId: string, goalId: string, turnIds: readonly string[], completingTurnId?: string) => Promise<void>
}

const terminal = (goal: StoredChatGoal) => goal.status === 'achieved' || goal.status === 'ended'
function repeatedEmptyContinuations(goal: StoredChatGoal): boolean {
  if (goal.resumeRequested) return false
  let count = 0
  for (let index = goal.works.length - 1; index >= 0; index--) {
    const work = goal.works[index]!
    const answers = work.requests.filter(request => request.kind === 'answer')
    if (work.automatic !== true || work.status !== 'completed' || !answers.length
        || answers.some(request => !request.finished || request.hasActivity !== false)) return false
    if (++count === 3) return true
  }
  return false
}
/** Goal accounting retains token totals; cache/scope details stay with the source records. */
function projectGoalUsage(usage: ChatGoalUsageRecord['usage']): ChatGoalUsageRecord['usage'] {
  if (!usage) return undefined
  const counts = Object.fromEntries((['inputTokens', 'outputTokens', 'totalTokens'] as const)
    .flatMap(key => usage[key] === undefined ? [] : [[key, usage[key]]]))
  return Object.keys(counts).length && Object.values(counts).every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0) ? counts : undefined
}
function usageCount(usage: ChatGoalUsageRecord['usage']): { count: number | null; complete: boolean } {
  if (!usage) return { count: null, complete: false }
  if (usage.totalTokens !== undefined) return { count: usage.totalTokens, complete: true }
  const values = [usage.inputTokens, usage.outputTokens].filter((value): value is number => value !== undefined)
  return { count: values.length ? values.reduce((sum, value) => sum + value, 0) : null, complete: values.length === 2 }
}
function knownUsage(goal: StoredChatGoal, nonFinalRequestIds?: ReadonlySet<string>) {
  const requests = [...goal.works.flatMap(work => work.requests), ...goal.delegated ?? []]
  const counts = requests.map(request => usageCount(request.usage))
  const known = counts.filter((count): count is { count: number; complete: boolean } => count.count !== null)
  return { knownTokens: known.length ? known.reduce((total, entry) => total + entry.count, 0) : null,
    usageIncomplete: requests.some((request, index) => !request.finished || !counts[index]!.complete || nonFinalRequestIds?.has(request.id) === true)
      || goal.delegated?.some(work => work.usageIncomplete) === true }
}
function publicGoal(goal: StoredChatGoal, nonFinalRequestIds?: ReadonlySet<string>): ChatGoal {
  const active = goal.works.filter(work => work.finishedAt === undefined)
  return {
    id: goal.id, sessionId: goal.sessionId, text: goal.text, sourceMessageId: goal.sourceMessageId,
    status: goal.status, createdAt: goal.createdAt, updatedAt: goal.updatedAt, intentRevision: goal.intentRevision,
    ...(goal.completionCriteria === undefined ? {} : { completionCriteria: goal.completionCriteria }),
    ...(goal.progress === undefined ? {} : { progress: goal.progress }), ...(goal.result === undefined ? {} : { result: goal.result }),
    ...(goal.waitReason === undefined ? {} : { waitReason: goal.waitReason }),
    ...knownUsage(goal, nonFinalRequestIds), elapsedMs: goal.works.reduce((sum, work) => sum + (work.finishedAt === undefined ? 0 : Math.max(0, work.finishedAt - work.startedAt)), 0),
    durationIncomplete: goal.works.some(work => work.durationIncomplete === true),
    ...(active[0] ? { runningSince: active[0].startedAt } : {}),
    workCount: goal.works.length, activeWorkCount: active.length,
    ...(goal.anchorMessageId === undefined ? {} : { anchorMessageId: goal.anchorMessageId }), dismissed: goal.dismissed,
  }
}

/** User-created objective lifecycle. It never owns a Provider, a queue item, or a tool permission. */
export class ChatGoalController {
  private readonly initialized = new Set<string>()
  private readonly bindings = new WeakSet<object>()
  private readonly scheduled = new Set<string>()
  private readonly blocked = new Set<string>()
  private readonly interrupting = new Map<string, number>()
  private readonly interactions = new WeakMap<ChatGoalWorkRef, { approval: number; question: number }>()
  private closed = false
  private readonly now: () => number
  constructor(private readonly ports: ChatGoalControllerPorts) { this.now = ports.now ?? Date.now }

  ensure(sessionId: string): void {
    if (this.initialized.has(sessionId)) return
    const document = this.ports.store.read(sessionId)
    if (document.goals) {
      let changed = false
      const records = document.goals.records.map(goal => {
        const interrupted = goal.works.some(work => work.finishedAt === undefined)
        const delivered = goal.initialPending && this.ports.readUser(sessionId, goal.sourceMessageId) !== null
        const waitingOnChildren = goal.status === 'waiting' && goal.waitReason === 'children'
        if (goal.status !== 'running' && !waitingOnChildren && !interrupted && !delivered) return goal
        changed = true
        const { pendingCompletion: _pending, ...retained } = goal
        return { ...retained, ...(!terminal(goal) && (goal.status === 'running' || waitingOnChildren || interrupted) ? { status: 'paused' as const, waitReason: 'restarted' as const } : {}),
          updatedAt: this.now(), initialPending: delivered ? false : goal.initialPending,
          works: goal.works.map(work => work.finishedAt === undefined ? { ...work,
            finishedAt: Math.max(work.startedAt, work.lastObservedAt), status: 'interrupted' as const, durationIncomplete: true,
          } : work),
        }
      })
      if (changed) this.ports.store.write({ ...document, goals: { ...document.goals, records } }, document.revision)
    }
    this.initialized.add(sessionId)
  }

  project(document: ChatTurnControlDocument): { goal: ChatGoal | null; goalHistory: readonly ChatGoal[] } {
    const current = document.goals?.records.find(goal => goal.id === document.goals?.currentId)
    return { goal: current && !current.dismissed && !terminal(current) ? this.view(current) : null,
      goalHistory: (document.goals?.records ?? []).filter(terminal).map(goal => this.view(goal)) }
  }

  private nonFinalRequests(goal: StoredChatGoal): ReadonlySet<string> | undefined {
    try { return readGoalNonFinalRequestIds(this.ports.store.rawDatabase(), goal.sessionId, goal.id) }
    catch { return undefined }
  }

  private isGoalSourceReachable(goal: StoredChatGoal): boolean {
    if (goal.initialPending) return true
    return this.ports.readUser(goal.sessionId, goal.sourceMessageId)?.content === (goal.sourceContent ?? goal.text)
  }

  private view(goal: StoredChatGoal): ChatGoal {
    const view = publicGoal(goal, this.nonFinalRequests(goal))
    return this.blocked.has(goal.sessionId) && goal.status === 'running' ? { ...view, status: 'waiting', waitReason: 'turn_failed' } : view
  }

  private read(sessionId: string, goalId?: string): StoredChatGoal | undefined {
    this.ensure(sessionId)
    const document = this.ports.store.read(sessionId)
    return document.goals?.records.find(goal => goal.id === (goalId ?? document.goals?.currentId))
  }
  private save(sessionId: string, goalId: string, update: (goal: StoredChatGoal) => StoredChatGoal): StoredChatGoal {
    const document = this.ports.store.read(sessionId)
    const goal = document.goals?.records.find(candidate => candidate.id === goalId)
    if (!goal || !document.goals) throw new Error('chat_goal_missing')
    const next = { ...update(goal), updatedAt: this.now() }
    this.ports.store.write({ ...document, goals: { ...document.goals, records: document.goals.records.map(candidate => candidate === goal ? next : candidate) } }, document.revision)
    this.ports.changed(sessionId)
    return next
  }

  create(request: ChatGoalCreateRequest): void {
    this.createGoal(request)
    this.wake(request.sessionId)
  }

  /** Adopt a model-inferred objective into its already-running human turn. */
  createFromModel(input: { sessionId: string; goalId: string; sourceMessageId: string; objective: string; completionCriteria?: string }, existing?: ChatGoalWorkRef): ChatGoalWorkRef {
    if (!input.objective.trim()) throw new Error('chat_goal_objective_invalid')
    this.createGoal({ type: 'goal_create', sessionId: input.sessionId, goalId: input.goalId, sourceMessageId: input.sourceMessageId,
      ...(input.completionCriteria === undefined ? {} : { completionCriteria: input.completionCriteria }) }, input.objective.trim())
    const goal = this.read(input.sessionId)
    if (goal?.id !== input.goalId || goal.status !== 'running') throw new Error('chat_goal_already_ended')
    if (existing?.goalId === goal.id && existing.intentRevision === goal.intentRevision) {
      const bound = this.bound(existing)
      if (bound.works.some(work => work.id === existing.workId && work.finishedAt === undefined)) return existing
    }
    return this.beginWork(goal)
  }

  private createGoal(request: ChatGoalCreateRequest, objective?: string): void {
    this.ports.assertSession(request.sessionId); this.ensure(request.sessionId)
    const send = request.send ? this.ports.normalizeSend(request.send) : undefined
    const user = send ? { id: send.userTurn.messageId, content: send.userTurn.displayContent }
      : this.ports.readUser(request.sessionId, request.sourceMessageId!)
    if (!user?.content.trim()) throw new Error('chat_goal_source_missing')
    const document = this.ports.store.read(request.sessionId)
    if (document.goalStorageIssue) throw new Error('chat_goal_storage_unsupported')
    const creationDigest = createHash('sha256').update(JSON.stringify({ source: user, send, completionCriteria: request.completionCriteria, editId: request.editId, ...(objective === undefined ? {} : { objective }) })).digest('hex')
    const replay = document.goals?.records.find(goal => goal.id === request.goalId)
    if (replay) {
      if (replay.creationDigest !== creationDigest) throw new Error('chat_goal_replay_diverged')
      return
    }
    if (send) this.ports.store.assertAvailableIdentity(document, send.requestId, user.id)
    if (send && (this.ports.readUser(request.sessionId, user.id)
        || document.queue.some(item => item.id !== request.editId && item.send.userTurn.messageId === user.id))) throw new Error('chat_goal_source_identity_used')
    if (document.goals?.records.some(goal => !terminal(goal))) throw new Error('chat_goal_already_active')
    const edited = request.editId ? document.queue.find(item => item.id === request.editId && item.status === 'editing') : undefined
    if (request.editId && !edited) throw new Error('chat_turn_control_edit_changed')
    const now = this.now()
    const goal: StoredChatGoal = {
      id: request.goalId, sessionId: request.sessionId, text: objective ?? user.content, sourceMessageId: user.id, creationDigest,
      ...(objective === undefined ? {} : { sourceContent: user.content }),
      status: 'running', createdAt: now, updatedAt: now, activatedAt: now,
      intentRevision: 0, dismissed: false, initialPending: Boolean(send), resumeRequested: !send, works: [],
      ...(send ? { initialSend: send } : { anchorMessageId: user.id }),
      ...(request.completionCriteria === undefined ? {} : { completionCriteria: request.completionCriteria }),
    }
    this.ports.store.write({ ...document,
      ...(edited ? { queue: document.queue.filter(item => item !== edited), queueRevision: document.revision + 1,
        receipts: [...document.receipts, { id: edited.id, digest: createHash('sha256').update(JSON.stringify(edited.send)).digest('hex'),
          messageId: edited.send.userTurn.messageId, status: 'cancelled' as const }] } : {}),
      goals: { currentId: goal.id, records: [...document.goals?.records ?? [], goal] } }, document.revision)
    this.ports.changed(request.sessionId)
  }

  act(request: ChatGoalActionRequest): void {
    this.ports.assertSession(request.sessionId)
    const current = this.read(request.sessionId)
    if (!current || current.id !== request.goalId) throw new Error('chat_goal_changed')
    if (request.expectedIntentRevision !== undefined && request.expectedIntentRevision !== current.intentRevision) throw new Error('chat_goal_changed')
    if (request.action === 'pause' && current.status === 'paused'
        || request.action === 'resume' && current.status === 'running' && !this.blocked.has(request.sessionId)
        || request.action === 'end' && current.status === 'ended'
        || request.action === 'achieved' && current.status === 'achieved'
        || request.action === 'dismiss' && current.dismissed) return
    if (terminal(current) && request.action !== 'dismiss') throw new Error('chat_goal_already_ended')
    this.save(request.sessionId, current.id, goal => {
      const { waitReason: _wait, pendingCompletion: _pending, ...base } = goal
      const changed = { ...base, intentRevision: goal.intentRevision + 1 }
      if (request.action === 'dismiss') {
        if (!terminal(goal)) throw new Error('chat_goal_still_active')
        return { ...changed, dismissed: true }
      }
      if (request.action === 'pause') return { ...changed, status: 'paused' }
      if (request.action === 'end') return { ...changed, status: 'ended' }
      if (request.action === 'achieved') return { ...changed, status: 'achieved',
        ...(goal.pendingCompletion?.result || goal.progress ? { result: goal.pendingCompletion?.result ?? goal.progress } : {}) }
      if (!goal.initialPending && this.ports.readUser(goal.sessionId, goal.sourceMessageId)?.content !== (goal.sourceContent ?? goal.text)) throw new Error('chat_goal_source_missing')
      return { ...changed, status: 'running', activatedAt: this.now(), resumeRequested: true }
    })
    this.blocked.delete(request.sessionId)
    if (request.action === 'resume') this.wake(request.sessionId)
  }

  /** User controls settle actual goal work while leaving queued human input intact. */
  async actAndInterrupt(request: ChatGoalActionRequest, completingTurnId?: string): Promise<void> {
    this.act(request)
    if (request.action !== 'pause' && request.action !== 'end') return
    const goal = this.read(request.sessionId, request.goalId)!
    this.interrupting.set(request.sessionId, (this.interrupting.get(request.sessionId) ?? 0) + 1)
    try {
      const turnIds = goal.works.flatMap(work => work.coreTurnIds ?? [])
      if (completingTurnId) await this.ports.interrupt?.(request.sessionId, request.goalId, turnIds, completingTurnId)
      else await this.ports.interrupt?.(request.sessionId, request.goalId, turnIds)
    }
    catch (error) { throw new Error('chat_goal_stop_unconfirmed', { cause: error }) }
    finally {
      const remaining = this.interrupting.get(request.sessionId)! - 1
      if (remaining) this.interrupting.set(request.sessionId, remaining)
      else this.interrupting.delete(request.sessionId)
      this.wake(request.sessionId)
    }
  }

  edit(input: { sessionId: string; goalId: string; expectedIntentRevision: number; objective?: string; completionCriteria?: string }): ChatGoal {
    const goal = this.read(input.sessionId)
    if (!goal || goal.id !== input.goalId || goal.intentRevision !== input.expectedIntentRevision) throw new Error('chat_goal_changed')
    if (terminal(goal)) throw new Error('chat_goal_already_ended')
    if (input.objective !== undefined && !input.objective.trim()) throw new Error('chat_goal_objective_invalid')
    return this.view(this.save(input.sessionId, input.goalId, current => {
      const { pendingCompletion: _pending, ...retained } = current
      return { ...retained, sourceContent: current.sourceContent ?? current.text, intentRevision: current.intentRevision + 1,
        ...(input.objective === undefined ? {} : { text: input.objective.trim() }),
        ...(input.completionCriteria === undefined ? {} : { completionCriteria: input.completionCriteria }) }
    }))
  }

  pause(sessionId: string, reason: ChatGoalWaitReason, status: 'waiting' | 'paused' = 'waiting'): void {
    const goal = this.read(sessionId)
    if (!goal || terminal(goal)) return
    this.save(sessionId, goal.id, current => {
      const { pendingCompletion: _pending, ...retained } = current
      return {
        ...retained,
        status,
        waitReason: reason,
        ...(reason === 'session_changed' || reason === 'user_stopped' ? { intentRevision: current.intentRevision + 1 } : {}),
      }
    })
  }

  handleHistoryRewound(sessionId: string, details?: Readonly<{ archivedTurnIds?: readonly string[]; archivedMessageIds?: readonly string[] }>): void {
    const goal = this.read(sessionId)
    if (!goal || terminal(goal)) return
    const archivedTurns = new Set(details?.archivedTurnIds ?? [])
    const archivedMessages = new Set(details?.archivedMessageIds ?? [])
    const workTurnArchived = goal.works.some(work => work.coreTurnIds?.some(turnId => archivedTurns.has(turnId)) === true)
    const sourceArchived = archivedMessages.has(goal.sourceMessageId) || !this.isGoalSourceReachable(goal)
    const anchorArchived = Boolean(goal.anchorMessageId && archivedMessages.has(goal.anchorMessageId))
    if (
      goal.status === 'running'
      || sourceArchived
      || workTurnArchived
      || anchorArchived
      || (goal.status === 'waiting' && ['children', 'approval', 'question'].includes(goal.waitReason ?? ''))
    ) {
      this.pause(sessionId, 'session_changed')
    }
  }

  bindWork(sessionId: string, existing?: ChatGoalWorkRef): ChatGoalWorkRef | undefined {
    if (existing) {
      if (!this.bindings.has(existing) || existing.sessionId !== sessionId) throw new Error('chat_goal_work_invalid')
      return existing
    }
    const goal = this.read(sessionId)
    if (!goal || goal.initialPending || goal.status !== 'running' || this.closed || this.blocked.has(sessionId) || this.interrupting.has(sessionId)) return undefined
    return this.beginWork(goal)
  }
  private beginWork(goal: StoredChatGoal, automatic = false): ChatGoalWorkRef {
    const ref = Object.freeze({ sessionId: goal.sessionId, goalId: goal.id, workId: randomUUID(), intentRevision: goal.intentRevision })
    const now = this.now()
    this.save(goal.sessionId, goal.id, current => ({ ...current,
      works: [...current.works, { id: ref.workId, automatic, startedAt: now, lastObservedAt: now, requests: [] }],
    }))
    this.bindings.add(ref)
    return ref
  }
  private bound(ref: ChatGoalWorkRef): StoredChatGoal {
    if (!this.bindings.has(ref)) throw new Error('chat_goal_work_invalid')
    const goal = this.read(ref.sessionId, ref.goalId)
    if (!goal?.works.some(work => work.id === ref.workId)) throw new Error('chat_goal_work_invalid')
    return goal
  }
  readBound(ref: ChatGoalWorkRef): ChatGoal { return this.view(this.bound(ref)) }
  readCurrent(sessionId: string): ChatGoal | null { const goal = this.read(sessionId); return goal ? this.view(goal) : null }
  /** Declaration-only projections must not initialize or recover the goal lifecycle. */
  peekCurrent(sessionId: string): ChatGoal | null { return this.project(this.ports.store.read(sessionId)).goal }

  started(ref: ChatGoalWorkRef, turnId: string): void {
    this.bound(ref)
    this.save(ref.sessionId, ref.goalId, goal => ({ ...goal, initialPending: false, resumeRequested: false,
      works: goal.works.map(work => work.id === ref.workId ? { ...work, coreTurnIds: [...new Set([...(work.coreTurnIds ?? []), turnId])], lastObservedAt: this.now() } : work),
    }))
  }

  observe(ref: ChatGoalWorkRef, observation: ChatGoalSampleObservation): void {
    try {
      this.bound(ref)
      if (observation.usage !== undefined) {
        recordGoalSampleUsageFinality(
          this.ports.store.rawDatabase(),
          ref.sessionId,
          ref.goalId,
          observation.requestId,
          observation.usageFinal !== false,
        )
      }
      this.save(ref.sessionId, ref.goalId, goal => {
        const works = goal.works.map(work => {
          if (work.id !== ref.workId) return work
          const previous = work.requests.find(request => request.id === observation.requestId)
          const hasActivity = previous?.hasActivity === true || observation.hasActivity === true
            ? true : observation.hasActivity ?? previous?.hasActivity
          const usage = projectGoalUsage(observation.usage)
          const request: ChatGoalUsageRecord = { id: observation.requestId, kind: observation.kind,
            finished: observation.phase === 'finished' || previous?.finished === true,
            ...(hasActivity === undefined ? {} : { hasActivity }),
            ...(usage ? { usage } : previous?.usage ? { usage: previous.usage } : {}),
          }
          return { ...work, lastObservedAt: this.now(), requests: previous ? work.requests.map(item => item === previous ? request : item) : [...work.requests, request] }
        })
        return { ...goal, works }
      })
    } catch (error) {
      this.blocked.add(ref.sessionId); this.ports.onError(error)
      try { this.ports.changed(ref.sessionId) } catch (failure) { this.ports.onError(failure) }
    }
  }

  assertRequest(ref: ChatGoalWorkRef): void {
    this.bound(ref)
    if (this.blocked.has(ref.sessionId)) throw new HarnessAbortError()
  }

  isRequestBlocked(ref: ChatGoalWorkRef | undefined): boolean {
    return Boolean(ref && this.bindings.has(ref) && this.blocked.has(ref.sessionId))
  }

  report(ref: ChatGoalWorkRef, update: ChatGoalModelUpdate): ChatGoal {
    const goal = this.bound(ref)
    const current = this.read(ref.sessionId)
    if (this.blocked.has(ref.sessionId) || current?.id !== goal.id || goal.status !== 'running' || ref.intentRevision !== goal.intentRevision
        || goal.works.find(work => work.id === ref.workId)?.finishedAt !== undefined) throw new Error('chat_goal_not_running')
    return this.view(this.save(ref.sessionId, goal.id, value => {
      const { pendingCompletion: _pending, ...base } = value
      if (update.status === 'achieved') return { ...base, progress: update.summary, pendingCompletion: { workId: ref.workId, result: update.summary } }
      if (update.status === 'waiting') return { ...base, progress: update.summary, status: 'waiting', waitReason: 'model_blocked' }
      return { ...base, progress: update.summary }
    }))
  }

  acceptSteering(ref: ChatGoalWorkRef): void {
    const goal = this.bound(ref)
    if (!terminal(goal)) this.save(ref.sessionId, goal.id, current => {
      const { pendingCompletion: _pending, ...base } = current
      return { ...base, ...(current.status === 'waiting' && current.waitReason === 'model_blocked'
        ? { status: 'running' as const, waitReason: undefined } : {}),
        works: current.works.map(work => work.id === ref.workId ? { ...work, automatic: false } : work) }
    })
  }

  beginInteraction(ref: ChatGoalWorkRef, reason: 'approval' | 'question'): boolean {
    const goal = this.bound(ref)
    if (goal.intentRevision !== ref.intentRevision || goal.status !== 'running'
        && !(goal.status === 'waiting' && (goal.waitReason === 'approval' || goal.waitReason === 'question'))) return false
    const counts = this.interactions.get(ref) ?? { approval: 0, question: 0 }
    counts[reason] += 1
    this.interactions.set(ref, counts)
    this.pause(ref.sessionId, counts.approval ? 'approval' : 'question')
    return true
  }
  finishInteraction(ref: ChatGoalWorkRef, reason: 'approval' | 'question', _accepted: boolean): void {
    const counts = this.interactions.get(ref)
    if (!counts || counts[reason] === 0) return
    counts[reason] -= 1
    const goal = this.bound(ref)
    if (goal.intentRevision !== ref.intentRevision || goal.status !== 'waiting'
        || goal.waitReason !== 'approval' && goal.waitReason !== 'question') return
    this.save(ref.sessionId, goal.id, current => {
      const { waitReason: _wait, ...base } = current
      return counts.approval || counts.question ? { ...base, status: 'waiting', waitReason: counts.approval ? 'approval' : 'question' }
        : { ...base, status: 'running' }
    })
  }

  finish(ref: ChatGoalWorkRef, outcome: { succeeded: boolean; status?: ChatGoalWorkRecord['status']; assistantMessageId?: string }): void {
    const goal = this.bound(ref)
    const work = goal.works.find(candidate => candidate.id === ref.workId)!
    if (work.finishedAt !== undefined) return
    this.save(ref.sessionId, goal.id, current => {
      const next: StoredChatGoal = { ...current,
        ...(outcome.assistantMessageId ? { anchorMessageId: outcome.assistantMessageId } : {}),
        works: current.works.map(candidate => candidate.id === ref.workId ? { ...candidate,
          finishedAt: Math.max(candidate.startedAt, this.now()), lastObservedAt: this.now(),
          status: outcome.status ?? (outcome.succeeded ? 'completed' : 'failed'),
          ...(outcome.assistantMessageId ? { assistantMessageId: outcome.assistantMessageId } : {}),
        } : candidate),
      }
      if (ref.intentRevision !== current.intentRevision) return next
      if (outcome.succeeded && current.status === 'running' && this.ports.hasActiveAgentTasks?.(current.sessionId, current.id)) {
        const { pendingCompletion: _completion, ...waiting } = next
        return { ...waiting, status: 'waiting', waitReason: 'children' }
      }
      if (outcome.succeeded && current.status === 'running' && current.pendingCompletion?.workId === ref.workId) {
        const { pendingCompletion, ...finished } = next
        return { ...finished, status: 'achieved', result: pendingCompletion!.result }
      }
      if (current.status !== 'running') return next
      if (!outcome.succeeded) return outcome.status === 'cancelled' && current.resumeRequested
        ? next : { ...next, status: 'waiting', waitReason: 'turn_failed' }
      if (repeatedEmptyContinuations(next)) return { ...next, status: 'waiting', waitReason: 'empty_response' }
      return next
    })
  }

  /** Child request totals are attributed once per execution, independent of the parent turn's settlement. */
  observeAgentTask(task: AgentTask): void {
    const goalIds = new Set(task.executions.flatMap(execution => execution.goalId ? [execution.goalId] : []))
    for (const goalId of goalIds) {
      const goal = this.read(task.rootSessionId, goalId)
      if (!goal) continue
      const observations = task.executions.filter(execution => execution.goalId === goalId).map(execution => {
        const usage = projectGoalUsage(execution.usage)
        return {
          id: execution.id, taskId: task.id, finished: !isAgentExecutionActive(execution.status), usageIncomplete: execution.usageIncomplete ?? true,
          ...(usage ? { usage } : {}),
        }
      })
      const delegated = [...(goal.delegated ?? []).filter(work => work.taskId !== task.id), ...observations]
      if (JSON.stringify(goal.delegated ?? []) !== JSON.stringify(delegated)) this.save(task.rootSessionId, goalId, current => {
        return { ...current, delegated }
      })
      this.delegatedWorkChanged(task.rootSessionId, goalId)
    }
  }
  delegatedWorkChanged(sessionId: string, goalId: string): void {
    const current = this.read(sessionId, goalId)
    if (current?.status === 'waiting' && current.waitReason === 'children' && !this.ports.hasActiveAgentTasks?.(sessionId, goalId)) {
      if (!this.isGoalSourceReachable(current)) {
        this.pause(sessionId, 'session_changed')
        return
      }
      this.save(sessionId, goalId, value => ({ ...value, status: 'running', waitReason: undefined }))
      this.wake(sessionId)
    }
  }
  ownsTurn(sessionId: string, turnId: string): boolean {
    return this.ports.store.read(sessionId).goals?.records.some(goal => goal.works.some(work => work.coreTurnIds?.includes(turnId))) === true
  }
  approvalSource(ref: ChatGoalWorkRef, latestUser?: { id: string; timestamp: number }): { id: string; content: string } | null {
    const goal = this.bound(ref)
    return this.ports.readUser(ref.sessionId, latestUser && latestUser.timestamp > goal.activatedAt ? latestUser.id : goal.sourceMessageId)
  }

  wake(sessionId: string): void {
    if (this.closed || this.scheduled.has(sessionId) || this.blocked.has(sessionId) || this.interrupting.has(sessionId)
        || this.ports.isBusy(sessionId) || this.ports.userMessagesPending(sessionId)) return
    this.scheduled.add(sessionId)
    queueMicrotask(() => { void this.advance(sessionId).catch(error => {
      this.ports.onError(error)
      try { this.pause(sessionId, 'turn_failed') } catch (failure) { this.blocked.add(sessionId); this.ports.onError(failure) }
    }).finally(() => {
      this.scheduled.delete(sessionId)
      try {
        const goal = this.read(sessionId)
        if (goal?.status === 'running' && !this.ports.isBusy(sessionId) && !this.ports.userMessagesPending(sessionId)) this.wake(sessionId)
      } catch (error) { this.blocked.add(sessionId); this.ports.onError(error) }
    }) })
  }
  private async advance(sessionId: string): Promise<void> {
    if (this.closed || this.interrupting.has(sessionId) || this.ports.isBusy(sessionId) || this.ports.userMessagesPending(sessionId)) return
    this.ports.assertSession(sessionId)
    const goal = this.read(sessionId)
    if (!goal || goal.status !== 'running') return
    if (!this.isGoalSourceReachable(goal)) {
      this.pause(sessionId, 'session_changed')
      return
    }
    const ref = this.beginWork(goal, !goal.initialPending && !goal.resumeRequested)
    try {
      const dispatch = this.ports.dispatch(goal, ref)
      await dispatch.admission
      const result = await dispatch.completion
      this.finish(ref, { succeeded: result.ok === true && result.outcome?.status !== 'incomplete' })
    } catch (error) { this.finish(ref, { succeeded: false }); throw error }
  }
  shutdown(): void {
    this.closed = true
    for (const sessionId of this.initialized) {
      try {
        const goal = this.read(sessionId)
        if (goal?.status === 'running' || goal?.status === 'waiting' && ['approval', 'question', 'children'].includes(goal.waitReason ?? '')) this.pause(sessionId, 'restarted', 'paused')
      } catch (error) { this.ports.onError(error) }
    }
  }
}

let controller: ChatGoalController | undefined
export function installChatGoalController(ports: ChatGoalControllerPorts): ChatGoalController { controller = new ChatGoalController(ports); return controller }
export function currentChatGoalController(): ChatGoalController | undefined { return controller }
