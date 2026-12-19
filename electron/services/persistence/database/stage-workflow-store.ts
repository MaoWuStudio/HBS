// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { parseStageWorkflowDefinition, type StageWorkflow } from '@shared/workflows/stageWorkflows'
import { isAgentTaskAuthorizationSource, isAgentTaskSettings, type AgentTaskAuthorizationSource, type AgentTaskSettings } from './agent-task-store'

export interface StageWorkflowDocument extends StageWorkflow {
  readonly version: 1
  /** Absent on workflows saved before implicit control roles were removed. */
  readonly profileSource?: 'configured'
  readonly spawnKey: string
  readonly spawnDigest: string
  readonly settings: AgentTaskSettings
  readonly authorization: AgentTaskAuthorizationSource
  readonly receipts: readonly { readonly id: string; readonly action: 'pause' | 'resume' | 'cancel' }[]
}
export function ensureStageWorkflowSchema(database: Database.Database): void {
  database.exec(`CREATE TABLE IF NOT EXISTS stage_workflows (
    id TEXT PRIMARY KEY, root_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    spawn_key TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, document_json TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS stage_workflows_root ON stage_workflows(root_session_id);`)
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const time = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
function decode(value: unknown): StageWorkflowDocument {
  const fail = () => new Error('stage_workflow_storage_unsupported')
  if (!object(value) || value.version !== 1
    || !['id', 'rootSessionId', 'parentSessionId', 'parentTurnId', 'spawnCallId', 'spawnKey', 'spawnDigest'].every(key => text(value[key]))
    || !['createdAt', 'updatedAt', 'revision'].every(key => time(value[key])) || value.goalId !== undefined && !text(value.goalId)
    || value.error !== undefined && typeof value.error !== 'string' || !['running', 'paused', 'completed', 'failed', 'cancelled', 'interrupted'].includes(String(value.status))
    || !isAgentTaskSettings(value.settings) || !isAgentTaskAuthorizationSource(value.authorization) || !Array.isArray(value.receipts)
    || !Array.isArray(value.nodes)) throw fail()
  if (value.resultRef !== undefined && value.resultRef !== `result:workflow:${value.id}:${value.revision}`) throw fail()
  const definition = parseStageWorkflowDefinition(value.definition)
  if (!definition || value.nodes.length !== definition.nodes.length) throw fail()
  const definitionIds = new Set(definition.nodes.map(node => node.id))
  const nodes = new Set<string>(), tasks = new Set<string>(), receipts = new Set<string>()
  for (const node of value.nodes as unknown[]) {
    if (!object(node) || !text(node.id) || nodes.has(node.id) || !definitionIds.has(node.id)
      || !['pending', 'running', 'waiting', 'completed', 'failed', 'blocked', 'cancelled', 'interrupted'].includes(String(node.status))
      || node.error !== undefined && typeof node.error !== 'string' || !Array.isArray(node.attempts)) throw fail()
    if (['running', 'waiting', 'completed'].includes(String(node.status)) && node.attempts.length === 0) throw fail()
    nodes.add(node.id)
    for (const attempt of node.attempts as unknown[]) {
      if (!object(attempt) || !text(attempt.taskId) || !text(attempt.executionId)
        || tasks.has(attempt.executionId)) throw fail()
      tasks.add(attempt.executionId)
    }
  }
  for (const receipt of value.receipts as unknown[]) {
    if (!object(receipt) || !text(receipt.id) || receipts.has(receipt.id) || !['pause', 'resume', 'cancel'].includes(String(receipt.action))) throw fail()
    receipts.add(receipt.id)
  }
  return value as unknown as StageWorkflowDocument
}
export function projectStageWorkflow(document: StageWorkflowDocument): StageWorkflow {
  const { version: _version, profileSource: _profiles, spawnKey: _key, spawnDigest: _digest, settings: _settings, authorization: _authorization, receipts: _receipts, ...view } = document
  if (!view.resultRef && ['completed', 'failed', 'cancelled', 'interrupted'].includes(view.status)) {
    return { ...view, resultRef: `result:workflow:${view.id}` }
  }
  return view
}
const STAGE_WORKFLOW_COLUMNS = 'id, revision, root_session_id AS rootSessionId, parent_session_id AS parentSessionId, spawn_key AS spawnKey, document_json AS json'

export class StageWorkflowStore {
  constructor(private readonly database: () => Database.Database) {}
  initialize(): void { ensureStageWorkflowSchema(this.database()) }
  rawDatabase(): Database.Database { return this.database() }
  transaction<T>(run: () => T): T { return this.database().transaction(run).immediate() }
  private row(row: unknown): StageWorkflowDocument | undefined {
    if (row === undefined) return undefined
    if (!object(row) || typeof row.json !== 'string') throw new Error('stage_workflow_storage_invalid')
    const document = decode(JSON.parse(row.json) as unknown)
    if (document.id !== row.id || document.revision !== row.revision || document.rootSessionId !== row.rootSessionId
      || document.parentSessionId !== row.parentSessionId || document.spawnKey !== row.spawnKey) throw new Error('stage_workflow_storage_invalid')
    return document
  }
  private readMany(rows: readonly unknown[], onUnreadable?: (error: unknown) => void): StageWorkflowDocument[] {
    const workflows: StageWorkflowDocument[] = []
    for (const row of rows) {
      try { workflows.push(this.row(row)!) } catch (error) {
        const wrapped = new Error(`Unreadable stage workflow "${object(row) && typeof row.id === 'string' ? row.id : 'unknown'}".`, { cause: error })
        if (onUnreadable) onUnreadable(wrapped)
        else console.warn('[StageWorkflowStore] Skipping unreadable row:', wrapped)
      }
    }
    return workflows
  }
  get(id: string): StageWorkflowDocument | undefined { return this.row(this.database().prepare(`SELECT ${STAGE_WORKFLOW_COLUMNS} FROM stage_workflows WHERE id = ?`).get(id)) }
  findSpawn(key: string): StageWorkflowDocument | undefined { return this.row(this.database().prepare(`SELECT ${STAGE_WORKFLOW_COLUMNS} FROM stage_workflows WHERE spawn_key = ?`).get(key)) }
  list(rootSessionId?: string, onUnreadable?: (error: unknown) => void): StageWorkflowDocument[] {
    const rows = rootSessionId === undefined ? this.database().prepare(`SELECT ${STAGE_WORKFLOW_COLUMNS} FROM stage_workflows ORDER BY rowid`).all()
      : this.database().prepare(`SELECT ${STAGE_WORKFLOW_COLUMNS} FROM stage_workflows WHERE root_session_id = ? ORDER BY rowid`).all(rootSessionId)
    return this.readMany(rows, onUnreadable)
  }
  listForRevocation(sessionId: string, parentOnly: boolean, onUnreadable: (error: unknown) => void): StageWorkflowDocument[] {
    const related = parentOnly ? '' : `
      OR root_session_id = @sessionId
      OR CASE WHEN json_valid(document_json) THEN json_extract(document_json, '$.authorization.sessionId') END = @sessionId
    `
    const rows = this.database().prepare(`
      SELECT ${STAGE_WORKFLOW_COLUMNS} FROM stage_workflows
      WHERE parent_session_id = @sessionId ${related} ORDER BY rowid
    `).all({ sessionId })
    return this.readMany(rows, onUnreadable)
  }
  insert(value: StageWorkflowDocument): StageWorkflowDocument {
    const document = decode(JSON.parse(JSON.stringify(value)) as unknown)
    this.database().prepare('INSERT INTO stage_workflows (id, root_session_id, parent_session_id, spawn_key, revision, document_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(document.id, document.rootSessionId, document.parentSessionId, document.spawnKey, document.revision, JSON.stringify(document))
    return document
  }
  update(id: string, change: (current: StageWorkflowDocument) => StageWorkflowDocument): StageWorkflowDocument {
    return this.transaction(() => {
      const previous = this.get(id)
      if (!previous) throw new Error('stage_workflow_missing')
      const changed = change(previous)
      const revision = previous.revision + 1
      const resultRef = ['completed', 'failed', 'cancelled', 'interrupted'].includes(changed.status)
        ? `result:workflow:${id}:${revision}` : undefined
      const next = decode(JSON.parse(JSON.stringify({ ...changed, revision, resultRef })) as unknown)
      if (next.id !== previous.id || next.rootSessionId !== previous.rootSessionId || next.parentSessionId !== previous.parentSessionId
        || next.spawnKey !== previous.spawnKey || JSON.stringify(next.definition) !== JSON.stringify(previous.definition)) throw new Error('stage_workflow_identity_changed')
      const saved = this.database().prepare('UPDATE stage_workflows SET revision = ?, document_json = ? WHERE id = ? AND revision = ?')
        .run(next.revision, JSON.stringify(next), id, previous.revision)
      if (saved.changes !== 1) throw new Error('stage_workflow_revision_conflict')
      return next
    })
  }
}
