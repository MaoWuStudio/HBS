// SPDX-License-Identifier: MPL-2.0
import type { CoreWakeState } from '../../persistence/database/hbs-harness-storage'
import { randomUUID } from 'node:crypto'
import { isJsonObject, type JsonValue } from '@hongbaoshu/harness-core'
import type Database from 'better-sqlite3'
import {
  hasActiveSessionComposerDraft,
  listSessionInboxEvents,
  readCommittedConsumerTurnIdsForEvent,
  readSessionWakeState,
  recoverLiveSessionWakeDispatches,
  settleSessionWakeDispatch,
  sessionInboxResultRef,
  tryClaimSessionWakeDispatch,
  type SessionInboxEventRecord,
} from '../../persistence/database/session-async-state-store'
import { hasActiveBranchAsyncResultRead } from '../../harness/agents/task-result-reader'
import { CHAT_CALLER_TOOL_SELECTION_METADATA_KEY } from './chat-background-command-resume'

export interface SessionInboxWakeRequest {
  readonly dispatchId: string
  readonly sessionId: string
  readonly userMessageId: string
  readonly fromTurnId: string
  readonly eventIds: readonly string[]
  readonly toolSelection?: Readonly<{ allowedTools?: readonly string[] }>
}

export type SessionInboxHoldReason =
  | 'none'
  | 'busy'
  | 'interaction'
  | 'composer_draft'
  | 'unsettled_head'
  | 'no_eligible_events'

export interface SessionInboxWakeArbiter {
  wake(sessionId: string): void
  inspectHoldReason(sessionId: string): SessionInboxHoldReason
  dispose(): void
}

function readCallerToolSelection(value: JsonValue | undefined): Readonly<{ allowedTools?: readonly string[] }> | undefined {
  if (value === undefined) return undefined
  if (
    !isJsonObject(value)
    || (value.allowedTools !== undefined
      && (!Array.isArray(value.allowedTools) || value.allowedTools.some((name) => typeof name !== 'string')))
  ) {
    return undefined
  }
  return value.allowedTools === undefined ? {} : { allowedTools: [...(value.allowedTools as string[])] }
}

const isTransientBusyRejection = (value: unknown): boolean => (
  value !== null
  && typeof value === 'object'
  && (value as Record<string, unknown>).ok === false
  && (value as Record<string, unknown>).errorCode === 'chat_session_dispatch_in_progress'
)

let activeGlobalArbiter: SessionInboxWakeArbiter | null = null
const composerDraftListeners = new Set<(sessionId: string) => void>()

export function notifySessionInboxChanged(sessionId: string): void {
  activeGlobalArbiter?.wake(sessionId)
}

export function notifySessionComposerDraftChanged(sessionId: string): void {
  activeGlobalArbiter?.wake(sessionId)
  for (const listener of composerDraftListeners) {
    try { listener(sessionId) } catch { /* Listener isolation */ }
  }
}

export function subscribeSessionComposerDraftChanged(listener: (sessionId: string) => void): () => void {
  composerDraftListeners.add(listener)
  return () => { composerDraftListeners.delete(listener) }
}

export function installGlobalSessionInboxWakeArbiter(arbiter: SessionInboxWakeArbiter | null): void {
  activeGlobalArbiter = arbiter
}

export function createSessionInboxWakeArbiter(dependencies: Readonly<{
  resolveDatabase(): Database.Database
  isBusy(sessionId: string): boolean
  hasPendingInteraction?(sessionId: string): boolean
  hasLiveComposerDraft?(sessionId: string): boolean
  readSessionSnapshot(database: Database.Database, sessionId: string): CoreWakeState | null
  canWakeSession?(sessionId: string): boolean
  isTurnOwnedByGoal?(sessionId: string, sourceTurnId: string): boolean
  isWorkflowNodeTask?(sessionId: string, taskId: string): boolean
  isExecutionSourceRevoked?(database: Database.Database, taskId: string, executionId: string): boolean
  allowCrossUserTurnResume?: boolean
  dispatch(request: SessionInboxWakeRequest): Promise<unknown>
  onError(error: unknown): void
}>): SessionInboxWakeArbiter {
  const inFlight = new Set<string>()
  const hardFailedEventIds = new Set<string>()
  const allowCrossUserTurn = dependencies.allowCrossUserTurnResume ?? true
  let disposed = false
  let recoveredOnBoot = false

  function ensureBootRecovered(database: Database.Database): void {
    if (recoveredOnBoot) return
    recoveredOnBoot = true
    try { recoverLiveSessionWakeDispatches(database) } catch { /* Ignore synthetic schema setups. */ }
  }

  function isAutoWakeKind(event: SessionInboxEventRecord): boolean {
    if (event.producerKind === 'agent_task') {
      if (event.kind !== 'agent.completed' && event.kind !== 'agent.failed') return false
      try {
        const payload = JSON.parse(event.payloadJson) as Record<string, unknown> | null
        if (payload?.autoWakeEligible === false) return false
      } catch {
        return false
      }
      return true
    }
    if (event.producerKind === 'stage_workflow') {
      return event.kind === 'workflow.completed' || event.kind === 'workflow.failed'
    }
    return false
  }

  function findEligibleEvents(
    database: Database.Database,
    sessionId: string,
    events: readonly SessionInboxEventRecord[],
    snapshot: CoreWakeState,
    latestInputMessageId: string,
  ): SessionInboxEventRecord[] {
    const activeTurnIds = new Set(snapshot.turns.map((turn) => turn.id))
    const activeUserMessageIds = new Set(
      snapshot.messages.filter((msg) => msg.role === 'user').map((msg) => msg.id),
    )
    const isTurnActive = (turnId: string) => activeTurnIds.has(turnId)
    const eligible: SessionInboxEventRecord[] = []

    for (const event of events) {
      if (!event.sourceTurnId) continue

      const sourceTurn = snapshot.turns.find((turn) => turn.id === event.sourceTurnId)
      if (!sourceTurn || sourceTurn.status === 'running') continue
      if (!activeUserMessageIds.has(sourceTurn.inputMessageId)) continue
      if (!allowCrossUserTurn && sourceTurn.inputMessageId !== latestInputMessageId) continue
      if (dependencies.isTurnOwnedByGoal?.(sessionId, sourceTurn.id) === true) continue
      if (event.sourceMessageId && !activeUserMessageIds.has(event.sourceMessageId)) {
        continue
      }

      const committedTurns = readCommittedConsumerTurnIdsForEvent(database, event.eventId)
      if (committedTurns.some(isTurnActive)) continue

      if (event.producerKind === 'agent_task') {
        const [taskId, executionId] = event.producerFactId.split(':')
        if (!taskId || !executionId) continue
        if (dependencies.isWorkflowNodeTask?.(sessionId, taskId) === true) continue
        if (dependencies.isExecutionSourceRevoked?.(database, taskId, executionId) === true) continue
        const resultRef = `result:${taskId}:${executionId}`
        if (hasActiveBranchAsyncResultRead(database, {
          resultRef,
          sessionId,
          readKinds: ['presented', 'tool_read'],
          isTurnActive,
        })) {
          continue
        }
      } else if (event.producerKind === 'stage_workflow') {
        const resultRef = sessionInboxResultRef(event) ?? `result:workflow:${event.producerFactId}`
        if (hasActiveBranchAsyncResultRead(database, {
          resultRef,
          sessionId,
          readKinds: ['presented', 'tool_read'],
          isTurnActive,
        })) {
          continue
        }
      }

      eligible.push(event)
    }

    return eligible
  }

  function readAutoWakeCandidates(database: Database.Database, sessionId: string): readonly SessionInboxEventRecord[] {
    const events = listSessionInboxEvents(database, sessionId)
    if (events.length === 0) return events
    const stopEpoch = readSessionWakeState(database, sessionId).stopEpoch
    // Context presents the latest workflow snapshot. Older terminal events remain in the inbox.
    const latestWorkflowVersion = new Map<string, number>()
    for (const event of events) {
      if (event.producerKind === 'stage_workflow') latestWorkflowVersion.set(event.producerFactId,
        Math.max(latestWorkflowVersion.get(event.producerFactId) ?? 0, event.factVersion))
    }
    return events.filter(event => (event.producerKind !== 'stage_workflow' || event.factVersion === latestWorkflowVersion.get(event.producerFactId))
      && !hardFailedEventIds.has(event.eventId)
      && event.sourceWakeEpoch >= stopEpoch && Boolean(event.sourceTurnId) && isAutoWakeKind(event))
  }

  function inspectHoldReason(sessionId: string): SessionInboxHoldReason {
    if (disposed || inFlight.has(sessionId) || dependencies.isBusy(sessionId)) return 'busy'
    if (dependencies.canWakeSession?.(sessionId) === false) return 'no_eligible_events'
    if (dependencies.hasPendingInteraction?.(sessionId) === true) return 'interaction'
    const database = dependencies.resolveDatabase()
    ensureBootRecovered(database)
    if (
      dependencies.hasLiveComposerDraft?.(sessionId) === true
      || hasActiveSessionComposerDraft(database, sessionId)
    ) {
      return 'composer_draft'
    }
    const snapshot = dependencies.readSessionSnapshot(database, sessionId)
    const latest = snapshot?.turns.at(-1)
    if (
      !snapshot
      || !latest
      || latest.status !== 'completed'
      || latest.outcome !== undefined
      || snapshot.messages.at(-1)?.id !== latest.outputMessageIds.at(-1)
    ) {
      return 'unsettled_head'
    }
    const eligible = findEligibleEvents(
      database,
      sessionId,
      readAutoWakeCandidates(database, sessionId),
      snapshot,
      latest.inputMessageId,
    )
    return eligible.length > 0 ? 'none' : 'no_eligible_events'
  }

  function wake(sessionId: string): void {
    if (disposed || inFlight.has(sessionId) || dependencies.isBusy(sessionId)) return
    queueMicrotask(() => {
      if (disposed || inFlight.has(sessionId) || dependencies.isBusy(sessionId)) return
      try {
        const database = dependencies.resolveDatabase()
        ensureBootRecovered(database)
        const events = readAutoWakeCandidates(database, sessionId)
        if (!events.length || dependencies.canWakeSession?.(sessionId) === false
            || dependencies.hasPendingInteraction?.(sessionId) === true) return
        if (
          dependencies.hasLiveComposerDraft?.(sessionId) === true
          || hasActiveSessionComposerDraft(database, sessionId)
        ) {
          return
        }
        const snapshot = dependencies.readSessionSnapshot(database, sessionId)
        const latest = snapshot?.turns.at(-1)
        if (
          !snapshot
          || !latest
          || latest.status !== 'completed'
          || latest.outcome !== undefined
          || snapshot.messages.at(-1)?.id !== latest.outputMessageIds.at(-1)
        ) {
          return
        }
        const userMessage = snapshot.messages.find((msg) => msg.id === latest.inputMessageId)
        if (userMessage?.role !== 'user') return

        const eligible = findEligibleEvents(
          database,
          sessionId,
          events,
          snapshot,
          latest.inputMessageId,
        )
        if (!eligible.length) return

        const dispatchId = `inbox-wake:${randomUUID()}`
        const eventIds = eligible.map((e) => e.eventId)
        const claim = tryClaimSessionWakeDispatch(database, {
          dispatchId,
          sessionId,
          eventIds,
        })
        if (!claim.claimed) return
        if (dependencies.isBusy(sessionId)) {
          settleSessionWakeDispatch(database, dispatchId, 'aborted')
          return
        }

        const toolSelection = readCallerToolSelection(
          latest.assistantMetadata?.[CHAT_CALLER_TOOL_SELECTION_METADATA_KEY],
        )
        inFlight.add(sessionId)
        settleSessionWakeDispatch(database, dispatchId, 'running')
        const request: SessionInboxWakeRequest = Object.freeze({
          dispatchId,
          sessionId,
          userMessageId: userMessage.id,
          fromTurnId: latest.id,
          eventIds: Object.freeze(eventIds),
          ...(toolSelection ? { toolSelection } : {}),
        })

        void (async () => {
          let retryOnIdle = false
          try {
            const outcome = await dependencies.dispatch(request)
            if (isTransientBusyRejection(outcome)) {
              retryOnIdle = true
              settleSessionWakeDispatch(database, dispatchId, 'aborted')
            } else {
              settleSessionWakeDispatch(database, dispatchId, 'settled')
            }
          } catch (error) {
            for (const id of eventIds) hardFailedEventIds.add(id)
            try { settleSessionWakeDispatch(database, dispatchId, 'aborted') } catch { /* Database may be closing. */ }
            dependencies.onError(error)
          } finally {
            inFlight.delete(sessionId)
            if (!disposed && !retryOnIdle) {
              queueMicrotask(() => wake(sessionId))
            }
          }
        })()
      } catch (error) {
        dependencies.onError(error)
      }
    })
  }

  return Object.freeze({
    wake,
    inspectHoldReason,
    dispose() {
      disposed = true
    },
  })
}
