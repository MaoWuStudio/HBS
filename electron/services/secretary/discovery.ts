// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { HbsDiscoveryCandidate, HbsDiscoverySnapshot } from '@hongbaoshu/frontend-api/plugin'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { runAuxiliaryInference, AuxiliaryError } from '../chat/selection-ai/auxiliary-inference'
import { observeAuxiliaryRun } from '../config/auxiliary-routing-settings'
import { loadConfig, onWorkspaceMountsChanged, registerRuntimeConfigurationListener } from '../config/config-store'
import { resolveHostEffectiveRegexPacks } from '../config/regex-rules-settings'
import { SessionRegexRuntime } from '../harness/regex/session-regex-runtime'
import { onUsageBudgetChanged, usageBudgetBlocked } from '../persistence/agent-usage-budget'
import { onDatabaseClosing } from '../persistence/database/app-database'
import type { UsageContext } from '../persistence/agent-usage-observer'
import { auxiliaryPlan, inspectAuxiliaryTarget } from '../providers/auxiliary-models'
import { bindDiscoveryTurn } from './discovery-turn'
import { discoveryPrompt, saveDiscoveryCandidates, type DiscoveryItem } from './discovery-candidates'
import {
  bindDiscoverySources, discoveryCatalog, discoveryReferences, discoveryWithinWindow,
  permittedSources, readDiscoverySettings, readDiscoveryText, validDiscoveryReference,
} from './discovery-sources'
import {
  discoveryGrant, discoveryRows, lastDiscoveryRun, nextDiscoveryAt, putDiscoveryGrant,
  queueDiscovery, type DiscoveryGrant, type QueuedRef,
} from './discovery-store'
import { record, required } from './secretary-validation'

interface Host {
  db(): Database.Database
  owner(): string | undefined
  changed(): void
  targets(workspacePath: string | null): { id: string; title: string }[]
  accept(candidate: HbsDiscoveryCandidate, matterId?: string): string
}

function route() {
  return auxiliaryPlan(loadConfig(['auxiliaryRouting']), 'discovery')
}
function routeIssue() {
  const plan = route()
  if (!plan?.targets.length) return 'missing_model'
  const config = loadConfig(['providers'])
  const issues = plan.targets.map(target => inspectAuxiliaryTarget(config, target, plan.localOnly).reason)
  return issues.every(Boolean) ? issues[0] : undefined
}

let host: Host | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let active: { abort: AbortController; history: number; db: Database.Database; owner: string
  current(): boolean; related: Set<string>; batch: QueuedRef[] } | undefined
let stop: (() => void) | undefined
let detachDatabase: (() => void) | undefined
let enabled = false

function isolate(action: () => void) {
  try { action() }
  catch { console.warn('[Secretary] Discovery configuration unavailable') }
}

function context() {
  const owner = host?.owner()
  if (!host || !owner) throw new Error('Secretary unavailable')
  const db = host.db()
  return { db, owner, grant: discoveryGrant(db, owner), host }
}
type Context = ReturnType<typeof context>

function schedule() {
  clearTimeout(timer)
  if (!enabled || !host?.owner() || active) return
  const { db, owner, grant } = context()
  if (grant.settings.mode !== 'proactive') return
  const due = nextDiscoveryAt(db, owner)
  if (due === undefined) return
  const now = Date.now()
  const delay = discoveryWithinWindow(grant.settings, now) ? Math.max(0, due - now) : 60000 - now % 60000
  timer = setTimeout(() => {
    void analyze().catch(() => console.warn('[Secretary] Discovery unavailable'))
  }, Math.min(delay, 2147483647))
  timer.unref()
}

function wake(where: 'usage_budget' | 'route' | 'retry') {
  if (!enabled || !host?.owner()) return
  const { db, owner, grant } = context()
  if (grant.settings.mode !== 'proactive') return
  if (where === 'retry') {
    db.prepare("UPDATE secretary_discovery_refs SET state='pending',due=? WHERE owner=? AND state<>'seen'").run(Date.now(), owner)
  } else if (where === 'usage_budget') {
    db.prepare("UPDATE secretary_discovery_refs SET state='pending' WHERE owner=? AND state='usage_budget'").run(owner)
  } else {
    db.prepare(`UPDATE secretary_discovery_refs SET state='pending' WHERE owner=?
      AND state IN ('missing_model','local_only','unsupported_tier','no_endpoint','no_credentials','credentials_unavailable')`).run(owner)
  }
  schedule()
}

export function refreshDiscovery() {
  clearTimeout(timer)
  bindDiscoveryTurn()
  enabled = false
  detachDatabase?.()
  try { refresh() }
  catch {
    active?.abort.abort()
    console.warn('[Secretary] Discovery unavailable during startup or settings change')
  }
}

function refresh() {
  if (!host?.owner()) { active?.abort.abort(); return }
  const database = host.db()
  detachDatabase = onDatabaseClosing(database, () => {
    enabled = false
    clearTimeout(timer)
    bindDiscoveryTurn()
    active?.abort.abort()
  })
  if (active && !active.current()) active.abort.abort()
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='secretary_discovery_settings'").get()) return
  const { db, owner, grant } = context()
  if (grant.settings.mode !== 'proactive') { active?.abort.abort(); return }
  enabled = true
  bindDiscoveryTurn((sessionId, turn) => {
    if (!grant.settings.workspacePaths.length && !grant.settings.sessionIds.includes(sessionId)) return
    if (host?.owner() !== owner || !db.open || host.db() !== db) return
    const source = permittedSources(discoveryCatalog(db, sessionId), grant.settings, grant.bindings).get(sessionId)
    if (!source) return
    const refs = discoveryReferences(db, source, grant.settings.userOnly, { turn }).filter(ref => ref.at >= grant.since)
    if (!refs.length) return
    db.transaction(() => queueDiscovery(db, owner, refs, false, Date.now() + grant.settings.intervalMinutes * 60000))()
    schedule()
  })
  schedule()
}

export function startDiscovery(next: Host) {
  stop?.()
  host = next
  const releases = [
    onUsageBudgetChanged(db => isolate(() => { if (enabled && host?.owner() && host.db() === db) wake('usage_budget') })),
    onWorkspaceMountsChanged(refreshDiscovery),
    registerRuntimeConfigurationListener(() => isolate(() => wake('route'))),
    observeAuxiliaryRun(() => isolate(() => wake('route'))),
  ]
  stop = () => {
    if (host !== next) return
    host = undefined
    enabled = false
    detachDatabase?.()
    for (const release of releases) release()
    active?.abort.abort()
    clearTimeout(timer)
    bindDiscoveryTurn()
  }
  refreshDiscovery()
  return stop
}

export function allowsDiscoveryCollaboration() {
  return !host || !!host.owner() && context().grant.settings.mode !== 'independent'
}

export function forgetDiscoveryMatter(id: string) {
  if (!host?.owner()) return
  const { db, owner } = context()
  if (active?.owner === owner && active.db === db && active.related.has(id)) {
    active.abort.abort()
    const discard = db.prepare("UPDATE secretary_discovery_refs SET state='seen' WHERE owner=? AND version=?")
    for (const ref of active.batch) discard.run(owner, ref.version)
  }
  db.prepare('DELETE FROM secretary_discovery_candidates WHERE owner=? AND matterId=?').run(owner, id)
}

function snapshot(ctx: Context, includeSources = false): HbsDiscoverySnapshot {
  const { db, owner, grant } = ctx
  const { settings } = grant
  if (!includeSources && settings.mode !== 'proactive') return {
    settings, pending: 0, candidates: [], workspaces: [], sessions: [], running: false,
  }
  const catalog = discoveryCatalog(db, includeSources ? undefined : { referencedBy: owner })
  const { pending, candidates, sources } = discoveryRows(db, owner, grant, catalog)
  const choices = new Map<string | null, string[]>()
  for (const item of candidates) {
    if (!choices.has(item.workspacePath)) choices.set(item.workspacePath, ctx.host.targets(item.workspacePath).map(t => t.id))
    item.eligibleMatterIds = choices.get(item.workspacePath)
  }
  const history = pending.filter(ref => ref.history).length
  const sourceUnavailable = includeSources && (grant.bindings.sessions.some(([id, stamp]) => catalog.sessions.get(id)?.identity !== stamp) ||
    grant.bindings.workspaces.some(([path, id]) => catalog.workspaces.get(path) !== id))
  const reason = settings.mode === 'proactive' ? routeIssue() ??
    (!discoveryWithinWindow(settings, Date.now()) ? 'outside_window' : pending.find(ref => ref.state !== 'pending')?.state ??
      (sourceUnavailable ? 'source_unavailable' : undefined)) : undefined
  return { settings, reason, candidates, pending: pending.length, lastRun: lastDiscoveryRun(db, owner),
    sessions: [...(includeSources ? catalog.sessions : sources).values()].map(({ id, title, workspacePath }) => ({ id, title, workspacePath })),
    workspaces: includeSources ? [...catalog.workspaces.keys()] : settings.workspacePaths, running: active?.db === db && active.owner === owner,
    ...(grant.history && history && { history: { ...grant.history, pending: history } }) }
}

function configure(ctx: Context, value: unknown) {
  const settings = readDiscoverySettings(value)
  const { db, owner, grant } = ctx
  const catalog = discoveryCatalog(db)
  const bindings = settings.mode === 'proactive' ? bindDiscoverySources(settings, catalog) : grant.bindings
  if (settings.mode === 'proactive' && !bindings.sessions.length && !bindings.workspaces.length) throw new Error('No discovery sources')
  const updated: DiscoveryGrant = { ...grant, settings, bindings, since: Date.now() }
  active?.abort.abort()
  db.transaction(() => {
    putDiscoveryGrant(db, owner, updated)
    discoveryRows(db, owner, updated, catalog)
  })()
  refreshDiscovery()
}

function history(ctx: Context, from: unknown, until: unknown) {
  const { db, owner, grant } = ctx
  if (grant.settings.mode !== 'proactive' || typeof from !== 'number' || typeof until !== 'number' ||
    !Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from >= until) throw new Error('Invalid history range')
  const { sources, pending } = discoveryRows(db, owner, grant, discoveryCatalog(db))
  if (!sources.size || pending.some(ref => ref.history)) throw new Error('History request unavailable')
  const now = Date.now()
  db.transaction(() => {
    putDiscoveryGrant(db, owner, { ...grant, history: { from, until } })
    for (const source of sources.values()) {
      try {
        const refs = discoveryReferences(db, source, grant.settings.userOnly, { from, until })
        queueDiscovery(db, owner, refs, true, now)
      } catch { console.warn('[Secretary] One history source could not be registered') }
    }
  })()
  schedule()
}

export function discoveryRequest(input: unknown): HbsDiscoverySnapshot {
  if (!record(input)) throw new Error('Invalid discovery action')
  const ctx = context()
  const { db, owner } = ctx
  if (input.action === 'read') return snapshot(ctx, input.sources === true)
  if (input.action === 'configure') configure(ctx, input.settings)
  else if (input.action === 'history') history(ctx, input.from, input.until)
  else if (input.action === 'cancelHistory') {
    if (active?.history) active.abort.abort()
    db.transaction(() => {
      db.prepare("DELETE FROM secretary_discovery_refs WHERE owner=? AND history=1 AND state<>'seen'").run(owner)
      putDiscoveryGrant(db, owner, { ...ctx.grant, history: undefined })
    })()
    schedule()
  } else if (input.action === 'retry') wake('retry')
  else if (input.action === 'accept' || input.action === 'ignore' || input.action === 'open') {
    const state = snapshot(ctx)
    const item = state.candidates.find(c => c.id === input.id)
    if (!item) throw new Error('Suggestion unavailable')
    const status = input.action === 'accept' ? 'accepted' : 'ignored'
    if (input.action !== 'open' && item.status === status) return state
    if (item.revision !== input.revision) throw new Error('Suggestion changed')
    if (input.action === 'open') return { ...state, opened: { sessionId: item.sessionId, messageId: item.messageId } }
    if (item.status !== 'pending') throw new Error('Suggestion already resolved')
    db.transaction(() => {
      let matter = item.matterId
      if (status === 'accepted') {
        const target = input.matterId === '' ? undefined : input.matterId === undefined ? item.matterId : required(input.matterId)
        if (target && !ctx.host.targets(item.workspacePath).some(entry => entry.id === target)) throw new Error('Matter unavailable')
        matter = required(ctx.host.accept(item, target))
      }
      const updated = db.prepare(`UPDATE secretary_discovery_candidates SET revision=revision+1,status=?,updatedAt=?,matterId=?
        WHERE id=? AND owner=? AND revision=? AND status='pending'`).run(status, Date.now(), matter ?? null, item.id, owner, item.revision)
      if (!updated.changes) throw new Error('Suggestion changed')
    })()
  } else throw new Error('Invalid discovery action')
  ctx.host.changed()
  return snapshot(context())
}

function usageFor(ctx: Context, ref: QueuedRef): UsageContext {
  const runId = randomUUID()
  return { database: ctx.db, runId, rootRunId: runId, workspacePath: ref.workspace, sessionId: ref.session,
    executor: 'secretary', origin: 'secretary', mode: 'background', operation: 'discovery',
    trigger: ref.history ? 'manual' : 'maintenance', packageId: 'hbs.secretary', installationId: ctx.owner }
}

async function analyze() {
  if (active || !host?.owner()) return
  const ctx = context()
  const { db, owner, grant } = ctx
  const { settings } = grant
  const now = Date.now()
  if (!discoveryWithinWindow(settings, now)) { schedule(); return }
  const { pending, candidates, sources } = discoveryRows(db, owner, grant)
  const first = pending.find(ref => ref.state === 'pending' && ref.due <= now)
  if (!first) { schedule(); return }
  const batch = pending.filter(ref => ref.state === 'pending' && ref.session === first.session && ref.history === first.history)
  const usage = usageFor(ctx, first)
  const abort = new AbortController()
  const current = () => {
    if (abort.signal.aborted || !db.open || host !== ctx.host || host.owner() !== owner || host.db() !== db ||
      !discoveryWithinWindow(settings, Date.now())) return false
    const latest = discoveryGrant(db, owner)
    if (latest.since !== grant.since || JSON.stringify(latest.settings) !== JSON.stringify(settings)) return false
    const allowed = permittedSources(discoveryCatalog(db, first.session), settings, grant.bindings)
    return batch.every(ref => validDiscoveryReference(db, allowed, ref, settings.userOnly))
  }
  const related = new Set(candidates.flatMap(item => item.sessionId === first.session && item.matterId ? [item.matterId] : []))
  active = { db, owner, history: first.history, abort, current, related, batch }
  let calls = 0
  let status = 'failed'
  const settle = (suggestions: number) => {
    if (!abort.signal.aborted) {
      const mark = db.prepare('UPDATE secretary_discovery_refs SET state=? WHERE owner=? AND version=?')
      for (const ref of batch) mark.run(status === 'completed' ? 'seen' : status, owner, ref.version)
    }
    db.prepare('INSERT INTO secretary_discovery_runs(runId,owner,at,status,calls,suggestions) VALUES(?,?,?,?,?,?)')
      .run(usage.runId, owner, Date.now(), status, calls, suggestions)
  }
  try {
    const plan = route()
    const issue = routeIssue()
    if (!plan || issue) throw new AuxiliaryError(issue ?? 'missing_model')
    if (usageBudgetBlocked(usage)) throw new AuxiliaryError('usage_budget')
    if (!current()) throw new AuxiliaryError('cancelled')
    const items: DiscoveryItem[] = []
    let tokens = 0
    for (const [index, ref] of batch.entries()) {
      const text = readDiscoveryText(db, ref)
      const estimate = estimateTextTokens(text)
      // Plan complete turns together. Never crop a message or split its evidence.
      if (tokens + estimate > 10000 && index && batch[index - 1].turn !== ref.turn) {
        batch.splice(index)
        break
      }
      tokens += estimate
      if (text.trim()) items.push({ ...ref, text })
    }
    const targets = ctx.host.targets(first.workspace)
    const suggestions = items.some(item => item.role === 'user') ? await runAuxiliaryInference({
      task: 'discovery', plan, usage, signal: abort.signal, current, sampled() { calls++ },
      nextOpportunity: now + settings.intervalMinutes * 60000,
      ...discoveryPrompt(items, targets, candidates.filter(item => item.workspacePath === first.workspace),
        sources.get(first.session)?.plugin ? first.identity : first.workspace),
      protect(model, target, local) {
        return new SessionRegexRuntime(first.session, { workspacePath: first.workspace ?? undefined,
          isRemoteProvider: !local, backendType: 'native_agent', apiProvider: target.provider, modelId: target.modelId,
          sceneIds: ['chat', 'secretary'] }, resolveHostEffectiveRegexPacks()).model(model)
      },
    }) : []
    if (!current()) throw new AuxiliaryError('cancelled')
    if (suggestions.some(item => item.matterId && !ctx.host.targets(first.workspace).some(t =>
      t.id === item.matterId && targets.some(old => old.id === t.id && old.title === t.title)))) throw new AuxiliaryError('cancelled')
    db.transaction(() => {
      const count = saveDiscoveryCandidates(db, owner, suggestions, discoveryRows(db, owner, grant).candidates, Date.now())
      status = 'completed'
      settle(count)
    })()
  } catch (error) {
    status = abort.signal.aborted ? 'cancelled' : error instanceof AuxiliaryError ? error.reason : 'failed'
    if (db.open && host === ctx.host && host.owner() === owner && host.db() === db) {
      db.transaction(() => settle(0))()
    }
  } finally {
    active = undefined
    schedule()
    if (host === ctx.host && host.owner() === owner) host.changed()
  }
}
