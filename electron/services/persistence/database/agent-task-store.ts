// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { HarnessModelUsage } from '@hongbaoshu/harness-core'
import type { AgentTask, AgentTaskExecution } from '@shared/agents/agentTasks'
import { readReasoningTier, type ReasoningTier } from '@shared/runtime/reasoningRuntime'
import { isSubagentProfile, type SubagentProfile } from '@shared/agents/subagentProfiles'
import { AGENT_TASK_USAGE_KEYS, ensureAgentTaskSamplesSchema, isAgentTaskSample, isAgentTaskUsage, readTaskSamples, replaceTaskSamples, upsertTaskSample, usageOverlays,
  type AgentTaskSampleObservation } from './agent-task-samples'

export interface AgentTaskAuthorizationSource {
  readonly sessionId: string
  readonly messageId: string
  readonly content: string
  readonly timestamp: number
}
export interface AgentTaskSettings {
  readonly provider: string
  readonly model?: string
  readonly profileId?: string
  readonly thinkingTier?: ReasoningTier
  readonly allowedTools?: readonly string[]
  readonly subagent?: SubagentProfile
  readonly inheritedContext?: string
  readonly mcpServerIds?: readonly string[]
}
export interface AgentTaskSample {
  readonly executionId: string
  readonly requestId: string
  readonly kind: 'answer' | 'summary'
  readonly finished: boolean
  readonly usage?: HarnessModelUsage
}
export interface AgentTaskDocument extends Omit<AgentTask, 'queuePaused'> {
  readonly version: 1
  readonly spawnKey: string
  readonly spawnDigest: string
  readonly settings: AgentTaskSettings
  readonly authorization: AgentTaskAuthorizationSource
  readonly deliveries: readonly { readonly executionId: string; readonly consumedBy?: string }[]
  readonly samples: readonly AgentTaskSample[]
  readonly resumeReceipts?: readonly string[]
  readonly messages?: readonly { id: string; senderSessionId: string; executionId: string; text: string; createdAt: number; accepted?: boolean }[]
}

export function ensureAgentTaskSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_tasks (
      id TEXT PRIMARY KEY,
      root_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      parent_session_id TEXT NOT NULL,
      child_session_id TEXT NOT NULL UNIQUE,
      spawn_key TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL,
      document_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_tasks_root ON agent_tasks(root_session_id);
    CREATE INDEX IF NOT EXISTS agent_tasks_parent ON agent_tasks(parent_session_id);
  `)
  ensureAgentTaskSamplesSchema(database)
}
/** Session lineage is a Main-owned table, never a Renderer-authored metadata hint. */
export function readAgentTaskSessionRelation(database: Database.Database, childSessionId: string): { id: string; parentSessionId: string; rootSessionId: string } | undefined {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_tasks'").get()) return undefined
  return database.prepare('SELECT id, parent_session_id AS parentSessionId, root_session_id AS rootSessionId FROM agent_tasks WHERE child_session_id = ?')
    .get(childSessionId) as { id: string; parentSessionId: string; rootSessionId: string } | undefined
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const id = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const time = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
// Request-specific denominators and TTL subdivisions must not be added to task token totals.
type HarnessModelNumericUsageKey = Exclude<keyof HarnessModelUsage,
  'inputTokensScope' | 'requestInputTokens' | 'cacheMeasuredInputTokens' | 'cacheWriteTokensByTtl'>
type AssertAgentTaskUsageCoversCoreUsage =
  Exclude<HarnessModelNumericUsageKey, (typeof AGENT_TASK_USAGE_KEYS)[number]> extends never
    ? Exclude<(typeof AGENT_TASK_USAGE_KEYS)[number], HarnessModelNumericUsageKey> extends never
      ? true
      : never
    : never
const _assertAgentTaskUsageCoversCoreUsage: AssertAgentTaskUsageCoversCoreUsage = true
void _assertAgentTaskUsageCoversCoreUsage

export function isAgentTaskSettings(value: unknown): value is AgentTaskSettings {
  return object(value) && id(value.provider)
    && (value.thinkingTier === undefined || readReasoningTier(value.thinkingTier) !== undefined)
    && ['model', 'profileId'].every(key => value[key] === undefined || id(value[key]))
    && (value.allowedTools === undefined || Array.isArray(value.allowedTools) && value.allowedTools.every(id))
    && (value.subagent === undefined || isSubagentProfile(value.subagent))
    && (value.inheritedContext === undefined || typeof value.inheritedContext === 'string')
    && (value.mcpServerIds === undefined || Array.isArray(value.mcpServerIds) && value.mcpServerIds.every(id))
}
export function isAgentTaskAuthorizationSource(value: unknown): value is AgentTaskAuthorizationSource {
  return object(value) && id(value.sessionId) && id(value.messageId)
    && typeof value.content === 'string' && time(value.timestamp)
}
/** Future schema versions/invalid records stay intact; unknown extension fields under version 1 remain forward-compatible. */
function decode(value: unknown): AgentTaskDocument {
  const fail = () => new Error('agent_task_storage_unsupported')
  if (!object(value)
    || value.version !== 1
    || !['id', 'rootSessionId', 'parentSessionId', 'parentTurnId', 'spawnCallId', 'childSessionId', 'title', 'prompt', 'provider', 'spawnKey', 'spawnDigest'].every(key => id(value[key]))
    || !['createdAt', 'updatedAt', 'revision'].every(key => time(value[key]))
    || value.isolation !== undefined && value.isolation !== 'inherit' && value.isolation !== 'worktree'
    || ['model', 'profileId', 'goalId', 'worktreePath', 'worktreeBranch'].some(key => value[key] !== undefined && !id(value[key]))
    || !Array.isArray(value.executions) || !value.executions.length || !Array.isArray(value.deliveries) || !Array.isArray(value.samples)) throw fail()
  const settings = value.settings
  if (!isAgentTaskSettings(settings)) throw fail()
  const source = value.authorization
  if (value.resumeReceipts !== undefined && (!Array.isArray(value.resumeReceipts) || value.resumeReceipts.some(item => !id(item)))) throw fail()
  if (!isAgentTaskAuthorizationSource(source)) throw fail()
  const ids = new Set<string>(), requests = new Set<string>()
  for (const execution of value.executions as unknown[]) {
    if (!object(execution)
      || !id(execution.id) || ids.has(execution.id) || !id(execution.requestId) || requests.has(execution.requestId) || !id(execution.prompt)
      || !['queued', 'starting', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted'].includes(String(execution.status))
      || !time(execution.createdAt) || ['startedAt', 'finishedAt'].some(key => execution[key] !== undefined && !time(execution[key]))
      || ['result', 'error'].some(key => execution[key] !== undefined && typeof execution[key] !== 'string')
      || execution.waitReason !== undefined && !['approval', 'question', 'children', 'background'].includes(String(execution.waitReason))
      || execution.usage !== undefined && !isAgentTaskUsage(execution.usage)
      || execution.usageIncomplete !== undefined && typeof execution.usageIncomplete !== 'boolean') throw fail()
    if (execution.durationIncomplete !== undefined && typeof execution.durationIncomplete !== 'boolean') throw fail()
    if (execution.goalId !== undefined && !id(execution.goalId)) throw fail()
    ids.add(execution.id); requests.add(execution.requestId)
  }
  const delivered = new Set<string>()
  if (value.messages !== undefined) {
    if (!Array.isArray(value.messages)) throw fail()
    const messageIds = new Set<string>()
    for (const message of value.messages as unknown[]) {
      if (!object(message)
        || !id(message.id) || messageIds.has(message.id) || !id(message.senderSessionId) || !id(message.executionId)
        || !ids.has(message.executionId) || !id(message.text) || !time(message.createdAt)
        || message.accepted !== undefined && typeof message.accepted !== 'boolean') throw fail()
      messageIds.add(message.id)
    }
  }
  for (const delivery of value.deliveries as unknown[]) {
    if (!object(delivery) || !id(delivery.executionId) || !ids.has(delivery.executionId)
      || delivered.has(delivery.executionId) || delivery.consumedBy !== undefined && !id(delivery.consumedBy)) throw fail()
    delivered.add(delivery.executionId)
  }
  const samples = new Set<string>()
  for (const sample of value.samples as unknown[]) {
    if (!isAgentTaskSample(sample) || !ids.has(sample.executionId)) throw fail()
    const key = JSON.stringify([sample.executionId, sample.requestId])
    if (samples.has(key)) throw fail()
    samples.add(key)
  }
  return value as unknown as AgentTaskDocument
}
export function projectAgentTask(document: AgentTaskDocument): AgentTask {
  const { version: _version, spawnKey: _key, spawnDigest: _digest, authorization: _source, settings: _settings, deliveries: _deliveries, samples: _samples, resumeReceipts: _receipts, messages: _messages, ...task } = document
  const queuePaused = task.executions.some(execution => execution.status === 'queued')
    && !task.executions.some(execution => ['starting', 'running', 'waiting'].includes(execution.status))
    && task.executions.some(execution => ['failed', 'cancelled', 'interrupted'].includes(execution.status))
  return { ...task, queuePaused }
}
const AGENT_TASK_COLUMNS = 'id, revision, root_session_id AS rootSessionId, parent_session_id AS parentSessionId, child_session_id AS childSessionId, spawn_key AS spawnKey, document_json AS json'

export interface AgentTaskRelationRow {
  readonly id: string
  readonly rootSessionId: string
  readonly parentSessionId: string
  readonly childSessionId: string
}

export class AgentTaskStore {
  private readonly observedBases = new WeakMap<object, { database: Database.Database; token: string; task: AgentTaskDocument }>()
  constructor(private readonly database: () => Database.Database) {}
  initialize(): void { ensureAgentTaskSchema(this.database()) }
  rawDatabase(): Database.Database { return this.database() }
  private baseRow(row: unknown): AgentTaskDocument | undefined {
    if (row === undefined) return undefined
    if (!object(row) || typeof row.json !== 'string') throw new Error('agent_task_storage_invalid')
    const raw: unknown = JSON.parse(row.json)
    const result = decode(raw)
    if (result.samples.length) throw new Error('agent_task_sampling_state_invalid')
    if (result.id !== row.id || result.revision !== row.revision || result.rootSessionId !== row.rootSessionId
      || result.parentSessionId !== row.parentSessionId || result.childSessionId !== row.childSessionId
      || result.spawnKey !== row.spawnKey) throw new Error('agent_task_storage_invalid')
    return result
  }
  private samplingState(taskId: string) {
    const row = this.database().prepare('SELECT revision,updated_at AS updatedAt,base_token AS token FROM agent_task_sampling_state WHERE task_id=?').get(taskId)
    if (row === undefined) return undefined
    if (!object(row) || typeof row.revision !== 'number' || !time(row.revision) || typeof row.updatedAt !== 'number'
        || !time(row.updatedAt) || !id(row.token)) throw new Error('agent_task_sampling_state_invalid')
    return { revision: row.revision, updatedAt: row.updatedAt, token: row.token }
  }
  private projectSamples(base: AgentTaskDocument, state: { revision: number; updatedAt: number }, samples: readonly AgentTaskSample[]): AgentTaskDocument {
    if (state.revision < base.revision) throw new Error('agent_task_storage_invalid')
    const overlays = usageOverlays(this.database(), base.id, base.executions.map(execution => execution.id), base.revision)
    return { ...base, samples, revision: state.revision, updatedAt: state.updatedAt,
      executions: base.executions.map(execution => {
        const overlay = overlays.get(execution.id)
        if (!overlay) return execution
        const { usage: _previousUsage, ...fields } = execution
        return { ...fields, ...overlay }
      }) }
  }
  private row(row: unknown, includeSamples = true): AgentTaskDocument | undefined {
    const base = this.baseRow(row)
    if (!base) return undefined
    const state = this.samplingState(base.id)
    if (!state) throw new Error('agent_task_sampling_state_missing')
    const samples = includeSamples ? readTaskSamples(this.database(), base.id) : []
    return decode(this.projectSamples(base, state, samples))
  }
  observeSample(identity: object, taskId: string, executionId: string, observation: AgentTaskSampleObservation, now: number): AgentTask {
    const db = this.database()
    return db.transaction(() => {
      const state = this.samplingState(taskId)
      if (!state) throw new Error('agent_task_sampling_state_invalid')
      const cached = this.observedBases.get(identity)
      let task = cached?.database === db && cached.task.id === taskId && cached.token === state.token ? cached.task : undefined
      if (!task) {
        const base = this.baseRow(db.prepare(`SELECT ${AGENT_TASK_COLUMNS} FROM agent_tasks WHERE id=?`).get(taskId))
        if (!base) throw new Error('agent_task_missing')
        task = base
        this.observedBases.set(identity, { database: db, token: state.token, task })
      }
      if (!task.executions.some(execution => execution.id === executionId)) throw new Error('agent_task_execution_missing')
      if (!time(now) || state.revision < task.revision || !time(state.revision + 1)) throw new Error('agent_task_storage_invalid')
      const changed = upsertTaskSample(db, taskId, executionId, observation, now, state.revision + 1)
      return projectAgentTask(this.projectSamples(task, changed ? { revision: state.revision + 1, updatedAt: now } : state, []))
    }).immediate()
  }
  get(taskId: string): AgentTaskDocument | undefined {
    return this.readOne('id', taskId)
  }
  findSpawn(key: string): AgentTaskDocument | undefined {
    return this.readOne('spawn_key', key)
  }
  findChild(sessionId: string): AgentTaskDocument | undefined {
    return this.readOne('child_session_id', sessionId)
  }
  private readOne(column: 'id' | 'spawn_key' | 'child_session_id', value: string): AgentTaskDocument | undefined {
    const db = this.database()
    const read = () => this.row(db.prepare(`SELECT ${AGENT_TASK_COLUMNS} FROM agent_tasks WHERE ${column}=?`).get(value))
    return db.inTransaction ? read() : db.transaction(read)()
  }
  findChildRelation(sessionId: string): AgentTaskRelationRow | undefined {
    const row = this.database().prepare(`
      SELECT id, root_session_id AS rootSessionId, parent_session_id AS parentSessionId, child_session_id AS childSessionId
      FROM agent_tasks WHERE child_session_id = ?
    `).get(sessionId)
    if (!object(row) || !id(row.id) || !id(row.rootSessionId) || !id(row.parentSessionId) || !id(row.childSessionId)) {
      return undefined
    }
    return { id: row.id, rootSessionId: row.rootSessionId, parentSessionId: row.parentSessionId, childSessionId: row.childSessionId }
  }
  listRelations(rootSessionId: string): readonly AgentTaskRelationRow[] {
    const rows = this.database().prepare(`
      SELECT id, root_session_id AS rootSessionId, parent_session_id AS parentSessionId, child_session_id AS childSessionId
      FROM agent_tasks WHERE root_session_id = ? ORDER BY rowid
    `).all(rootSessionId)
    return rows.flatMap(row => (
      object(row) && id(row.id) && id(row.rootSessionId) && id(row.parentSessionId) && id(row.childSessionId)
        ? [{ id: row.id, rootSessionId: row.rootSessionId, parentSessionId: row.parentSessionId, childSessionId: row.childSessionId }]
        : []
    ))
  }
  list(rootSessionId?: string, onUnreadable?: (error: unknown) => void): AgentTaskDocument[] {
    const db = this.database()
    const read = () => this.readRows(rootSessionId, onUnreadable, true)
    return db.inTransaction ? read() : db.transaction(read)()
  }
  /** UI snapshots carry per-execution usage. The sample journal remains available via get/list. */
  listPublic(rootSessionId: string, onUnreadable?: (error: unknown) => void): AgentTask[] {
    const db = this.database()
    const read = () => this.readRows(rootSessionId, onUnreadable, false).map(projectAgentTask)
    return db.inTransaction ? read() : db.transaction(read)()
  }
  private readRows(rootSessionId: string | undefined, onUnreadable: ((error: unknown) => void) | undefined, includeSamples: boolean): AgentTaskDocument[] {
    const rows = rootSessionId === undefined
      ? this.database().prepare(`SELECT ${AGENT_TASK_COLUMNS} FROM agent_tasks ORDER BY rowid`).all()
      : this.database().prepare(`SELECT ${AGENT_TASK_COLUMNS} FROM agent_tasks WHERE root_session_id = ? ORDER BY rowid`).all(rootSessionId)
    const tasks: AgentTaskDocument[] = []
    for (const row of rows) {
      try { tasks.push(this.row(row, includeSamples)!) } catch (error) {
        const wrapped = new Error(`Unreadable agent task "${object(row) && typeof row.id === 'string' ? row.id : 'unknown'}".`, { cause: error })
        if (onUnreadable) onUnreadable(wrapped)
        else console.warn('[AgentTaskStore] Skipping unreadable row:', wrapped)
      }
    }
    return tasks
  }
  insert(value: AgentTaskDocument): AgentTaskDocument {
    const document = decode(JSON.parse(JSON.stringify(value)) as unknown)
    const db = this.database()
    return db.transaction(() => {
      db.prepare(`INSERT INTO agent_tasks (id, root_session_id, parent_session_id, child_session_id, spawn_key, revision, document_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(document.id, document.rootSessionId, document.parentSessionId,
        document.childSessionId, document.spawnKey, document.revision, JSON.stringify({ ...document, samples: [] }))
      db.prepare('INSERT INTO agent_task_sampling_state(task_id,revision,updated_at) VALUES(?,?,?)')
        .run(document.id, document.revision, document.updatedAt)
      if (document.samples.length) replaceTaskSamples(db, document.id, document.samples, document.revision)
      return document
    }).immediate()
  }
  update(taskId: string, update: (current: AgentTaskDocument) => AgentTaskDocument): AgentTaskDocument {
    return this.database().transaction(() => {
      const previous = this.get(taskId)
      if (!previous) throw new Error('agent_task_missing')
      const savedSamples = JSON.stringify(previous.samples)
      const next = decode({ ...update(previous), revision: previous.revision + 1 })
      if (next.id !== previous.id || next.rootSessionId !== previous.rootSessionId || next.parentSessionId !== previous.parentSessionId
        || next.childSessionId !== previous.childSessionId || next.spawnKey !== previous.spawnKey) throw new Error('agent_task_identity_changed')
      let result = next
      if (JSON.stringify(next.samples) !== savedSamples) {
        replaceTaskSamples(this.database(), taskId, next.samples, next.revision)
        result = this.projectSamples(next, next, next.samples)
      }
      const saved = this.database().prepare(`UPDATE agent_tasks SET revision=?, document_json=?
        WHERE id=? AND ?=(SELECT revision FROM agent_task_sampling_state WHERE task_id=?)`)
        .run(next.revision, JSON.stringify({ ...result, samples: [] }), taskId, previous.revision, taskId)
      this.database().prepare('UPDATE agent_task_sampling_state SET revision=?,updated_at=? WHERE task_id=?').run(next.revision, next.updatedAt, taskId)
      if (saved.changes !== 1) throw new Error('agent_task_revision_conflict')
      return result
    }).immediate()
  }
  updateExecution(taskId: string, executionId: string, update: (execution: AgentTaskExecution) => AgentTaskExecution, now: number): AgentTaskDocument {
    return this.update(taskId, current => {
      if (!current.executions.some(execution => execution.id === executionId)) throw new Error('agent_task_execution_missing')
      return { ...current, updatedAt: now, executions: current.executions.map(execution => execution.id === executionId ? update(execution) : execution) }
    })
  }
}
