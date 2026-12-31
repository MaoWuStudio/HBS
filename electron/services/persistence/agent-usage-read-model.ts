// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import {
  agentUsageDimensions, agentUsageQueryKey, isLegacyCacheMaintenance, isPredictionOperation, usageDiagnostics, type AgentUsageDimension, type AgentUsageGroup,
  type AgentUsageMetrics, type AgentUsageReadInput, type AgentUsageSnapshot, type UsageMeasurement,
} from '@shared/agents/agentUsage'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { backgroundUsageFacts, chatUsageDiagnostics, dreamUsageFacts, usageCohort, usageFactsInRange, workspaceKey, type StoredAgentUsageFact } from './agent-usage-ledger'
import { usageSessionMetadata } from './agent-usage-legacy'
import { predictionDetail, summarizePrediction } from './prediction-usage-summary'
import { CACHE_TTLS, inconsistentCacheUsage, normalizeCacheWritesByTtl, ordinaryInputTokens } from '@shared/providers/cacheUsage'

function dateKey(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

const snapshots = new WeakMap<Database.Database, { revision: string; scopes: Map<string, AgentUsageSnapshot> }>()
function usageRevision(database: Database.Database, now: number): string {
  // total_changes covers this connection; data_version covers other writers.
  return JSON.stringify([
    database.prepare('SELECT total_changes()').pluck().get(),
    database.pragma('data_version', { simple: true }),
    database.pragma('schema_version', { simple: true }),
    dateKey(new Date(now)), Intl.DateTimeFormat().resolvedOptions().timeZone,
  ])
}

/** One read transaction keeps the ledger and optional navigation links at the same revision. */
export function readAgentUsageInDatabase(database: Database.Database, input: AgentUsageReadInput = {}, now = Date.now()): AgentUsageSnapshot {
  const read = () => summarizeAgentUsage(database, input, now)
  if (database.inTransaction) return read()
  const revision = usageRevision(database, now)
  let cache = snapshots.get(database)
  if (cache?.revision !== revision) { cache = { revision, scopes: new Map() }; snapshots.set(database, cache) }
  const scope = agentUsageQueryKey(input)
  const previous = cache.scopes.get(scope)
  if (previous) return previous
  const snapshot = database.transaction(read)()
  if (usageRevision(database, now) === revision) cache.scopes.set(scope, snapshot)
  return snapshot
}

export function emptyMetrics(): AgentUsageMetrics {
  return {
    measuredRequests: 0, unmeasuredRequests: 0, backgroundRequests: 0, retries: 0, operations: 0,
    totalTokens: 0, cachedInputTokens: null, cacheMeasuredInputTokens: null, cacheMeasuredRequests: 0,
    inputTokens: null, outputTokens: null, cacheCreationInputTokens: null,
  }
}

function routeDetails(value: unknown) {
  if (typeof value !== 'string') return {}
  try {
    const raw: unknown = JSON.parse(value)
    if (!Array.isArray(raw)) return {}
    return { routeTrace: raw.flatMap((row: unknown) => {
      if (!row || typeof row !== 'object' || !('provider' in row) || typeof row.provider !== 'string'
        || !('model' in row) || typeof row.model !== 'string' || !('attempts' in row)
        || typeof row.attempts !== 'number' || !Number.isSafeInteger(row.attempts) || row.attempts < 0) return []
      return [{ provider: row.provider, model: row.model, attempts: row.attempts,
        ...('reason' in row && typeof row.reason === 'string' && { reason: row.reason }),
        ...('retryAt' in row && typeof row.retryAt === 'number' && Number.isFinite(row.retryAt) && { retryAt: row.retryAt }) }]
    }) }
  } catch { return {} }
}

function readCacheWrites(raw: string | null) {
  if (!raw) return
  try { return normalizeCacheWritesByTtl(JSON.parse(raw)) }
  catch { return undefined }
}

export function metrics(row: StoredAgentUsageFact): AgentUsageMetrics {
  const result = emptyMetrics()
  if (row.kind === 'operation') { result.operations = 1; return result }
  const count = row.requests
  result.backgroundRequests = row.mode === 'background' ? count : 0
  result.retries = row.retry ? count : 0
  const { inputTokens: input, cacheReadInputTokens: cached, outputTokens: output } = row
  if (row.status !== 'running' && row.status !== 'partial') {
    result.inputTokens = input
    result.outputTokens = output
    result.cacheCreationInputTokens = row.cacheCreationInputTokens
    const write = row.cacheCreationInputTokens
    const writes = readCacheWrites(row.cacheWriteTokensByTtl)
    if (writes && write !== null && !inconsistentCacheUsage({ writes, write, input: input ?? undefined, read: cached ?? undefined })) {
      result.cacheWriteTokensByTtl = writes
    }
    // Pairing has its own denominator. Missing output only disqualifies the net total.
    const paired = row.cacheMeasuredInputTokens ?? input
    if (cached !== null && paired !== null && cached <= paired && (input === null || paired <= input)) {
      result.cachedInputTokens = cached
      result.cacheMeasuredInputTokens = paired
      result.cacheMeasuredRequests = count
      // Observed modality receipts can report the entire input as their cache denominator.
      // Preserve the explicit partial-coverage marker on aggregates and legacy rows.
      const fullReceipt = row.kind === 'modality' && row.evidence === 'observed' && paired === input
      if (row.cacheMeasuredInputTokens != null && !fullReceipt) {
        result.partialCacheRequests = count
      } else if (input !== null) {
        const ordinary = ordinaryInputTokens({ input, read: cached, write: write ?? undefined })
        if (ordinary !== undefined) result.ordinaryInputTokens = ordinary
        if (output !== null) {
          result.measuredRequests = count
          result.totalTokens = input - cached + output
          return result
        }
      }
    }
  }
  result.unmeasuredRequests = count
  result.totalTokens = null
  return result
}

/** Keep historical costs and attempts, but only show their cache reads in their own scope or detail. */
export function scopedMetrics(row: StoredAgentUsageFact, usage: AgentUsageMetrics, scope: AgentUsageReadInput): AgentUsageMetrics {
  return isLegacyCacheMaintenance(row) && !isLegacyCacheMaintenance(scope)
    ? { ...usage, cachedInputTokens: null, cacheMeasuredInputTokens: null, cacheMeasuredRequests: 0 } : usage
}

function detailStatus(row: StoredAgentUsageFact) {
  if (isLegacyCacheMaintenance(row)) {
    if (row.status === 'planned') return 'interrupted'
    if (row.status === 'running') return 'unknown'
  }
  return row.status
}

function addActivity(target: Pick<AgentUsageMetrics, 'totalTokens' | 'measuredRequests' | 'unmeasuredRequests' | 'backgroundRequests' | 'operations'>, delta: AgentUsageMetrics) {
  target.measuredRequests += delta.measuredRequests
  target.unmeasuredRequests += delta.unmeasuredRequests
  target.backgroundRequests += delta.backgroundRequests
  target.operations += delta.operations
  target.totalTokens = target.measuredRequests === 0 && target.unmeasuredRequests > 0
    ? null : (target.totalTokens ?? 0) + (delta.totalTokens ?? 0)
}

export function addMetrics(target: AgentUsageMetrics, delta: AgentUsageMetrics) {
  addActivity(target, delta)
  target.retries += delta.retries
  target.cacheMeasuredRequests += delta.cacheMeasuredRequests
  for (const field of ['ordinaryInputTokens', 'partialCacheRequests'] as const) {
    if (delta[field] !== undefined) target[field] = (target[field] ?? 0) + delta[field]
  }
  if (delta.cacheWriteTokensByTtl) {
    const writes = target.cacheWriteTokensByTtl ??= {}
    for (const ttl of CACHE_TTLS) {
      const count = delta.cacheWriteTokensByTtl[ttl]
      if (count !== undefined) writes[ttl] = (writes[ttl] ?? 0) + count
    }
  }
  for (const field of ['cachedInputTokens', 'cacheMeasuredInputTokens', 'inputTokens', 'outputTokens', 'cacheCreationInputTokens'] as const) {
    const n = delta[field]
    if (n !== null) target[field] = (target[field] ?? 0) + n
  }
}

export function readDreamUsage(db: Database.Database, runId: string, installationId: string) {
  const total = emptyMetrics()
  const rows = dreamUsageFacts(db,runId,installationId)
  for (const row of rows) addMetrics(total,metrics(row))
  const credits = rows.length && rows.every(row => row.providerCredits != null)
    ? rows.reduce((sum,row) => sum + (row.providerCredits ?? 0),0) : undefined
  return { ...total,credits }
}

export function readBackgroundUsage(db: Database.Database, rootRunId: string, installationId: string, taskId: string) {
  const rows = backgroundUsageFacts(db, rootRunId, installationId, taskId)
  const total = emptyMetrics()
  for (const row of rows) addMetrics(total, metrics(row))
  const last = rows.at(-1)
  return {
    requests: total.measuredRequests + total.unmeasuredRequests,
    ...(total.measuredRequests > 0 && total.totalTokens !== null && { tokens: total.totalTokens }),
    ...(last?.provider && { provider: last.provider }), ...(last?.model && { model: last.model }),
  }
}

export function dimensions(row: StoredAgentUsageFact, usage: AgentUsageMetrics): Record<AgentUsageDimension, string> {
  const measurement: UsageMeasurement = usage.operations ? 'operation' : usage.measuredRequests ? 'measured' : 'unmeasured'
  return {
    executor: row.executor, origin: row.origin, trigger: row.trigger, mode: row.mode, kind: row.kind,
    evidence: row.evidence, measurement, packageId: row.packageId ?? '', installationId: row.installationId ?? '',
    taskId: row.taskId ?? '', appId: row.appId ?? '', operation: row.operation ?? '', provider: row.provider ?? '',
    model: row.model ? JSON.stringify([row.provider ?? '', row.model]) : '',
  }
}

/** Return only links the owning UI can resolve now. Historical attribution itself never changes. */
function sessionLinkReader(db: Database.Database) {
  const cache = new Map<string, boolean>()
  const select = db.prepare('SELECT metadata FROM sessions WHERE id=?').pluck()
  const slots = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='secretary_sessions'").get()
    ? db.prepare('SELECT slot FROM secretary_sessions WHERE id=? AND profile=?').pluck() : undefined
  function canOpen(id: string, row: StoredAgentUsageFact) {
    const text = select.get(id)
    const metadata = typeof text === 'string' ? usageSessionMetadata(text) : null
    if ((text !== null && !metadata) || metadata?.archivedAt || metadata?.trashedAt || metadata?.[AGENT_TASK_METADATA_KEY]) return false
    const navigation = projectSessionIndexNavigationFields(metadata)
    if (navigation.sessionKind !== 'conversation' || navigation.extensionAssistantApp) return false
    const current = metadata?.workspaceContext === 'disabled' ? undefined : navigation.workspacePath
    if (current ? workspaceKey(current) !== row.workspace : row.workspace !== 'unknown' && row.workspace !== 'unbound') return false
    if (row.executor === 'chat' || isLegacyCacheMaintenance(row)) return !metadata?.sessionProfile
    if (!hasSecretaryProfile(metadata) || metadata?.secretaryBackground || metadata?.secretaryRoutineId) return false
    const slot = slots?.get(id, metadata?.sessionProfile)
    return metadata?.sessionProfile === 'secretary-chief' && slot === 'chief'
      || metadata?.sessionProfile === 'secretary-topic' && typeof slot === 'string' && slot.startsWith('topic:')
  }
  return (row: StoredAgentUsageFact) => {
    const id = row.sessionId
    if (!id || (row.executor !== 'chat' && row.executor !== 'secretary' && !isLegacyCacheMaintenance(row))) return {}
    const key = JSON.stringify([id, row.executor, row.workspace])
    if (!cache.has(key)) cache.set(key, canOpen(id, row))
    return cache.get(key) ? { sessionId: id } : {}
  }
}

function summarizeAgentUsage(db: Database.Database, input: AgentUsageReadInput, now: number): AgentUsageSnapshot {
  const start = input.date ? new Date(`${input.date}T00:00:00`) : new Date(now)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start); end.setDate(end.getDate() + 1)
  if (!input.date) start.setDate(start.getDate() - 363)
  const exact = input.since !== undefined && input.until !== undefined
  const drillDown = !input.summaryOnly && (exact || Boolean(input.date || input.rootRunId))
  const link = drillDown ? sessionLinkReader(db) : undefined
  // Following a delegation from today's detail can include requests older than 52 weeks.
  const task = input.rootRunId && !input.date && !exact ? [...usageFactsInRange(db, input, 0, end.getTime())] : undefined
  if (task) for (const row of task) {
    if (row.startedAt < start.getTime()) { start.setTime(row.startedAt); start.setHours(0, 0, 0, 0) }
  }
  if (exact) {
    const since = input.date ? Math.max(start.getTime(), input.since!) : input.since!
    const until = input.date ? Math.min(end.getTime(), input.until!) : input.until!
    start.setTime(since)
    end.setTime(Math.max(since, until))
  }
  const recentStart = new Date(exact || drillDown ? start : end)
  if (!exact && !drillDown) recentStart.setDate(recentStart.getDate() - 30)
  const snapshot: AgentUsageSnapshot = {
    ...emptyMetrics(), schemaVersion: 4, generatedAt: now, workspacePath: input.workspacePath ?? null,
    since: start.getTime(), until: end.getTime(), days: [], details: [], peakSessionTokens: null,
    longestSessionDurationMs: null, sessionCount: 0, channels: [],
    groups: Object.fromEntries(agentUsageDimensions.map(key => [key, [] as AgentUsageGroup[]])) as AgentUsageSnapshot['groups'],
    recent: { since: recentStart.getTime(), requests: 0, topChannel: null, topModel: null },
  }
  // Exact summaries and receipts stay sparse. Only the calendar needs empty days.
  for (const day = new Date(start); !exact && day < end; day.setDate(day.getDate() + 1)) {
    snapshot.days.push({ date: dateKey(day), totalTokens: 0, measuredRequests: 0, unmeasuredRequests: 0, backgroundRequests: 0, operations: 0, active: false })
  }
  const days = new Map(snapshot.days.map(day => [day.date, day]))
  const sessions = new Map<string, { first: number; last: number; tokens: number; measured: boolean }>()
  const groups = agentUsageDimensions.map(key => ({ key, values: new Map<string, AgentUsageGroup>() }))
  const recentChannels = new Map<string, NonNullable<AgentUsageSnapshot['recent']['topChannel']>>()
  const recentModels = new Map<string, NonNullable<AgentUsageSnapshot['recent']['topModel']>>()
  const filters = agentUsageDimensions.filter(key => input[key] !== undefined)
  const predictions = new Set<string>()
  for (const row of task ?? usageFactsInRange(db, input, snapshot.since, snapshot.until)) {
    if (input.cohort !== undefined && input.cohort !== usageCohort(row)) continue
    const usage = metrics(row)
    const keys = dimensions(row, usage)
    if (filters.some(key => keys[key] !== input[key])) continue
    const timestamp = row.startedAt
    const date = dateKey(new Date(timestamp))
    if (exact && !days.has(date)) days.set(date, { date, totalTokens: 0, measuredRequests: 0, unmeasuredRequests: 0, backgroundRequests: 0, operations: 0, active: false })
    const day = days.get(date)
    if (!day) continue
    day.active = true
    addActivity(day, usage)
    const aggregate = scopedMetrics(row, usage, input)
    addMetrics(snapshot, aggregate)
    if (isPredictionOperation(row.operation)) {
      summarizePrediction(snapshot.predictions ??= {}, predictions, row.operation, row, usage, addMetrics)
    }
    for (const { key, values } of groups) {
      const value = keys[key]
      let group = values.get(value)
      if (!group) {
        group = { key: value, ...emptyMetrics() }
        if (key === 'model' && row.model) {
          group.model = row.model
          if (row.provider) group.provider = row.provider
        }
        values.set(value, group)
      }
      const isolated = aggregate !== usage && (key === 'operation' || key === 'kind') && isLegacyCacheMaintenance({ [key]: value })
      addMetrics(group, isolated ? usage : aggregate)
    }
    const { provider, model, requests } = row
    if (timestamp >= snapshot.recent.since && requests > 0) {
      snapshot.recent.requests += requests
      if (provider) {
        const channel = recentChannels.get(provider) ?? { provider, requests: 0 }
        channel.requests += requests; recentChannels.set(provider, channel)
        if (model) {
          const entry = recentModels.get(keys.model) ?? { provider, model, requests: 0 }
          entry.requests += requests; recentModels.set(keys.model, entry)
        }
      }
    }
    if (row.sessionKey && requests > 0) {
      const activity = sessions.get(row.sessionKey) ?? { first: timestamp, last: timestamp, tokens: 0, measured: false }
      activity.first = Math.min(activity.first, timestamp); activity.last = Math.max(activity.last, timestamp)
      if (usage.totalTokens !== null) { activity.tokens += usage.totalTokens; activity.measured = true }
      sessions.set(row.sessionKey, activity)
    }
    const observation = drillDown && row.diagnostics ? chatUsageDiagnostics(row.diagnostics) : undefined
    if (drillDown) snapshot.details.push({
      ...(isPredictionOperation(row.operation) && { prediction: predictionDetail(row) }),
      ...routeDetails(row.routeTrace),
      ...(row.routineKey && { routineKey: row.routineKey }),
      ...(observation?.flags && { diagnostics: usageDiagnostics.filter(key => observation.flags.split(',').includes(key)) }),
      ...(observation?.reasoningTierChange && { reasoningTierChange: observation.reasoningTierChange }),
      ...usage, rootRunId: row.rootRunId, runId: row.runId, startedAt: timestamp, status: detailStatus(row),
      executor: row.executor, origin: row.origin, mode: row.mode, trigger: row.trigger, kind: row.kind, evidence: row.evidence,
      ...(row.parentRunId && { parentRunId: row.parentRunId }),
      ...link?.(row),
      ...(row.packageId && { packageId: row.packageId }), ...(row.installationId && { installationId: row.installationId }),
      ...(row.providerInstallationId && { providerInstallationId: row.providerInstallationId }), ...(row.adapterId && { adapterId: row.adapterId }),
      ...(row.taskId && { taskId: row.taskId }), ...(row.stepId && { stepId: row.stepId }),
      ...(row.capability && { capability: row.capability }),
      ...(row.providerCredits != null && { providerCredits: row.providerCredits }),
      ...([row.outputItems, row.durationMs, row.characters, row.pages].some(value => value != null) && {
        output: {
          ...(row.outputItems != null && { items: row.outputItems }), ...(row.durationMs != null && { durationMs: row.durationMs }),
          ...(row.characters != null && { characters: row.characters }), ...(row.pages != null && { pages: row.pages }),
        },
      }),
      ...(row.appId && { appId: row.appId }), ...(row.operation && { operation: row.operation }),
      ...(provider && { provider }), ...(model && { model }),
    })
  }
  snapshot.details.sort((a, b) => b.startedAt - a.startedAt)
  if (exact) snapshot.days = [...days.values()].sort((a, b) => a.date.localeCompare(b.date))
  for (const session of sessions.values()) {
    if (session.measured) snapshot.peakSessionTokens = Math.max(snapshot.peakSessionTokens ?? 0, session.tokens)
    snapshot.longestSessionDurationMs = Math.max(snapshot.longestSessionDurationMs ?? 0, session.last - session.first)
  }
  snapshot.sessionCount = sessions.size
  for (const { key, values } of groups) snapshot.groups[key] = [...values.values()]
  snapshot.channels = snapshot.groups.provider.filter(group => group.measuredRequests).map(group => ({
    provider: group.key || '未标注渠道', tokens: group.totalTokens ?? 0, requests: group.measuredRequests,
  })).sort((a, b) => b.tokens - a.tokens || a.provider.localeCompare(b.provider))
  snapshot.recent.topChannel = [...recentChannels.values()].sort((a, b) => b.requests - a.requests || a.provider.localeCompare(b.provider))[0] ?? null
  snapshot.recent.topModel = [...recentModels.values()].sort((a, b) => b.requests - a.requests || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model))[0] ?? null
  return snapshot
}
