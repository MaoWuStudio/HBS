// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import { normalizeProviderUsageMetadata } from '@shared/providers/messageMetadata'
import type { AgentUsageFact } from './agent-usage-ledger'
import type { DbMessage } from './database/app-database'
import { projectHarnessCoreMessagesForRenderer } from './database/harness-core-message-renderer-projection'
import { HBS_HARNESS_CORE_MESSAGE_METADATA_KEY } from './database/hbs-harness-message-codec'
import { HBS_HARNESS_CORE_TURNS_TABLE } from './database/hbs-harness-storage-schema'
import { SESSION_HISTORY_ENTRIES_TABLE, SESSION_HISTORY_ROLLOUTS_TABLE } from './database/session-history-lineage-schema'

export function usageSessionMetadata(text: string | null | undefined): Record<string, unknown> | null {
  if (!text) return null
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch { return null }
}

function identifier(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function legacySource(text: string | null) {
  const metadata = usageSessionMetadata(text)
  const { sessionKind, workspacePath } = projectSessionIndexNavigationFields(metadata)
  if (sessionKind === 'ephemeral' || sessionKind === 'local_temporary') return
  const profile = metadata?.sessionProfile
  const secretary = profile === 'secretary-chief' || profile === 'secretary-topic' || profile === 'secretary-specialist'
  const plugin = profile === 'extension-agent'
  const routine = secretary && Boolean(identifier(metadata?.secretaryRoutineId))
  return {
    executor: secretary ? 'secretary' : plugin ? 'plugin' : metadata?.[AGENT_TASK_METADATA_KEY] ? 'agent'
      : metadata && !profile && sessionKind === 'conversation' ? 'chat' : 'unknown',
    packageId: secretary ? 'hbs.secretary' : plugin ? identifier(metadata?.extensionPackageId) : undefined,
    installationId: plugin ? identifier(metadata?.extensionInstallationId) : undefined,
    workspacePath: workspacePath ?? (metadata?.workspaceContext === 'disabled' ? null : undefined),
    trigger: routine ? 'routine' : 'unknown',
    mode: secretary && metadata?.secretaryBackground === true ? 'background' : 'unknown',
  } as const
}

type LegacyFact = AgentUsageFact & { requests?: number }

export interface LegacyUsageSource {
  sessionKey: string
  sessionId: string | null
  executor: AgentUsageFact['executor']
  trigger: AgentUsageFact['trigger']
  mode: AgentUsageFact['mode']
  packageId: string | null
  installationId: string | null
  workspace: string
  rollouts: string
}

/** Freeze attribution and each immutable prefix, never a conversation body or workspace path. */
export function legacyUsageSources(
  db: Database.Database,
  hash: (value: string) => string,
  workspaceKey: (value: string | null | undefined) => string,
): LegacyUsageSource[] {
  const sessions = db.prepare(`
    WITH owners AS (
      SELECT id, metadata, id AS link FROM sessions
      UNION ALL
      SELECT DISTINCT session_id, NULL, NULL FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} r
      WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE r.session_id=s.id)
    )
    SELECT owners.*, (SELECT json_group_array(json_object('id', r.rollout_id, 'last',
      (SELECT max(entry_ordinal) FROM ${SESSION_HISTORY_ENTRIES_TABLE} e WHERE e.rollout_id=r.rollout_id)))
      FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} r WHERE r.session_id=owners.id) AS rollouts FROM owners`)
  const sources: LegacyUsageSource[] = []
  for (const row of sessions.iterate() as Iterable<{ id: string; metadata: string | null; link: string | null; rollouts: string }>) {
    const source = legacySource(row.metadata)
    if (!source) continue
    sources.push({
      sessionKey: hash(row.id), sessionId: row.link, workspace: workspaceKey(source.workspacePath),
      executor: source.executor, mode: source.mode, trigger: source.trigger, packageId: source.packageId ?? null,
      installationId: source.installationId ?? null, rollouts: row.rollouts,
    })
  }
  return sources
}

/** The worker may read pending prefixes. A shared branch projection never re-adds its ancestors. */
export function legacyUsageReader(database: Database.Database, allowMissingTurns = false) {
  const lineage = database.prepare(`
    SELECT e.message_id AS id, r.session_id AS sessionId, 'assistant' AS role, '' AS content,
      json_extract(e.payload_json, '$.message.backendType') AS backendType,
      json_extract(e.payload_json, '$.message.modelId') AS modelId,
      json_extract(e.payload_json, '$.message.timestamp') AS timestamp,
      1 AS isComplete, json_extract(e.payload_json, '$.message.metadata') AS metadata
    FROM json_each(?) b
    JOIN ${SESSION_HISTORY_ENTRIES_TABLE} e ON e.rollout_id = json_extract(b.value, '$.id')
      AND e.entry_ordinal <= json_extract(b.value, '$.last')
    JOIN ${SESSION_HISTORY_ROLLOUTS_TABLE} r ON r.rollout_id=e.rollout_id
    WHERE CASE WHEN json_valid(e.payload_json) THEN
      json_extract(e.payload_json, '$.schemaVersion') = 2 AND json_extract(e.payload_json, '$.message.role') = 'assistant' END
    ORDER BY e.rowid ASC`)
  const current = database.prepare(`
    SELECT m.id, m.session_id AS sessionId, m.role, '' AS content,
      m.backend_type AS backendType, m.model_id AS modelId, m.timestamp, m.is_complete AS isComplete, m.metadata
    FROM messages m
    WHERE m.session_id = ? AND m.role = 'assistant' AND m.is_complete = 1
      AND NOT EXISTS (SELECT 1 FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} r WHERE r.session_id = m.session_id)
    ORDER BY m.rowid ASC`)
  const turns = allowMissingTurns && !database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(HBS_HARNESS_CORE_TURNS_TABLE)
    ? undefined
    : database.prepare(`SELECT assistant_message_id FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id = ? AND assistant_message_id IS NOT NULL`).pluck()
  return function* read(source: LegacyUsageSource): Generator<LegacyFact> {
    const { sessionKey, sessionId, rollouts } = source
    const rows = new Map<string, DbMessage>()
    const snapshots = rollouts === '[]' ? current.iterate(sessionId) : lineage.iterate(rollouts)
    for (const row of snapshots as Iterable<DbMessage>) rows.set(row.id, row)
    const terminalMessages = new Set(turns?.all(sessionId))
    for (const row of rows.values()) {
      if (!Number.isFinite(row.timestamp) || (row.backendType && row.backendType !== 'native_agent')) continue
      try {
        const raw = usageSessionMetadata(row.metadata)
        const core = raw?.[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]
        const metadata = core ? usageSessionMetadata(projectHarnessCoreMessagesForRenderer([row])[0]?.metadata) : raw
        const usage = normalizeProviderUsageMetadata(metadata?.providerUsage)
        const rowKey = JSON.stringify([sessionKey, row.id])
        const base: AgentUsageFact = {
          id: rowKey, rootRunId: rowKey, runId: rowKey, sessionId: sessionId ?? undefined, startedAt: row.timestamp,
          executor: source.executor, trigger: source.trigger, mode: source.mode,
          packageId: source.packageId ?? undefined, installationId: source.installationId ?? undefined,
          status: 'unknown', evidence: 'legacy', origin: 'unknown', kind: 'unknown',
          provider: usage?.provider, model: usage?.model ?? identifier(row.modelId),
        }
        if (!usage || (usage.scope !== 'request' && usage.scope !== 'turn')) {
          // Intermediary tool messages aren't additional model requests.
          if (!core || terminalMessages.has(row.id)) yield base
          continue
        }
        if (usage.requests?.length) {
          const requests = new Map(usage.requests.map(request => [request.requestSequence, request]))
          for (const request of requests.values()) {
            const provider = request.provider ?? base.provider
            const id = JSON.stringify(request.providerRequestId
              ? [sessionKey, provider, request.providerRequestId] : [sessionKey, row.id, request.requestSequence])
            yield { ...base, id, provider, model: request.model ?? base.model, startedAt: request.startedAt ?? row.timestamp,
              providerRequestId: request.providerRequestId, retry: request.requestKind === 'retry', usage: request }
          }
          const missing = (usage.requestSequence ?? requests.size) - requests.size
          if (missing > 0) yield { ...base, requests: missing }
        } else {
          const id = usage.scope === 'request' && usage.providerRequestId
            ? JSON.stringify([sessionKey, base.provider, usage.providerRequestId]) : rowKey
          yield { ...base, id, usage: usage.scope === 'turn' ? usage.cumulative ?? usage : usage,
            requests: usage.scope === 'turn' ? usage.requestSequence ?? 1 : 1,
            providerRequestId: usage.providerRequestId, retry: usage.requestKind === 'retry' }
        }
      } catch {
        // A malformed historical envelope cannot invalidate neighboring sessions.
        continue
      }
    }
  }
}
