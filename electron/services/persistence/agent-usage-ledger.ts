// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type {
  AgentUsageReadInput, UsageEvidence, UsageKind, UsageMode, UsageSurface, UsageTrigger, UsageRouteStep, UsageOutput,
} from '@shared/agents/agentUsage'
import { normalizeReasoningTierChange, type ProviderMessageMetadata, type ProviderTokenUsageMetadata } from '@shared/providers/messageMetadata'
import { legacyUsageReader, legacyUsageSources, type LegacyUsageSource } from './agent-usage-legacy'
import { registerPendingUsageImport } from './database/session-history-usage-import'
import { predictionEventBits, type PredictionUsageEvent } from '@shared/agents/agentUsage'
import { normalizeCacheWritesByTtl } from '@shared/providers/cacheUsage'
import type { PredictionInputEstimate, PredictionLedgerRow } from '@shared/agents/predictionPolicy'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'

/** A host observation, never a plugin-supplied record or a copy of a model response. */
export interface AgentUsageFact {
  id: string
  workspacePath?: string | null
  sessionId?: string
  rootRunId: string
  runId: string
  parentRunId?: string
  startedAt: number
  finishedAt?: number
  status: string
  executor: UsageSurface
  origin: UsageSurface
  trigger: UsageTrigger
  kind: UsageKind
  mode: UsageMode
  evidence: UsageEvidence
  packageId?: string
  installationId?: string
  providerInstallationId?: string
  adapterId?: string
  taskId?: string
  stepId?: string
  capability?: string
  output?: UsageOutput
  appId?: string
  operation?: string
  routineKey?: string
  provider?: string
  model?: string
  providerRequestId?: string
  providerCredits?: number
  retry?: boolean
  routeTrace?: UsageRouteStep[]
  usage?: ProviderTokenUsageMetadata
  /** Only the host operation can receive presentation events. Attempts carry estimates separately. */
  predictionKey?: string
  predictionEstimate?: PredictionInputEstimate
  estimatedInputTokens?: number
  reservedTokens?: number
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('base64url')
}

// Only numeric estimates belonging to the operation survive. Never persist
// prompts, candidate text, drafts, identities or the serialized request.
function predictionNumbers(raw: unknown): PredictionInputEstimate | undefined {
  if (!raw || typeof raw !== 'object') return
  const value = raw as Record<string, unknown>
  const { basis } = value
  if (basis !== 'verified' && basis !== 'session' && basis !== 'compact') return
  const count = (key: string) => {
    const n = value[key]
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  const input = count('input'), added = count('added'), reusable = count('reusable')
  if (input === undefined || added === undefined || added > input ||
    basis === 'verified' && (reusable === undefined || reusable + added !== input)) return
  return { input, added, basis, ...(basis === 'verified' && { reusable }),
    reply: count('reply') ?? 0, instruction: count('instruction') ?? 0, profile: count('profile') ?? 0,
    rules: count('rules') ?? 0, reference: count('reference') ?? 0, draft: count('draft') ?? 0 }
}

export function readConversationRequests(db: Database.Database, sessionId: string, requestId?: string): PredictionLedgerRow[] {
  const key = requestId && hash(JSON.stringify([null, requestId]))
  const rows = db.prepare(`SELECT m.id, m.startedAt, m.model, m.kind, m.inputTokens, m.outputTokens,
    m.cacheReadInputTokens, m.cacheCreationInputTokens, m.cacheMeasuredInputTokens, op.predictionKey, op.diagnostics
    FROM agent_usage_facts m LEFT JOIN agent_usage_facts op ON m.kind='inference' AND op.kind='operation'
      AND op.sessionId=m.sessionId AND op.runId=m.runId AND op.operation=m.operation
    WHERE m.sessionId=? AND m.evidence='observed' AND m.requests>0 AND m.origin='chat'
      AND (m.kind='answer' OR (m.kind='inference' AND m.operation IN ('prediction_manual','prediction_auto')))
    ORDER BY m.startedAt DESC, m.rowid DESC`).all(sessionId) as StoredAgentUsageFact[]
  return rows.map(row => {
    let estimate: PredictionInputEstimate | undefined
    if (row.diagnostics) {
      try { estimate = predictionNumbers(JSON.parse(row.diagnostics)) } catch { /* legacy diagnostics */ }
    }
    return { id: row.id, at: row.startedAt, model: row.model, kind: row.kind === 'answer' ? 'answer' : 'prediction',
      input: row.inputTokens, read: row.cacheMeasuredInputTokens === null ? row.cacheReadInputTokens : null,
      write: row.cacheCreationInputTokens, output: row.outputTokens, estimate, selected: !!key && key === row.predictionKey }
  })
}

/** A cleared ledger or an unobserved attempt is unknown, never a zero-cost receipt. */
export function readManualSummaryAttempts(db: Database.Database, sessionId: string, turnId: string) {
  const value = db.prepare(`SELECT SUM(requests) FROM agent_usage_facts
    WHERE sessionId=? AND runId=? AND operation='manual_compaction' AND kind='summary' AND evidence='observed'`)
    .pluck().get(sessionId, hash(JSON.stringify([sessionId, turnId])))
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function workspaceKey(value: string | undefined | null) {
  if (value == null) return value === null ? 'unbound' : 'unknown'
  const normalized = path.resolve(value).replace(/[\\/]+$/u, '')
  return hash(process.platform === 'win32' ? normalized.toLowerCase() : normalized)
}

function token(value?: number) {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** Only sessionId is reversible. The FK detaches it on deletion, including bulk and GC paths. */
function deidentify(fact: AgentUsageFact, requests = 1) {
  const u = fact.usage
  return {
    id: hash(JSON.stringify([fact.evidence, fact.id])),
    workspace: workspaceKey(fact.workspacePath),
    sessionId: fact.sessionId ?? null,
    sessionKey: fact.sessionId ? hash(fact.sessionId) : null,
    rootRunId: hash(fact.rootRunId),
    runId: hash(fact.runId),
    parentRunId: fact.parentRunId ? hash(fact.parentRunId) : null,
    startedAt: fact.startedAt,
    finishedAt: fact.finishedAt ?? null,
    status: fact.status,
    executor: fact.executor,
    origin: fact.origin,
    trigger: fact.trigger,
    kind: fact.kind,
    mode: fact.mode,
    evidence: fact.evidence,
    packageId: fact.packageId ?? null,
    installationId: fact.installationId ?? null,
    providerInstallationId: fact.providerInstallationId ?? null,
    adapterId: fact.adapterId ?? null,
    taskId: fact.taskId ?? null,
    stepId: fact.stepId ?? null,
    capability: fact.capability ?? null,
    outputItems: token(fact.output?.items),
    durationMs: token(fact.output?.durationMs),
    characters: token(fact.output?.characters),
    pages: token(fact.output?.pages),
    appId: fact.appId ?? null,
    operation: fact.operation ?? null,
    routineKey: fact.routineKey ?? null,
    provider: fact.provider ?? null,
    model: fact.model ?? null,
    providerRequestId: fact.providerRequestId ? hash(fact.providerRequestId) : null,
    providerCredits: token(fact.providerCredits),
    retry: fact.retry ? 1 : 0,
    routeTrace: fact.routeTrace ? JSON.stringify(fact.routeTrace.map(({ provider, model, attempts, reason, retryAt }) =>
      ({ provider, model, attempts, reason, retryAt }))) : null,
    diagnostics: fact.kind === 'operation' && fact.predictionEstimate
      ? JSON.stringify(predictionNumbers(fact.predictionEstimate)) ?? null : null,
    requests: fact.kind === 'operation' ? 0 : requests,
    inputTokens: token(u?.inputTokens),
    outputTokens: token(u?.outputTokens),
    cacheReadInputTokens: token(u?.cacheReadInputTokens),
    cacheMeasuredInputTokens: token(u?.cacheMeasuredInputTokens),
    cacheWriteTokensByTtl: u?.cacheWriteTokensByTtl ? JSON.stringify(normalizeCacheWritesByTtl(u.cacheWriteTokensByTtl)) ?? null : null,
    cacheCreationInputTokens: token(u?.cacheCreationInputTokens ?? u?.cacheWriteInputTokens),
    reasoningTokens: token(u?.reasoningTokens),
    predictionKey: fact.predictionKey ? hash(fact.predictionKey) : null,
    predictionEvents: 0,
    estimatedInputTokens: token(fact.estimatedInputTokens),
    reservedTokens: token(fact.reservedTokens),
  }
}
export type StoredAgentUsageFact = ReturnType<typeof deidentify>

export function usageCohort(row: StoredAgentUsageFact) {
  return hash(JSON.stringify([row.workspace, row.sessionKey, row.provider, row.model, row.kind, row.executor,
    row.operation, row.packageId, row.installationId, row.routineKey, row.mode, ...(row.taskId ? [row.taskId] : [])]))
}

export function usageRoutineKey(installation: string, id: string) {
  return hash(JSON.stringify([installation, id]))
}

/** Only host-issued run IDs can link task history to its anonymized usage samples. */
export function backgroundUsageFacts(db: Database.Database, rootRunId: string, installationId: string, taskId: string) {
  if (!db.open || !db.prepare("SELECT 1 FROM pragma_table_info('agent_usage_facts') WHERE name='taskId'").get()) return []
  return db.prepare(`SELECT * FROM agent_usage_facts WHERE rootRunId=? AND installationId=? AND taskId=?
    AND operation='plugin_task' AND executor='plugin' AND evidence='observed' AND requests>0 ORDER BY startedAt,rowid`)
    .all(hash(rootRunId), installationId, taskId) as StoredAgentUsageFact[]
}

export function dreamUsageFacts(db: Database.Database, rootRunId: string, installationId: string) {
  if (!db.open || !db.prepare("SELECT 1 FROM pragma_table_info('agent_usage_facts') WHERE name='rootRunId'").get()) return []
  return db.prepare(`SELECT * FROM agent_usage_facts WHERE rootRunId=? AND installationId=?
    AND operation='dream' AND executor='secretary' AND evidence='observed' AND requests>0 ORDER BY startedAt,rowid`)
    .all(hash(rootRunId), installationId) as StoredAgentUsageFact[]
}

const createTables = `
  CREATE TABLE IF NOT EXISTS agent_usage_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1), generation INTEGER NOT NULL, imported INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO agent_usage_state VALUES (1, 0, 0);
  CREATE TABLE IF NOT EXISTS agent_usage_pending (
    sessionKey TEXT PRIMARY KEY, sessionId TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    workspace TEXT NOT NULL, executor TEXT NOT NULL, trigger TEXT NOT NULL, mode TEXT NOT NULL,
    packageId TEXT, installationId TEXT, rollouts TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pending_usage_session ON agent_usage_pending(sessionId);
  CREATE TABLE IF NOT EXISTS agent_usage_facts (
    id TEXT PRIMARY KEY, workspace TEXT NOT NULL,
    sessionId TEXT REFERENCES sessions(id) ON DELETE SET NULL, sessionKey TEXT,
    rootRunId TEXT NOT NULL, runId TEXT NOT NULL, parentRunId TEXT, startedAt INTEGER NOT NULL,
    finishedAt INTEGER, status TEXT NOT NULL, executor TEXT NOT NULL, origin TEXT NOT NULL,
    trigger TEXT NOT NULL, kind TEXT NOT NULL, mode TEXT NOT NULL, evidence TEXT NOT NULL,
    packageId TEXT, installationId TEXT, appId TEXT, operation TEXT, routineKey TEXT, provider TEXT, model TEXT,
    providerInstallationId TEXT, adapterId TEXT, taskId TEXT, stepId TEXT, capability TEXT, outputItems INTEGER, durationMs INTEGER, characters INTEGER, pages INTEGER,
    providerRequestId TEXT, providerCredits INTEGER, retry INTEGER NOT NULL, requests INTEGER NOT NULL,
    inputTokens INTEGER, outputTokens INTEGER, cacheReadInputTokens INTEGER,
    cacheMeasuredInputTokens INTEGER, cacheWriteTokensByTtl TEXT,
    cacheCreationInputTokens INTEGER, reasoningTokens INTEGER, routeTrace TEXT, diagnostics TEXT,
    predictionKey TEXT, predictionEvents INTEGER, estimatedInputTokens INTEGER, reservedTokens INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_usage_session ON agent_usage_facts(sessionId);
  CREATE INDEX IF NOT EXISTS idx_usage_started ON agent_usage_facts(startedAt);
  CREATE INDEX IF NOT EXISTS idx_usage_workspace ON agent_usage_facts(workspace, startedAt);
  CREATE INDEX IF NOT EXISTS idx_usage_root ON agent_usage_facts(rootRunId, startedAt);
  CREATE INDEX IF NOT EXISTS idx_usage_run ON agent_usage_facts(runId, startedAt);
  CREATE INDEX IF NOT EXISTS idx_usage_executor ON agent_usage_facts(executor, startedAt);
  CREATE INDEX IF NOT EXISTS idx_usage_provider ON agent_usage_facts(provider, startedAt);
  CREATE INDEX IF NOT EXISTS idx_usage_package ON agent_usage_facts(packageId, startedAt);
  CREATE TABLE IF NOT EXISTS agent_usage_rules (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, policy TEXT NOT NULL, muted INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0, resetAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS agent_usage_incidents (
    id TEXT PRIMARY KEY, ruleId TEXT NOT NULL, revision INTEGER NOT NULL, policy TEXT NOT NULL,
    openedAt INTEGER NOT NULL, endedAt INTEGER, sentAt INTEGER, delivery TEXT NOT NULL,
    observation TEXT NOT NULL, latest TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_incident_rule ON agent_usage_incidents(ruleId, endedAt);
  CREATE INDEX IF NOT EXISTS idx_usage_operation ON agent_usage_facts(operation, startedAt);
`

const writers = new WeakMap<Database.Database, Database.Statement>()
function writer(db: Database.Database) {
  const cached = writers.get(db)
  if (cached) return cached
  const insert = db.prepare(`
    INSERT INTO agent_usage_facts (
      id, workspace, sessionId, sessionKey, rootRunId, runId, parentRunId, startedAt, finishedAt,
      status, executor, origin, trigger, kind, mode, evidence, packageId, installationId, appId,
      operation, routineKey, provider, model, providerRequestId, retry, requests, inputTokens, outputTokens,
      cacheReadInputTokens, cacheCreationInputTokens, reasoningTokens, routeTrace,
      cacheMeasuredInputTokens, cacheWriteTokensByTtl,
      providerInstallationId, adapterId, taskId, stepId, capability, outputItems, durationMs, characters, pages,
      predictionKey, estimatedInputTokens, reservedTokens, diagnostics, providerCredits
    ) SELECT @id, @workspace, (SELECT id FROM sessions WHERE id=@sessionId), @sessionKey,
      coalesce((SELECT rootRunId FROM agent_usage_facts WHERE runId=@parentRunId ORDER BY startedAt LIMIT 1), @rootRunId),
      @runId, @parentRunId, @startedAt, @finishedAt, @status, @executor,
      coalesce((SELECT origin FROM agent_usage_facts WHERE runId=@parentRunId ORDER BY startedAt LIMIT 1), @origin),
      @trigger, @kind, @mode, @evidence, @packageId, @installationId, @appId, @operation, @routineKey,
      @provider, @model, @providerRequestId, @retry, @requests, @inputTokens, @outputTokens,
      @cacheReadInputTokens, @cacheCreationInputTokens, @reasoningTokens, @routeTrace,
      @cacheMeasuredInputTokens, @cacheWriteTokensByTtl,
      @providerInstallationId, @adapterId, @taskId, @stepId, @capability, @outputItems, @durationMs, @characters, @pages,
      @predictionKey, @estimatedInputTokens, @reservedTokens, @diagnostics, @providerCredits
    FROM agent_usage_state WHERE singleton=1 AND generation=@generation
    ON CONFLICT(id) DO UPDATE SET
      rootRunId=CASE WHEN evidence='legacy' THEN excluded.rootRunId ELSE rootRunId END,
      runId=CASE WHEN evidence='legacy' THEN excluded.runId ELSE runId END,
      startedAt=CASE WHEN evidence='legacy' THEN excluded.startedAt ELSE startedAt END,
      finishedAt=coalesce(excluded.finishedAt,finishedAt), status=excluded.status,
      provider=coalesce(excluded.provider,provider), model=coalesce(excluded.model,model),
      providerRequestId=coalesce(excluded.providerRequestId,providerRequestId),
      providerCredits=coalesce(excluded.providerCredits,providerCredits),
      retry=max(excluded.retry,retry), requests=excluded.requests,
      diagnostics=coalesce(excluded.diagnostics,diagnostics),
      inputTokens=excluded.inputTokens,
      outputTokens=excluded.outputTokens,
      cacheReadInputTokens=excluded.cacheReadInputTokens,
      cacheMeasuredInputTokens=excluded.cacheMeasuredInputTokens,
      cacheWriteTokensByTtl=excluded.cacheWriteTokensByTtl,
      cacheCreationInputTokens=excluded.cacheCreationInputTokens,
      outputItems=coalesce(excluded.outputItems,outputItems), durationMs=coalesce(excluded.durationMs,durationMs),
      characters=coalesce(excluded.characters,characters), pages=coalesce(excluded.pages,pages),
      reasoningTokens=excluded.reasoningTokens, routeTrace=excluded.routeTrace
    WHERE finishedAt IS NULL OR excluded.finishedAt >= finishedAt`)
  writers.set(db, insert)
  return insert
}

function importedFacts(read: ReturnType<typeof legacyUsageReader>, source: LegacyUsageSource) {
  const records = new Map<string, StoredAgentUsageFact>()
  for (const fact of read(source)) {
    const row = deidentify(fact, fact.requests)
    row.workspace = source.workspace
    row.sessionKey = source.sessionKey
    records.set(row.id, row)
  }
  return records.values()
}

function importSession(db: Database.Database, read: ReturnType<typeof legacyUsageReader>, source: LegacyUsageSource) {
  const insert = writer(db)
  for (const row of importedFacts(read, source)) insert.run({ ...row, generation: 0 })
}

/**
 * Mutable legacy projections are consumed in the cutover transaction. Rollout prefixes are
 * immutable, so import those one session per event-loop turn. Commit the cursor together with
 * each session. An interrupted upgrade resumes without ever inspecting post-cutover snapshots.
 */
export function ensureAgentUsageLedger(db: Database.Database): void {
  db.transaction(() => {
    db.exec(createTables)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('agent_usage_facts') WHERE name='routeTrace'").get()) {
      db.exec('ALTER TABLE agent_usage_facts ADD COLUMN routeTrace TEXT')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('agent_usage_facts') WHERE name='diagnostics'").get()) {
      db.exec('ALTER TABLE agent_usage_facts ADD COLUMN diagnostics TEXT')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('agent_usage_facts') WHERE name='routineKey'").get()) {
      db.exec('ALTER TABLE agent_usage_facts ADD COLUMN routineKey TEXT')
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_usage_routine ON agent_usage_facts(routineKey, startedAt) WHERE routineKey IS NOT NULL')
    const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('agent_usage_facts')").pluck().all())
    for (const [name, type] of Object.entries({
      cacheMeasuredInputTokens: 'INTEGER', cacheWriteTokensByTtl: 'TEXT', providerCredits: 'INTEGER',
      predictionKey: 'TEXT', predictionEvents: 'INTEGER', estimatedInputTokens: 'INTEGER', reservedTokens: 'INTEGER',
      providerInstallationId: 'TEXT', adapterId: 'TEXT', taskId: 'TEXT', stepId: 'TEXT', capability: 'TEXT', outputItems: 'INTEGER', durationMs: 'INTEGER', characters: 'INTEGER', pages: 'INTEGER',
    })) {
      if (!columns.has(name)) db.exec(`ALTER TABLE agent_usage_facts ADD COLUMN ${name} ${type}`)
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_usage_plugin_task ON agent_usage_facts(installationId, taskId, startedAt) WHERE taskId IS NOT NULL')
    db.exec('CREATE INDEX IF NOT EXISTS idx_usage_prediction ON agent_usage_facts(predictionKey) WHERE predictionKey IS NOT NULL')
    if (db.prepare('SELECT imported FROM agent_usage_state WHERE singleton=1').pluck().get()) return
    const enqueue = db.prepare(`INSERT INTO agent_usage_pending
      (sessionKey, sessionId, workspace, executor, trigger, mode, packageId, installationId, rollouts)
      VALUES (@sessionKey, @sessionId, @workspace, @executor, @trigger, @mode, @packageId, @installationId, @rollouts)`)
    const read = legacyUsageReader(db, true)
    for (const source of legacyUsageSources(db, hash, workspaceKey)) {
      if (source.rollouts === '[]') importSession(db, read, source)
      else enqueue.run(source)
    }
    db.exec('UPDATE agent_usage_state SET imported=1 WHERE singleton=1')
  }).immediate()

  const next = db.prepare('SELECT * FROM agent_usage_pending LIMIT 1')
  if (!next.get()) return
  const read = legacyUsageReader(db, true)
  const remove = db.prepare('DELETE FROM agent_usage_pending WHERE sessionKey=?')
  const finish = (source: LegacyUsageSource) => {
    importSession(db, read, source)
    remove.run(source.sessionKey)
  }
  const step = db.transaction(() => {
    const source = next.get() as LegacyUsageSource | undefined
    if (!source) return false
    finish(source)
    return true
  })
  const unregister = registerPendingUsageImport(db, sessionId => {
    // Before pruning or deleting a session, consume that session's frozen source.
    // GC can also remove unreachable prefixes from sessions deleted before this upgrade.
    const pending = sessionId === undefined
      ? db.prepare('SELECT * FROM agent_usage_pending WHERE sessionId IS NULL').all()
      : db.prepare('SELECT * FROM agent_usage_pending WHERE sessionId=?').all(sessionId)
    for (const row of pending) finish(row as LegacyUsageSource)
  })
  const resume = () => {
    try {
      if (db.open && step.immediate()) setImmediate(resume)
      else unregister()
    } catch (error) {
      // Keep the frozen queue readable and retry it on the next open.
      console.warn('[AgentUsage] Background import paused:', error instanceof Error ? error.name : 'unknown')
    }
  }
  setImmediate(resume)
}

/** Capture at request start. A clear blocks late starts, usage snapshots and completions atomically. */
export function agentUsageGeneration(db: Database.Database): number {
  return db.prepare('SELECT generation FROM agent_usage_state WHERE singleton=1').pluck().get() as number
}

export function writeAgentUsageFact(db: Database.Database, generation: number, fact: AgentUsageFact): boolean {
  const row = deidentify(fact)
  const changed = writer(db).run({ ...row, generation }).changes === 1
  if (changed && fact.evidence === 'observed') {
    if (row.requests && fact.status === 'running') {
      const active = live.get(db) ?? new Set<string>()
      // Subsequent cumulative snapshots are intentionally unmeasured until
      // settlement. Updating the same stream cannot change a rule yet.
      if (active.has(row.id)) return changed
      active.add(row.id)
      live.set(db, active)
    } else live.get(db)?.delete(row.id)
    publish(db)
  }
  return changed
}

/** A terminal provider receipt is a single request even after retries of the
 * download or local delivery. Only the host's opaque job key joins updates. */
type MediaUsageReceipt = {
  id: string; sessionId: string; turnId: string; model: string; acceptedAt: number
  status: 'completed' | 'failed' | 'cancelled'
}
export function recordModel3dUsage(db: Database.Database, generation: number, receipt: MediaUsageReceipt & { credits?: number }) {
  return recordMediaUsage(db, generation, receipt, 'generate_3d', {
    capability: 'model3d.generate', provider: 'tencent_hunyuan', providerCredits: receipt.credits,
  })
}

export function recordAudioUsage(db: Database.Database, generation: number, receipt: MediaUsageReceipt & { provider: string; durationMs?: number }) {
  return recordMediaUsage(db, generation, receipt, 'generate_audio', {
    capability: 'audio.generate', provider: receipt.provider,
    output: { items: receipt.status === 'completed' ? 1 : 0, durationMs: receipt.durationMs },
  })
}

function recordMediaUsage(db: Database.Database, generation: number, receipt: MediaUsageReceipt, tool: string,
  details: Pick<AgentUsageFact, 'capability' | 'provider' | 'output' | 'providerCredits'>) {
  try {
    const raw: unknown = db.prepare('SELECT metadata FROM sessions WHERE id=?').pluck().get(receipt.sessionId)
    if (raw === undefined) return
    const meta: unknown = typeof raw === 'string' ? JSON.parse(raw) : null
    const nav = projectSessionIndexNavigationFields(meta && typeof meta === 'object' && !Array.isArray(meta)
      ? meta as Record<string, unknown> : null)
    if (nav.sessionKind === 'ephemeral' || nav.sessionKind === 'local_temporary') return
    const parentRunId = JSON.stringify([receipt.sessionId, receipt.turnId])
    const parent = db.prepare(`SELECT executor, origin, trigger, mode, packageId, installationId, appId
      FROM agent_usage_facts WHERE runId=? AND sessionId=? AND kind='answer' AND evidence='observed' LIMIT 1`)
      .get(hash(parentRunId), receipt.sessionId) as Pick<AgentUsageFact, 'executor' | 'origin' | 'trigger'
        | 'mode' | 'packageId' | 'installationId' | 'appId'> | undefined
    const runId = JSON.stringify([tool, receipt.id])
    return writeAgentUsageFact(db, generation, {
      id: runId, runId, parentRunId, rootRunId: parentRunId, sessionId: receipt.sessionId,
      workspacePath: nav.workspacePath ?? null,
      executor: 'chat', origin: 'chat', trigger: 'unknown', mode: 'unknown', ...parent,
      kind: 'modality', ...details, model: receipt.model,
      startedAt: receipt.acceptedAt, finishedAt: Date.now(), status: receipt.status, evidence: 'observed',
    })
  } catch {
    // A damaged or unavailable accounting store must not interrupt file delivery.
    return false
  }
}

// A past "running" row is not proof of a live request after restart.
const live = new WeakMap<Database.Database, Set<string>>()
export function liveUsageIds(db: Database.Database): ReadonlySet<string> {
  return live.get(db) ?? new Set()
}

const listeners = new Set<(db: Database.Database) => void>()
export function watchAgentUsage(listener: (db: Database.Database) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Idempotent observations, including partial acceptance followed by full acceptance. No user text or IDs are stored. */
export function markPredictionEvent(db: Database.Database, key: string, event: PredictionUsageEvent) {
  const bit = predictionEventBits[event]
  const result = db.prepare(`UPDATE agent_usage_facts SET predictionEvents=coalesce(predictionEvents,0) | @bit
    WHERE rowid=(SELECT rowid FROM agent_usage_facts WHERE predictionKey=@key ORDER BY rowid DESC LIMIT 1)
      AND status='generated' AND (coalesce(predictionEvents,0) & @bit)=0`).run({ bit, key: hash(key) })
  if (result.changes) publish(db)
}
function publish(db: Database.Database) {
  for (const listener of listeners) {
    try { listener(db) } catch { /* A notification failure must not interrupt accounting. */ }
  }
}

/** Legacy chat receipts store comma-separated flags. Prediction rows have a separate JSON format. */
export function chatUsageDiagnostics(raw: string) {
  if (raw.startsWith('{')) {
    try {
      const data: unknown = JSON.parse(raw)
      if (data && typeof data === 'object' && 'flags' in data && typeof data.flags === 'string' && 'reasoningTierChange' in data) {
        const reasoningTierChange = normalizeReasoningTierChange(data.reasoningTierChange)
        if (reasoningTierChange) return { flags: data.flags, reasoningTierChange }
      }
    } catch { /* Leave unrecognized records untouched. */ }
  }
  return { flags: raw, reasoningTierChange: undefined }
}

/** Join the dispatcher's local comparison only by exact host request and run identity. */
export function annotateUsage(db: Database.Database, runId: string, metadata: ProviderMessageMetadata) {
  const evidence = metadata.providerCacheAttribution, usage = metadata.providerUsage
  const id = usage?.providerRequestId
  if (!evidence || !id) return
  const flags = [
    evidence.previousWireRequestObserved === false && 'first',
    evidence.firstDifferentSection === 'tools' && 'tools',
    (evidence.firstDifferentSection === 'system' || evidence.changedSystemPromptBlockIds?.length) && 'system',
    evidence.messagePrefixStatus === 'rewritten' && 'rewritten',
    evidence.wireOptionsChanged && 'options',
    evidence.promptCacheKeyChanged && 'key',
    usage.afterCompaction && 'compaction',
  ].filter(Boolean).join(',')
  const reasoningTierChange = normalizeReasoningTierChange(evidence.reasoningTierChange)
  const diagnostics = reasoningTierChange ? JSON.stringify({ flags, reasoningTierChange }) : flags
  // A credential retry has its own fact but reuses the Core request ID. The
  // current receipt belongs to the last submission, never all earlier attempts.
  if (diagnostics) db.prepare(`UPDATE agent_usage_facts SET diagnostics=? WHERE rowid=(
    SELECT rowid FROM agent_usage_facts WHERE runId=? AND providerRequestId=? AND evidence='observed'
    ORDER BY rowid DESC LIMIT 1)`)
    .run(diagnostics, hash(runId), hash(id))
}

export function clearAgentUsageInDatabase(db: Database.Database): void {
  db.transaction(() => {
    db.exec(createTables)
    db.exec(`UPDATE agent_usage_state SET generation=generation+1, imported=1 WHERE singleton=1;
      DELETE FROM agent_usage_pending; DELETE FROM agent_usage_facts; DELETE FROM agent_usage_incidents`)
    db.prepare("UPDATE agent_usage_rules SET resetAt=? WHERE json_valid(policy) AND json_extract(policy,'$.indicator')='balance'").run(Date.now() + 1)
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='secretary_follow_events'").get()) {
      db.exec("DELETE FROM secretary_follow_events WHERE json_valid(data) AND json_extract(data,'$.source')='usage'")
    }
  }).immediate()
  live.delete(db)
  publish(db)
}

/** Read-only compatibility for older unopened stores. Once migrated, never consult messages again. */
export function* usageFactsInRange(db: Database.Database, input: AgentUsageReadInput, since: number, until: number) {
  const workspace = input.workspacePath ? workspaceKey(input.workspacePath) : input.workspace
  const ready = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_usage_state'").get()
  const pending = input.evidence === 'observed' ? [] : ready ? db.prepare('SELECT * FROM agent_usage_pending').all() as LegacyUsageSource[]
    : legacyUsageSources(db, hash, workspaceKey)
  if (pending.length) {
    const read = legacyUsageReader(db, Boolean(ready))
    for (const source of pending) {
      if (input.routineKey || input.taskId || workspace && source.workspace !== workspace) continue
      for (const fact of importedFacts(read, source)) {
        if (fact.startedAt >= since && fact.startedAt < until && (!input.rootRunId || fact.rootRunId === input.rootRunId)) yield fact
      }
    }
  }
  if (!ready) return

  const where = ['startedAt>=?', 'startedAt<?']
  const params: (number | string)[] = [since, until]
  if (workspace) { where.push('workspace=?'); params.push(workspace) }
  if (input.rootRunId) { where.push('rootRunId=?'); params.push(input.rootRunId) }
  if (input.routineKey) { where.push('routineKey=?'); params.push(input.routineKey) }
  for (const column of ['executor', 'origin', 'packageId', 'installationId', 'taskId', 'appId', 'operation', 'provider', 'kind', 'trigger', 'mode', 'evidence'] as const) {
    const value = input[column]
    if (value) { where.push(column + '=?'); params.push(value) }
  }
  const select = db.prepare(`SELECT * FROM agent_usage_facts WHERE ${where.join(' AND ')}`)
  yield* select.iterate(...params) as Iterable<StoredAgentUsageFact>
}
