// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { HarnessModelUsage } from '@hongbaoshu/harness-core'
import type { AgentTaskUsage } from '@shared/agents/agentTasks'
import type { AgentTaskSample } from './agent-task-store'

export const AGENT_TASK_USAGE_KEYS = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens'] as const satisfies readonly (keyof AgentTaskUsage)[]

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const id = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
export function isAgentTaskUsage(value: unknown): value is AgentTaskUsage {
  return object(value) && AGENT_TASK_USAGE_KEYS.every(key => {
    const count = value[key]
    return count === undefined || (typeof count === 'number' && Number.isFinite(count) && count >= 0)
  })
}
export function isAgentTaskSample(value: unknown): value is AgentTaskSample {
  if (!object(value) || !id(value.executionId) || !id(value.requestId) || !['answer', 'summary'].includes(String(value.kind))
      || typeof value.finished !== 'boolean') return false
  const usage = value.usage
  if (usage === undefined) return true
  return object(usage) && (usage.inputTokensScope === undefined || usage.inputTokensScope === 'request_input' || usage.inputTokensScope === 'billing')
    && (usage.requestInputTokens === undefined || typeof usage.requestInputTokens === 'number' && Number.isSafeInteger(usage.requestInputTokens) && usage.requestInputTokens >= 0)
    && isAgentTaskUsage(usage)
}

export interface AgentTaskSampleObservation {
  requestId: string
  kind: AgentTaskSample['kind']
  phase: 'started' | 'usage' | 'finished'
  usage?: HarnessModelUsage
  usageFinal?: boolean
}

export const AGENT_EXECUTION_SAMPLES_SQL = `CREATE TABLE IF NOT EXISTS agent_execution_samples (
    task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE, execution_id TEXT NOT NULL, request_id TEXT NOT NULL,
    usage_final INTEGER NOT NULL DEFAULT 0, stream_completed INTEGER NOT NULL DEFAULT 0,
    sample_json TEXT, sample_position INTEGER, sample_revision INTEGER, PRIMARY KEY(task_id, execution_id, request_id));`

export function ensureAgentTaskSamplesSchema(db: Database.Database): void {
  db.exec(AGENT_EXECUTION_SAMPLES_SQL)
  db.exec(`
    CREATE INDEX IF NOT EXISTS agent_task_sample_order ON agent_execution_samples(task_id, sample_position);
    CREATE INDEX IF NOT EXISTS agent_task_sample_revision ON agent_execution_samples(task_id, execution_id, sample_revision);
    CREATE TABLE IF NOT EXISTS agent_task_sampling_state (
      task_id TEXT PRIMARY KEY REFERENCES agent_tasks(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, base_token TEXT NOT NULL DEFAULT (hex(randomblob(16))));
    CREATE TABLE IF NOT EXISTS agent_task_usage_totals (
      task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE, execution_id TEXT NOT NULL,
      revision INTEGER NOT NULL, totals_json TEXT NOT NULL, PRIMARY KEY(task_id, execution_id));
    CREATE TABLE IF NOT EXISTS agent_task_sample_removals (
      task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE, execution_id TEXT NOT NULL,
      revision INTEGER NOT NULL, PRIMARY KEY(task_id, execution_id));
    CREATE TRIGGER IF NOT EXISTS agent_task_sampling_base_changed AFTER UPDATE ON agent_tasks BEGIN
      UPDATE agent_task_sampling_state SET base_token=hex(randomblob(16)) WHERE task_id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS agent_task_sample_finality_changed AFTER UPDATE OF usage_final,sample_json ON agent_execution_samples
    WHEN NEW.sample_json IS NOT NULL AND OLD.sample_json IS NOT NULL AND NEW.sample_revision IS OLD.sample_revision
      AND (OLD.sample_json IS NOT NEW.sample_json OR OLD.usage_final IS NOT NEW.usage_final)
      AND EXISTS(SELECT 1 FROM agent_task_sampling_state WHERE task_id=NEW.task_id) BEGIN
      UPDATE agent_task_sampling_state SET revision=revision+1 WHERE task_id=NEW.task_id;
      UPDATE agent_execution_samples SET sample_revision=(SELECT revision FROM agent_task_sampling_state WHERE task_id=NEW.task_id)
        WHERE task_id=NEW.task_id AND execution_id=NEW.execution_id AND request_id=NEW.request_id;
    END;
    CREATE TRIGGER IF NOT EXISTS agent_task_sample_removed AFTER DELETE ON agent_execution_samples
    WHEN OLD.sample_json IS NOT NULL AND EXISTS(SELECT 1 FROM agent_tasks WHERE id=OLD.task_id)
      AND EXISTS(SELECT 1 FROM agent_task_sampling_state WHERE task_id=OLD.task_id) BEGIN
      UPDATE agent_task_sampling_state SET revision=revision+1 WHERE task_id=OLD.task_id;
      INSERT INTO agent_task_sample_removals SELECT task_id,OLD.execution_id,revision FROM agent_task_sampling_state WHERE task_id=OLD.task_id
        ON CONFLICT(task_id,execution_id) DO UPDATE SET revision=excluded.revision;
    END;`)
}

type UsageNumbers = Partial<Record<keyof AgentTaskUsage, number>>
interface Totals { known: number; incomplete: number; sums: UsageNumbers; counts: UsageNumbers }
type SampleRow = { json: string | null; usageFinal: number; streamCompleted: number }
const emptyTotals = (): Totals => ({ known: 0, incomplete: 0, sums: {}, counts: {} })

const statements = new WeakMap<Database.Database, Map<string, Database.Statement>>()
function sampleStatement(db: Database.Database, sql: string): Database.Statement {
  let connection = statements.get(db)
  if (!connection) { connection = new Map(); statements.set(db, connection) }
  let statement = connection.get(sql)
  if (!statement) { statement = db.prepare(sql); connection.set(sql, statement) }
  return statement
}

function contribute(totals: Totals, sample: AgentTaskSample, usageFinal: boolean, sign: 1 | -1) {
  const u = sample.usage
  const total = u?.totalTokens ?? (u?.inputTokens !== undefined && u.outputTokens !== undefined ? u.inputTokens + u.outputTokens : undefined)
  if (!sample.finished || !usageFinal || total === undefined) totals.incomplete += sign
  if (!u) return
  totals.known += sign
  for (const key of AGENT_TASK_USAGE_KEYS) {
    const amount = key === 'totalTokens' ? total : u[key]
    if (amount === undefined) continue
    const count = (totals.counts[key] ?? 0) + sign
    totals.counts[key] = count
    totals.sums[key] = count ? (totals.sums[key] ?? 0) + sign * amount : 0
  }
}

function publicUsage(totals: Totals) {
  const usage: UsageNumbers = {}
  for (const key of AGENT_TASK_USAGE_KEYS) if (totals.counts[key]) usage[key] = totals.sums[key]
  return { ...(totals.known ? { usage } : {}), usageIncomplete: totals.incomplete > 0 }
}

function rebuildTotals(db: Database.Database, taskId: string, executionId: string): Totals {
  const totals = emptyTotals()
  for (const row of sampleStatement(db, `SELECT request_id AS requestId,sample_json AS json, usage_final AS usageFinal FROM agent_execution_samples
      WHERE task_id=? AND execution_id=? AND sample_json IS NOT NULL ORDER BY sample_position`).iterate(taskId, executionId) as Iterable<SampleRow & { requestId: string }>) {
    contribute(totals, readSample(row.json!, executionId, row.requestId), row.usageFinal === 1, 1)
  }
  return totals
}

function readTotals(db: Database.Database, taskId: string, executionId: string, cached: unknown): Totals {
  if (typeof cached === 'string') {
    try {
      const totals = JSON.parse(cached) as Totals
      if (Number.isSafeInteger(totals.known) && totals.known >= 0 && Number.isSafeInteger(totals.incomplete) && totals.incomplete >= 0
          && AGENT_TASK_USAGE_KEYS.every(key => (totals.sums[key] === undefined && totals.counts[key] === undefined)
            || (Number.isFinite(totals.sums[key]) && totals.sums[key]! >= 0 && Number.isSafeInteger(totals.counts[key]) && totals.counts[key]! >= 0))) return totals
    } catch { /* Reconstruct this derived row from immutable sampling identities. */ }
  }
  return rebuildTotals(db, taskId, executionId)
}

function lastSampleRevision(db: Database.Database, taskId: string, executionId: string) {
  return sampleStatement(db, `SELECT max(coalesce((SELECT MAX(sample_revision) FROM agent_execution_samples WHERE task_id=? AND execution_id=?),-1),
    coalesce((SELECT revision FROM agent_task_sample_removals WHERE task_id=? AND execution_id=?),-1))`)
    .pluck().get(taskId, executionId, taskId, executionId) as number
}

export function readTaskSamples(db: Database.Database, taskId: string): AgentTaskSample[] {
  const rows = sampleStatement(db, `SELECT execution_id AS executionId, request_id AS requestId, sample_json AS json FROM agent_execution_samples
    WHERE task_id=? AND sample_position IS NOT NULL ORDER BY sample_position`).all(taskId) as { executionId: string; requestId: string; json: string }[]
  return rows.map(row => readSample(row.json, row.executionId, row.requestId))
}

export function replaceTaskSamples(db: Database.Database, taskId: string, samples: readonly AgentTaskSample[], revision?: number): void {
  if (revision !== undefined) {
    sampleStatement(db, `INSERT INTO agent_task_sample_removals SELECT task_id,execution_id,? FROM agent_execution_samples
      WHERE task_id=? AND sample_json IS NOT NULL GROUP BY execution_id
      ON CONFLICT(task_id,execution_id) DO UPDATE SET revision=excluded.revision`).run(revision, taskId)
  }
  sampleStatement(db, 'UPDATE agent_execution_samples SET sample_json=NULL, sample_position=NULL, sample_revision=NULL WHERE task_id=? AND sample_position IS NOT NULL').run(taskId)
  sampleStatement(db, 'DELETE FROM agent_task_usage_totals WHERE task_id=?').run(taskId)
  const save = sampleStatement(db, `INSERT INTO agent_execution_samples(task_id,execution_id,request_id,usage_final,stream_completed,sample_json,sample_position,sample_revision)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(task_id,execution_id,request_id) DO UPDATE SET sample_json=excluded.sample_json,sample_position=excluded.sample_position,sample_revision=excluded.sample_revision`)
  samples.forEach((sample, index) => save.run(taskId, sample.executionId, sample.requestId, sample.usage === undefined ? 0 : 1,
    sample.finished ? 1 : 0, JSON.stringify(sample), index, revision ?? null))
}

export function usageOverlays(db: Database.Database, taskId: string, executionIds: readonly string[], baseRevision: number) {
  const overlays = new Map<string, ReturnType<typeof publicUsage>>()
  const rows = sampleStatement(db, `WITH latest AS MATERIALIZED (
    SELECT value AS id,max(coalesce((SELECT MAX(sample_revision) FROM agent_execution_samples WHERE task_id=? AND execution_id=value),-1),
    coalesce((SELECT revision FROM agent_task_sample_removals WHERE task_id=? AND execution_id=value),-1)) AS revision FROM json_each(?))
    SELECT latest.id,t.totals_json AS cached FROM latest LEFT JOIN agent_task_usage_totals t ON
    t.task_id=? AND t.execution_id=latest.id AND t.revision=latest.revision WHERE latest.revision>=?`)
    .all(taskId, taskId, JSON.stringify(executionIds), taskId, baseRevision) as { id: string; cached: string | null }[]
  for (const row of rows) {
    overlays.set(row.id, publicUsage(readTotals(db, taskId, row.id, row.cached)))
  }
  return overlays
}

export function upsertTaskSample(db: Database.Database, taskId: string, executionId: string, observation: AgentTaskSampleObservation,
  now: number, revision: number): boolean {
  const prev = sampleStatement(db, `SELECT sample_json AS json, usage_final AS usageFinal, stream_completed AS streamCompleted
    FROM agent_execution_samples WHERE task_id=? AND execution_id=? AND request_id=?`).get(taskId, executionId, observation.requestId) as SampleRow | undefined
  const old = prev?.json ? readSample(prev.json, executionId, observation.requestId) : undefined
  if (observation.usage !== undefined && !isAgentTaskSample({ executionId, requestId: observation.requestId, kind: observation.kind,
    finished: observation.phase === 'finished', usage: observation.usage })) throw new Error('agent_task_storage_unsupported')
  const reportedUsage = old?.usage && prev?.usageFinal === 1 && observation.usageFinal === false ? undefined : observation.usage
  let usage = reportedUsage ?? old?.usage
  if (reportedUsage && old?.usage) {
    const extra = Object.entries(old.usage).filter(([key]) => !AGENT_TASK_USAGE_KEYS.some(known => known === key)
      && key !== 'inputTokensScope' && key !== 'requestInputTokens')
    if (extra.length) usage = { ...Object.fromEntries(extra), ...reportedUsage }
  }
  const next = { ...old, executionId, requestId: observation.requestId, kind: observation.kind,
    finished: old?.finished === true || observation.phase === 'finished', ...(usage ? { usage } : {}) }
  if (!isAgentTaskSample(next)) throw new Error('agent_task_storage_unsupported')
  const final = prev?.usageFinal === 1 || (observation.usage !== undefined && observation.usageFinal !== false)
  const completed = prev?.streamCompleted === 1 || (observation.usage !== undefined && observation.phase === 'finished')
  const encoded = JSON.stringify(next)
  if (prev?.json === encoded && prev.usageFinal === Number(final) && prev.streamCompleted === Number(completed)) return false
  const cached = sampleStatement(db, 'SELECT totals_json FROM agent_task_usage_totals WHERE task_id=? AND execution_id=? AND revision=?')
    .pluck().get(taskId, executionId, lastSampleRevision(db, taskId, executionId))
  let totals = readTotals(db, taskId, executionId, cached)
  const numericChangeIsExact = AGENT_TASK_USAGE_KEYS.every(key => Number.isSafeInteger(totals.sums[key] ?? 0)
    && Number.isSafeInteger(old?.usage?.[key] ?? 0) && Number.isSafeInteger(next.usage?.[key] ?? 0))
  if (old) contribute(totals, old, prev!.usageFinal === 1, -1)
  contribute(totals, next, final, 1)
  sampleStatement(db, `INSERT INTO agent_execution_samples(task_id,execution_id,request_id,usage_final,stream_completed,sample_json,sample_revision,sample_position)
    VALUES(?,?,?,?,?,?,?,(SELECT coalesce(MAX(sample_position)+1,0) FROM agent_execution_samples WHERE task_id=?))
    ON CONFLICT(task_id,execution_id,request_id) DO UPDATE SET sample_json=excluded.sample_json,usage_final=excluded.usage_final,
    stream_completed=excluded.stream_completed,sample_revision=excluded.sample_revision,sample_position=coalesce(agent_execution_samples.sample_position,excluded.sample_position)`)
    .run(taskId, executionId, observation.requestId, Number(final), Number(completed), encoded, revision, taskId)
  // Legacy finite non-integer counts must retain the original summation order on replacement.
  if (!numericChangeIsExact || AGENT_TASK_USAGE_KEYS.some(key => !Number.isSafeInteger(totals.sums[key] ?? 0))) {
    totals = rebuildTotals(db, taskId, executionId)
    if (!isAgentTaskUsage(publicUsage(totals).usage ?? {})) throw new Error('agent_task_storage_unsupported')
  }
  sampleStatement(db, `INSERT INTO agent_task_usage_totals(task_id,execution_id,revision,totals_json) VALUES(?,?,?,?)
    ON CONFLICT(task_id,execution_id) DO UPDATE SET revision=excluded.revision, totals_json=excluded.totals_json`)
    .run(taskId, executionId, revision, JSON.stringify(totals))
  sampleStatement(db, 'UPDATE agent_task_sampling_state SET revision=?,updated_at=? WHERE task_id=?').run(revision, now, taskId)
  return true
}
function readSample(json: string, executionId: string, requestId: string): AgentTaskSample {
  const sample: unknown = JSON.parse(json)
  if (!isAgentTaskSample(sample) || sample.executionId !== executionId || sample.requestId !== requestId) throw new Error('agent_task_sample_storage_invalid')
  return sample
}
