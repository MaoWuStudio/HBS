// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import {
  isChatRunningSendMode, type ChatQueuedMessage, type ChatQueuePauseReason, type ChatRunningSendMode,
  type ChatGoalStatus, type ChatGoalWaitReason,
} from '@shared/chat/chatTurnControl'

export interface ChatGoalUsageRecord {
  readonly id: string
  readonly kind: 'answer' | 'summary'
  readonly finished: boolean
  /** Absent in older records: unknown activity must not count as an empty response. */
  readonly hasActivity?: boolean
  readonly textDigest?: string
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number }
}
export interface ChatGoalWorkRecord {
  readonly id: string
  readonly automatic?: boolean
  readonly startedAt: number
  readonly lastObservedAt: number
  readonly finishedAt?: number
  readonly durationIncomplete?: boolean
  readonly status?: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  readonly assistantMessageId?: string
  readonly coreTurnIds?: readonly string[]
  readonly requests: readonly ChatGoalUsageRecord[]
}
export interface StoredChatGoal {
  readonly id: string
  readonly sessionId: string
  readonly text: string
  readonly sourceMessageId: string
  /** Original human content retained independently of a model-inferred or edited objective. */
  readonly sourceContent?: string
  readonly creationDigest: string
  readonly status: ChatGoalStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly activatedAt: number
  readonly intentRevision: number
  readonly dismissed: boolean
  readonly initialPending: boolean
  readonly resumeRequested: boolean
  readonly initialSend?: ChatQueuedMessage['send']
  readonly completionCriteria?: string
  readonly progress?: string
  readonly progressAt?: number
  readonly result?: string
  readonly waitReason?: ChatGoalWaitReason
  /** Retired creation metadata retained for replay identity, never a runtime limit. */
  readonly anchorMessageId?: string
  readonly pendingCompletion?: { readonly workId: string; readonly result: string }
  readonly works: readonly ChatGoalWorkRecord[]
  readonly delegated?: readonly { readonly id: string; readonly taskId: string; readonly finished: boolean; readonly usageIncomplete: boolean; readonly usage?: ChatGoalUsageRecord['usage'] }[]
}
export interface ChatGoalState {
  readonly currentId: string | null
  readonly records: readonly StoredChatGoal[]
}

export interface ChatTurnControlDocument {
  readonly version: 1
  readonly sessionId: string
  readonly revision: number
  readonly queueRevision?: number
  readonly pausedReason: ChatQueuePauseReason | null
  readonly queue: readonly ChatQueuedMessage[]
  /** Unreadable intents stay durable, including after cancellation, to reserve replay identities. */
  readonly isolatedQueue?: readonly IsolatedChatQueueRecord[]
  readonly receipts: readonly { id: string; digest: string; messageId: string; status: 'accepted' | 'cancelled' }[]
  readonly goals?: ChatGoalState
  readonly goalStorageIssue?: Readonly<{ raw: unknown }>
}

interface IsolatedChatQueueRecord {
  readonly id: string
  readonly raw: unknown
  readonly reason: 'storage' | 'send' | 'draft'
  readonly cancelled?: true
}

function queueIdentities(raw: unknown): { requestIds: string[]; messageIds: string[]; content?: string } {
  const requestIds = new Set<string>(), messageIds = new Set<string>(), seen = new Set<object>()
  let content: string | undefined
  // A damaged isolation envelope can itself be retained. Its original identities
  // stay reserved without trusting any part of the payload as an executable send.
  while (raw && typeof raw === 'object' && !Array.isArray(raw) && !seen.has(raw)) {
    seen.add(raw)
    const item = raw as Record<string, unknown>
    const send = item.send && typeof item.send === 'object' ? item.send as Record<string, unknown> : {}
    const turn = send.userTurn && typeof send.userTurn === 'object' ? send.userTurn as Record<string, unknown> : {}
    for (const id of [item.id, send.requestId]) if (typeof id === 'string') requestIds.add(id)
    if (typeof turn.messageId === 'string') messageIds.add(turn.messageId)
    if (content === undefined && typeof turn.displayContent === 'string') content = turn.displayContent
    raw = item.raw
  }
  return { requestIds: [...requestIds], messageIds: [...messageIds], ...(content === undefined ? {} : { content }) }
}

function isolatedRecord(raw: unknown, reason: IsolatedChatQueueRecord['reason'], used: Set<string>): IsolatedChatQueueRecord {
  const hash = createHash('sha256').update(JSON.stringify(raw)).digest('hex')
  let suffix = 0, id = `isolated-${hash}-${suffix}`
  while (used.has(id)) id = `isolated-${hash}-${++suffix}`
  used.add(id)
  return { id, raw, reason }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function validUsageCounts(value: unknown): boolean {
  return isPlainRecord(value)
    && ['inputTokens', 'outputTokens', 'totalTokens'].every((key) => {
      const number = value[key]
      return number === undefined || (typeof number === 'number' && Number.isFinite(number) && number >= 0)
    })
}
const timestamp = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
const identifier = (value: unknown) => typeof value === 'string' && value.trim().length > 0
const optionalStrings = (value: Record<string, unknown>, keys: readonly string[]) => keys.every(key => value[key] === undefined || typeof value[key] === 'string')
function decodeGoalState(value: unknown, sessionId: string): ChatGoalState {
  const invalid = () => new Error('chat_goal_storage_unsupported')
  if (!isPlainRecord(value) || value.currentId !== null && !identifier(value.currentId) || !Array.isArray(value.records)) throw invalid()
  const ids = new Set<string>()
  for (const goal of value.records as unknown[]) {
    if (!isPlainRecord(goal)
        || !identifier(goal.id) || ids.has(String(goal.id)) || goal.sessionId !== sessionId || !identifier(goal.text)
        || !identifier(goal.sourceMessageId) || !identifier(goal.creationDigest)
        || !['running', 'waiting', 'paused', 'budget', 'achieved', 'ended'].includes(String(goal.status))
        || !['createdAt', 'updatedAt', 'activatedAt', 'intentRevision'].every(key => timestamp(goal[key]))
        || !['dismissed', 'initialPending', 'resumeRequested'].every(key => typeof goal[key] === 'boolean')
        || !optionalStrings(goal, ['completionCriteria', 'progress', 'result', 'anchorMessageId', 'sourceContent'])
        || goal.progressAt !== undefined && !timestamp(goal.progressAt)
        || goal.waitReason !== undefined && !['user_stopped', 'restarted', 'turn_failed', 'session_changed', 'model_blocked', 'approval', 'question', 'empty_response', 'children'].includes(String(goal.waitReason))
        || !Array.isArray(goal.works)) throw invalid()
    ids.add(String(goal.id))
    if (goal.delegated !== undefined) {
      if (!Array.isArray(goal.delegated)) throw invalid()
      const delegatedIds = new Set<string>()
      for (const work of goal.delegated as unknown[]) {
        if (!isPlainRecord(work) || !identifier(work.id) || !identifier(work.taskId)
          || delegatedIds.has(String(work.id)) || typeof work.finished !== 'boolean' || typeof work.usageIncomplete !== 'boolean'
          || work.usage !== undefined && !validUsageCounts(work.usage)) throw invalid()
        delegatedIds.add(String(work.id))
      }
    }
    if (goal.initialSend !== undefined && (!isPlainRecord(goal.initialSend) || goal.initialSend.sessionId !== sessionId)) throw invalid()
    if (goal.initialPending === true && goal.initialSend === undefined) throw invalid()
    if (goal.pendingCompletion !== undefined && (!isPlainRecord(goal.pendingCompletion)
      || !identifier(goal.pendingCompletion.workId) || !identifier(goal.pendingCompletion.result))) throw invalid()
    const workIds = new Set<string>()
    for (const work of goal.works as unknown[]) {
      if (!isPlainRecord(work)
          || !identifier(work.id) || workIds.has(String(work.id)) || !timestamp(work.startedAt) || !timestamp(work.lastObservedAt)
          || work.finishedAt !== undefined && !timestamp(work.finishedAt)
          || work.durationIncomplete !== undefined && typeof work.durationIncomplete !== 'boolean'
          || work.automatic !== undefined && typeof work.automatic !== 'boolean'
          || work.status !== undefined && !['completed', 'failed', 'cancelled', 'interrupted'].includes(String(work.status))
          || !optionalStrings(work, ['assistantMessageId']) || !Array.isArray(work.requests)
          || work.coreTurnIds !== undefined && (!Array.isArray(work.coreTurnIds) || work.coreTurnIds.some(id => !identifier(id)))) throw invalid()
      workIds.add(String(work.id))
      const requestIds = new Set<string>()
      for (const request of work.requests as unknown[]) {
        if (!isPlainRecord(request) || !identifier(request.id) || requestIds.has(String(request.id))
            || request.hasActivity !== undefined && typeof request.hasActivity !== 'boolean'
            || request.textDigest !== undefined && (typeof request.textDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(request.textDigest))
            || !['answer', 'summary'].includes(String(request.kind)) || typeof request.finished !== 'boolean') throw invalid()
        requestIds.add(String(request.id))
        if (request.usage !== undefined && !validUsageCounts(request.usage)) throw invalid()
      }
    }
    if (goal.pendingCompletion && !workIds.has(String((goal.pendingCompletion as Record<string, unknown>).workId))) throw invalid()
  }
  if (value.currentId !== null && !ids.has(String(value.currentId))) throw invalid()
  const unfinished = (value.records as Record<string, unknown>[]).filter(goal => goal.status !== 'achieved' && goal.status !== 'ended')
  if (unfinished.length > 1 || unfinished.some(goal => goal.id !== value.currentId || goal.dismissed)) throw invalid()
  // Older budget stops recover like other interrupted goals. Keep objective,
  // usage, history and replay metadata; resumption no longer requires a budget.
  return { ...value, records: value.records.map(goal => goal.status === 'budget'
    ? { ...goal, status: 'paused', waitReason: 'restarted' } : goal) } as unknown as ChatGoalState
}

export function ensureChatTurnControlSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_turn_control (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      document_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_turn_control_preferences (
      id INTEGER PRIMARY KEY CHECK (id = 1), default_mode TEXT NOT NULL CHECK (default_mode IN ('queue', 'steer'))
    );
  `)
}

/** Invalid/future schema documents are left untouched; unknown extension fields under version 1 remain forward-compatible. */
function decodeDocument(raw: unknown, sessionId: string): ChatTurnControlDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('chat_turn_control_storage_invalid')
  const value = raw as Record<string, unknown>
  if (value.version !== 1 || value.sessionId !== sessionId || !Number.isSafeInteger(value.revision)
      || Number(value.revision) < 0 || !Array.isArray(value.queue) || !Array.isArray(value.receipts)
      || value.pausedReason !== null && !['user_stopped', 'user_paused', 'restarted', 'send_failed', 'session_changed'].includes(String(value.pausedReason))
      || value.queueRevision !== undefined && (!timestamp(value.queueRevision) || Number(value.queueRevision) > Number(value.revision))) {
    throw new Error('chat_turn_control_storage_unsupported')
  }
  const ids = new Set<string>()
  for (const receipt of value.receipts) {
    if (!isPlainRecord(receipt) || typeof receipt.id !== 'string' || ids.has(receipt.id) || typeof receipt.digest !== 'string'
        || typeof receipt.messageId !== 'string' || !['accepted', 'cancelled'].includes(String(receipt.status))) throw new Error('chat_turn_control_storage_invalid')
    ids.add(receipt.id)
  }
  const isolated: IsolatedChatQueueRecord[] = []
  if (value.isolatedQueue !== undefined) {
    const retained = Array.isArray(value.isolatedQueue) ? value.isolatedQueue : [value.isolatedQueue]
    const used = new Set([...ids, ...value.queue.flatMap(item => queueIdentities(item).requestIds),
      ...retained.flatMap(item => queueIdentities(item).requestIds)])
    for (const item of retained) {
      if (!isPlainRecord(item) || !identifier(item.id) || !Object.hasOwn(item, 'raw')
          || !['storage', 'send', 'draft'].includes(String(item.reason)) || item.cancelled !== undefined && item.cancelled !== true
          || ids.has(String(item.id))) {
        isolated.push(isolatedRecord(item, 'storage', used))
        continue
      }
      ids.add(String(item.id)); isolated.push(item as unknown as IsolatedChatQueueRecord)
    }
  }
  const counts = new Map<string, number>()
  const messageCounts = new Map<string, number>()
  for (const item of value.queue) {
    const identity = queueIdentities(item)
    for (const id of new Set(identity.requestIds)) counts.set(id, (counts.get(id) ?? 0) + 1)
    for (const id of identity.messageIds) messageCounts.set(id, (messageCounts.get(id) ?? 0) + 1)
  }
  const reserved = new Set(isolated.flatMap(item => queueIdentities(item.raw).requestIds))
  const reservedMessages = new Set(isolated.flatMap(item => queueIdentities(item.raw).messageIds))
  const queue: ChatQueuedMessage[] = []
  const isolationIds = new Set([...ids, ...counts.keys()])
  for (const item of value.queue) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' || !item.id
        || ids.has(item.id) || reserved.has(item.id) || counts.get(item.id) !== 1
        || !isChatRunningSendMode(item.mode) || !['queued', 'receiving', 'editing'].includes(item.status)
        || !Number.isSafeInteger(item.createdAt) || item.send?.sessionId !== sessionId
        || item.send?.requestId !== item.id || !identifier(item.send?.userTurn?.messageId)
        || messageCounts.get(item.send?.userTurn?.messageId) !== 1 || reservedMessages.has(item.send?.userTurn?.messageId)
        || item.force !== undefined && typeof item.force !== 'boolean'
        || item.delivery !== undefined && item.delivery !== 'immediate'
        || item.replaces !== undefined && (typeof item.replaces !== 'string' || !item.replaces)) {
      isolated.push(isolatedRecord(item, 'storage', isolationIds))
      continue
    }
    ids.add(item.id)
    queue.push(item)
  }
  let goals: ChatGoalState | undefined
  let goalStorageIssue = value.goalStorageIssue
  if (goalStorageIssue !== undefined) {
    if (!isPlainRecord(goalStorageIssue) || !Object.hasOwn(goalStorageIssue, 'raw') || value.goals !== undefined) {
      goalStorageIssue = { raw: { goalStorageIssue, ...(value.goals === undefined ? {} : { goals: value.goals }) } }
    }
  } else if (value.goals !== undefined) {
    try { goals = decodeGoalState(value.goals, sessionId) }
    catch (error) {
      if (!(error instanceof Error) || error.message !== 'chat_goal_storage_unsupported') throw error
      goalStorageIssue = { raw: value.goals }
    }
  }
  const { goals: _rawGoals, ...retained } = value
  return { ...retained, queue, ...(isolated.length ? { isolatedQueue: isolated } : {}),
    queueRevision: value.queueRevision ?? value.revision, ...(goals ? { goals } : {}),
    ...(goalStorageIssue === undefined ? {} : { goalStorageIssue }) } as unknown as ChatTurnControlDocument
}

export class ChatTurnControlStore {
  constructor(private readonly database: () => Database.Database) {}
  rawDatabase(): Database.Database { return this.database() }

  isolate(document: ChatTurnControlDocument, rejected: ReadonlyMap<string, 'send' | 'draft'>): ChatTurnControlDocument {
    if (!rejected.size) return document
    const isolated = [...document.isolatedQueue ?? []]
    const used = new Set([...document.queue.map(item => item.id), ...document.receipts.map(item => item.id), ...isolated.map(item => item.id)])
    return { ...document, queue: document.queue.filter(item => {
      const reason = rejected.get(item.id)
      if (!reason) return true
      isolated.push(isolatedRecord(item, reason, used)); return false
    }), isolatedQueue: isolated }
  }

  isolatedView(document: ChatTurnControlDocument) {
    return document.isolatedQueue?.filter(item => !item.cancelled).map(item => ({ id: item.id,
      reason: item.reason, content: queueIdentities(item.raw).content ?? '' }))
  }

  assertAvailableIdentity(document: ChatTurnControlDocument, requestId: string, messageId: string): void {
    for (const item of document.isolatedQueue ?? []) {
      const identity = queueIdentities(item.raw)
      if (item.id === requestId || identity.requestIds.includes(requestId) || identity.messageIds.includes(messageId)) {
        throw new Error(item.cancelled ? 'chat_turn_control_request_cancelled' : 'chat_turn_control_item_unavailable')
      }
    }
  }

  read(sessionId: string): ChatTurnControlDocument {
    const row = this.database().prepare('SELECT revision, document_json AS json FROM chat_turn_control WHERE session_id = ?')
      .get(sessionId) as { revision: number; json: string } | undefined
    if (!row) return { version: 1, sessionId, revision: 0, queueRevision: 0, queue: [], receipts: [], pausedReason: null }
    const document = decodeDocument(JSON.parse(row.json) as unknown, sessionId)
    if (document.revision !== row.revision) throw new Error('chat_turn_control_storage_invalid')
    return document
  }

  write(document: ChatTurnControlDocument, expectedRevision: number): ChatTurnControlDocument {
    const next = decodeDocument({ ...document, revision: expectedRevision + 1 }, document.sessionId)
    const database = this.database()
    database.transaction(() => {
      const current = this.read(document.sessionId)
      if (current.revision !== expectedRevision) throw new Error('chat_turn_control_conflict')
      database.prepare(`INSERT INTO chat_turn_control (session_id, revision, document_json) VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision, document_json = excluded.document_json`)
        .run(next.sessionId, next.revision, JSON.stringify(next))
    }).immediate()
    return next
  }

  defaultMode(): ChatRunningSendMode {
    const row = this.database().prepare('SELECT default_mode AS mode FROM chat_turn_control_preferences WHERE id = 1')
      .get() as { mode: unknown } | undefined
    if (!row) return 'queue'
    if (!isChatRunningSendMode(row.mode)) throw new Error('chat_turn_control_preferences_invalid')
    return row.mode
  }

  setDefaultMode(mode: ChatRunningSendMode): void {
    this.database().prepare(`INSERT INTO chat_turn_control_preferences (id, default_mode) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET default_mode = excluded.default_mode`).run(mode)
  }
}
