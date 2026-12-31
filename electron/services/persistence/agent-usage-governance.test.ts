// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessModel } from '@hongbaoshu/harness-core'
import type { UsagePolicy } from '@shared/agents/usageGovernance'
import { createTestHarnessModelRequest } from '../providers/test-support'
import { registerUsageBalances } from './agent-usage-assessment'
import { usageBudgetBlocked } from './agent-usage-budget'
import { checkUsageRules, manageUsage } from './agent-usage-governance'
import {
  agentUsageGeneration,
  annotateUsage,
  clearAgentUsageInDatabase,
  ensureAgentUsageLedger,
  readConversationRequests,
  usageRoutineKey,
  writeAgentUsageFact,
  type AgentUsageFact,
} from './agent-usage-ledger'
import {
  canDeliverUsageNotice,
  findUsageNotice,
  inspectUsageNotice,
  muteUsageNotice,
  registerUsageMessenger,
  usageNoticeRoutine,
} from './agent-usage-notice'
import {
  beginModalityUsage,
  beginUsageOperation,
  markUsageSampled,
  meterModel,
  noteCredentialSubmission,
  type UsageContext,
} from './agent-usage-observer'
import { parseCommand, readFilters } from './agent-usage-policy'
import { emptyMetrics, readAgentUsageInDatabase, readBackgroundUsage } from './agent-usage-read-model'
import { currentUsageRoutines } from './agent-usage-routines'
import { ensureWorkbenchSchema } from './database/workbench-schema'
import { beginPredictionUsage, budgetBlockedForPrediction, recordPredictionUsage } from './prediction-usage'

describe('agent usage governance policies, notices and budgets', () => {
  let db: Database.Database
  const now = new Date('2026-12-12T00:01:00').getTime()
  const policy: UsagePolicy = {
    scope: { executor: 'secretary', mode: 'background', operation: 'discovery', workspacePath: 'F:/one' },
    indicator: 'requests', threshold: 2, minutes: 10, cooldownMinutes: 0, delivery: 'desktop', action: 'observe', enabled: true,
  }
  const context = (): UsageContext => ({
    database: db, runId: 'run', rootRunId: 'root', origin: 'secretary', executor: 'secretary', trigger: 'maintenance',
    operation: 'discovery', mode: 'background', workspacePath: 'F:/one',
  })
  function add(id: string, startedAt: number, extra: Partial<AgentUsageFact> = {}) {
    return writeAgentUsageFact(db, agentUsageGeneration(db), {
      ...context(), id, startedAt, providerRequestId: id, evidence: 'observed', kind: 'inference', status: 'completed',
      provider: 'one', model: 'shared', usage: { inputTokens: 1000, cacheReadInputTokens: 900, outputTokens: 100 }, ...extra,
    })
  }
  const save = (overrides: Partial<UsagePolicy> = {}) => manageUsage(db, parseCommand({ action: 'save', policy: { ...policy, ...overrides } }), now)
  const read = (at = now) => manageUsage(db, { action: 'read' }, at)
  const restart = () => {
    const file = db.serialize()
    db.close()
    db = new Database(file)
    ensureAgentUsageLedger(db)
  }

  beforeEach(() => {
    db = new Database(':memory:')
    ensureWorkbenchSchema(db)
    ensureAgentUsageLedger(db)
    vi.spyOn(Date, 'now').mockReturnValue(now)
  })
  afterEach(() => { db.close(); vi.restoreAllMocks() })

  it('intersects exact windows and local dates without confusing composite model groups or operations', () => {
    const since = now - 120_000, until = now
    add('before', since - 1)
    add('begin', since)
    add('small', since + 1, { usage: { inputTokens: 10, cacheReadInputTokens: 0, outputTokens: 1 } })
    add('end', until)
    add('other', until - 2, { provider: 'two' })
    add('op', until - 3, { kind: 'operation' })
    add('retry', until - 1, { retry: true, usage: undefined })
    const input = readFilters({ ...policy.scope, since, until, model: JSON.stringify(['one', 'shared']) })
    expect(readAgentUsageInDatabase(db, input, now)).toMatchObject({
      totalTokens: 211, retries: 1, measuredRequests: 2, operations: 1, unmeasuredRequests: 1,
      cachedInputTokens: 900, cacheMeasuredInputTokens: 1010, cacheMeasuredRequests: 2,
    })
    const full = readAgentUsageInDatabase(db, input, now)
    const summary = readFilters({ ...input, summaryOnly: true })
    expect(readAgentUsageInDatabase(db, summary, now)).toEqual({ ...full, details: [] })
    expect(readAgentUsageInDatabase(db, input, now).details.length).toBeGreaterThan(0)
    for (const payload of [{ summaryOnly: true }, { ...input, summaryOnly: 'true' }, { ...summary, date: '2026-12-12' }, { ...summary, rootRunId: 'run' }]) {
      expect(() => readFilters(payload)).toThrow('agent_usage_window_invalid')
    }
    expect(readAgentUsageInDatabase(db, { ...input, date: '2026-12-12' }, now).details).toHaveLength(2)
    expect(readAgentUsageInDatabase(db, { ...input, since: until - 1 }, now).details).toHaveLength(1)
    for (const query of [{ since }, { until }, { since, until: since }, { since, until: NaN }, { since: 0.2, until }]) expect(() => readFilters(query)).toThrow()
  })

  it('separates trend from explicit cache thresholds and requires sustained, comparable samples', () => {
    const low = { inputTokens: 1500, cacheReadInputTokens: 20, outputTokens: 50 }
    add('a', now - 900_000)
    add('b', now - 720_000)
    add('c', now - 100_000, { usage: low })
    add('d', now - 90_000, { usage: low })
    add('other', now - 80_000, { provider: 'two', usage: low })
    const preset = { threshold: 30, minInput: 2000, minSamples: 2 }
    expect(save({ indicator: 'trend', ...preset }).incidents).toHaveLength(0)
    expect(save({ indicator: 'cache', ...preset }).incidents).toHaveLength(1)
    add('e', now - 50_000, { usage: low })
    const trend = read().incidents.find(item => item.policy.indicator === 'trend')!
    expect(trend.observation.baseline?.cacheMeasuredRequests).toBe(2)
    expect(trend.observation.metrics.cacheMeasuredRequests).toBe(3)
    expect(readAgentUsageInDatabase(db, trend.observation.query).details).toHaveLength(3)
    add('miss', now - 100, { usage: { inputTokens: 1200, outputTokens: 3 } })
    expect(read().rules.map(item => item.current.value)).toEqual([null, null])
    expect(read().incidents.every(item => item.endedAt !== undefined)).toBe(true)
  })

  it('shows paired continuation usage without triggering cache alerts on partial samples', () => {
    const usage = { inputTokens: 2000, cacheMeasuredInputTokens: 1200, cacheReadInputTokens: 0, outputTokens: 10 }
    add('first', now - 1000, { usage })
    add('next', now - 900, { usage })
    expect(readAgentUsageInDatabase(db, {}, now)).toMatchObject({
      partialCacheRequests: 2, cacheMeasuredRequests: 2, cacheMeasuredInputTokens: 2400, cachedInputTokens: 0,
    })
    const state = save({ indicator: 'cache', threshold: 20, minSamples: 2, minInput: 1000 })
    expect(state.incidents).toHaveLength(0)
    expect(state.rules[0]?.current.value).toBeNull()
  })

  it('joins a tier switch only to the observed request, retaining measured zeros and the existing flags after reopening', () => {
    add('before', now - 1000)
    add('rejected', now - 900, { providerRequestId: 'after', status: 'failed' })
    add('after', now - 800, { retry: true })
    const reasoningTierChange = { from: 'mid', to: 'high', previousCacheReadInputTokens: 0, previousCacheMeasuredInputTokens: 1200 } as const
    annotateUsage(db, 'run', { providerUsage: {
      source: 'test', scope: 'request', providerRequestId: 'after', rawInputTokenSemantics: 'includes_cache_read_and_creation',
      rawOutputTokenSemantics: 'includes_reasoning', totalTokenSemantics: 'input_plus_output',
    }, providerCacheAttribution: { source: 'chat_dispatch_provider_payload', wireOptionsChanged: true, reasoningTierChange } })
    restart()
    const { details } = readAgentUsageInDatabase(db, { date: '2026-12-12' }, now)
    expect(details.find(item => item.startedAt === now - 900)?.diagnostics).toBeUndefined()
    expect(details.filter(item => item.reasoningTierChange)).toMatchObject([{
      startedAt: now - 800, diagnostics: ['options'], reasoningTierChange, cachedInputTokens: 900, cacheMeasuredInputTokens: 1000,
    }])
  })

  it('does not flag a cold start, known compaction, tool transition or tiny inputs', () => {
    save({ indicator: 'cache', threshold: 20, minSamples: 2, minInput: 1000 })
    const usage = { inputTokens: 2000, cacheReadInputTokens: 0, outputTokens: 10 }
    add('a', now - 1000, { usage })
    add('b', now - 800, { usage })
    annotateUsage(db, 'run', { providerUsage: {
      source: 'test', scope: 'request', providerRequestId: 'b', afterCompaction: true, rawInputTokenSemantics: 'includes_cache_read_and_creation',
      rawOutputTokenSemantics: 'includes_reasoning', totalTokenSemantics: 'input_plus_output',
    }, providerCacheAttribution: { source: 'chat_dispatch_provider_payload', firstDifferentSection: 'tools', changedSystemPromptBlockIds: ['never-store-this'] } })
    expect(read().incidents).toHaveLength(0)
    expect(db.prepare('SELECT diagnostics FROM agent_usage_facts WHERE diagnostics IS NOT NULL').pluck().get()).toBe('tools,system,compaction')
    add('tiny', now - 100, { usage: { ...usage, inputTokens: 10 }, provider: 'other' })
    expect(read().incidents).toHaveLength(0)
  })

  it('persists one immutable link, defers during quiet hours, deduplicates and isolates disabled secretary delivery', () => {
    const desktop = vi.fn(() => true)
    const ports = { desktop, quiet: vi.fn(() => true), changed: vi.fn() }
    const message = vi.fn(() => true)
    const detach = registerUsageMessenger(message)
    try {
      save({ delivery: 'secretary' })
      add('one', now - 1000)
      add('two', now)
      checkUsageRules(db, now, ports)
      expect(message).not.toHaveBeenCalled()
      const event = read().incidents[0]
      expect(event.delivery).toBe('quiet')
      restart()
      ports.quiet.mockReturnValue(false)
      checkUsageRules(db, now + 1, ports)
      add('three', now + 2)
      checkUsageRules(db, now + 3, ports)
      expect(message).toHaveBeenCalledOnce()
      expect(desktop).not.toHaveBeenCalled()
      expect(canDeliverUsageNotice(db, event.id)).toBe(true)
      expect(read(now + 3).incidents[0].latest.value).toBe(3)
      expect(findUsageNotice(db, event.id)?.until).toBe(now + 1)
      expect(muteUsageNotice(db, event.id, true)).toBe(true)
      expect(canDeliverUsageNotice(db, event.id)).toBe(false)
      detach()
      const next = now + 700_000
      add('four', next)
      add('five', next)
      checkUsageRules(db, next, ports)
      expect(desktop).not.toHaveBeenCalled()
      expect(muteUsageNotice(db, event.id, false)).toBe(true)
      add('six', next + 700_000)
      add('seven', next + 700_000)
      checkUsageRules(db, next + 700_000, ports)
      expect(desktop).toHaveBeenCalledOnce()
      expect(usageBudgetBlocked(context())).toBe(false)
    } finally { detach() }
  })

  it('blocks concurrent pooled attempts and retries only in scope, preserves a manual pause across clear and resumes explicitly', async () => {
    const rule = save({ action: 'limit', threshold: 1 }).rules[0]
    let calls = 0
    const input = createTestHarnessModelRequest({
      sessionId: 's', turnId: 't', requestId: 'sample', modelId: undefined, messages: [],
      cacheHint: { key: 'test', stablePrefixMessageCount: 0 },
    })
    const start = (source: UsageContext) => meterModel({ async *stream() {
      calls++
      yield { type: 'text_delta', delta: 'started' }
      markUsageSampled(source)
      yield { type: 'done' }
    } }, source, { kind: 'inference', sampled: () => false }).stream(input)[Symbol.asyncIterator]()
    const first = start(context())
    expect((await first.next()).value.type).toBe('text_delta')
    expect((await start(context()).next()).value.code).toBe('usage_budget')
    expect(calls).toBe(1)
    await first.next()
    const live = read()
    expect(live.rules[0].current.running).toBe(1)
    expect(inspectUsageNotice(db, live.incidents[0].id)).toMatchObject({ inFlight: 1, status: 'sampling' })
    await first.next()
    restart()
    expect(inspectUsageNotice(db, live.incidents[0].id)).toMatchObject({ inFlight: 0, status: 'unknown' })
    expect(usageBudgetBlocked(context())).toBe(true)
    expect(usageBudgetBlocked({ ...context(), workspacePath: 'F:/other' })).toBe(false)
    expect(usageBudgetBlocked({ ...context(), executor: 'chat' })).toBe(false)
    expect(usageBudgetBlocked({ ...context(), operation: 'dream' })).toBe(false)
    const id = rule.id, revision = rule.revision
    manageUsage(db, { action: 'pause', id, revision })
    const event = read().incidents[0]
    const generation = agentUsageGeneration(db)
    db.exec(`CREATE TABLE secretary_follow_events(data TEXT);
      INSERT INTO secretary_follow_events VALUES ('{"source":"usage"}'), ('{"source":"calendar"}'), ('unknown')`)
    clearAgentUsageInDatabase(db)
    expect(db.prepare('SELECT data FROM secretary_follow_events').pluck().all()).toEqual(['{"source":"calendar"}', 'unknown'])
    expect(findUsageNotice(db, event.id)).toBeUndefined()
    expect(writeAgentUsageFact(db, generation, { ...context(), id: 'late', startedAt: now, status: 'completed', kind: 'inference', evidence: 'observed' })).toBe(false)
    restart()
    expect(read().incidents).toEqual([])
    expect(usageBudgetBlocked(context())).toBe(true)
    manageUsage(db, { action: 'resume', id, revision })
    expect(usageBudgetBlocked(context())).toBe(false)
  })

  const pluginScope = { executor: 'plugin', operation: 'plugin_task', mode: 'background', installationId: 'one', taskId: 'summary' } as const
  function pluginContext(stepId: string): UsageContext {
    return { ...pluginScope, origin: 'plugin', trigger: 'plugin_event', database: db, rootRunId: 'business-run',
      runId: 'step-' + stepId, stepId, packageId: 'publisher.articles', workspacePath: null }
  }

  it('attributes operations, media receipts, incomplete attempts and cached text to the same task and time range', () => {
    const empty = new Database(':memory:')
    try { expect(readBackgroundUsage(empty, 'run', 'one', 'summary')).toEqual({ requests: 0 }) }
    finally { empty.close() }
    for (const step of ['start', 'query', 'cache']) beginUsageOperation(pluginContext(step))?.('completed')
    const submit = beginModalityUsage(pluginContext('submit'), { provider: 'one', model: 'video', capability: 'video.generate' })
    submit?.('accepted')
    submit?.('completed', { items: 1, durationMs: 8400 })
    beginUsageOperation({ ...pluginContext('local'), capability: 'document.ocr' })?.('completed', undefined, { pages: 3 })
    beginModalityUsage(pluginContext('speech'), { provider: 'two', model: 'audio', capability: 'speech.synthesize' })?.('completed', { characters: 35 })
    add('text', now, { ...pluginContext('compute') })
    add('same-key', now, { ...pluginContext('other'), installationId: 'two' })
    add('same-installation', now, { ...pluginContext('other-task'), taskId: 'keywords' })
    const input = readFilters({ ...pluginScope, packageId: 'publisher.articles', since: now, until: now + 1 })
    const snapshot = readAgentUsageInDatabase(db, input)
    expect(snapshot).toMatchObject({ operations: 4, measuredRequests: 1, unmeasuredRequests: 2, totalTokens: 200,
      cachedInputTokens: 900, groups: { taskId: [{ key: 'summary' }] } })
    expect(snapshot.details).toHaveLength(7)
    expect(snapshot.details).toContainEqual(expect.objectContaining({
      capability: 'video.generate', stepId: 'submit', output: { items: 1, durationMs: 8400 }, totalTokens: null,
    }))
    expect(snapshot.details).toContainEqual(expect.objectContaining({ stepId: 'speech', output: { characters: 35 } }))
    expect(snapshot.details).toContainEqual(expect.objectContaining({ kind: 'operation', output: { pages: 3 } }))
    expect(readBackgroundUsage(db, 'business-run', 'one', 'summary')).toEqual({ requests: 3, tokens: 200, provider: 'one', model: 'shared' })
    expect(readAgentUsageInDatabase(db, { ...input, since: now - 1, until: now }).details).toEqual([])
    restart()
    expect(readAgentUsageInDatabase(db, input).details).toEqual(snapshot.details)
    expect(readBackgroundUsage(db, 'business-run', 'two', 'keywords')).toEqual({ requests: 0 })
  })

  it('limits real plugin attempts, including fallback and reservations, without blocking other tasks or local work', async () => {
    for (const patch of [{ taskId: '' }, { installationId: '' }, { mode: 'foreground' }, { provider: 'one' }, { operation: 'automation' }]) {
      expect(() => save({ action: 'limit', scope: { ...pluginScope, ...patch } })).toThrow('policy_invalid')
    }
    const { id, revision } = save({ scope: pluginScope, action: 'limit', threshold: 1 }).rules[0]
    const ctx = pluginContext('compute')
    const route = { provider: 'fallback', model: 'second', capability: 'image.generate', retry: true }
    const model = meterModel({ async *stream() {
      yield { type: 'text_delta', delta: 'waiting' }
      markUsageSampled(ctx)
      yield { type: 'error', message: 'unavailable' }
    } }, ctx, { kind: 'inference', provider: 'first', model: 'primary', sampled: () => false })
    const stream = model.stream(createTestHarnessModelRequest({
      sessionId: 's', turnId: 't', requestId: 'sample', modelId: undefined, messages: [],
      cacheHint: { key: 'test', stablePrefixMessageCount: 0 },
    }))[Symbol.asyncIterator]()
    await stream.next()
    expect(() => beginModalityUsage(pluginContext('concurrent'), route)).toThrow('usage_budget')
    expect(readBackgroundUsage(db, 'business-run', 'one', 'summary').requests).toBe(0)
    await stream.next()
    await stream.next()
    expect(() => beginModalityUsage(pluginContext('fallback'), route)).toThrow('usage_budget')
    expect(read().rules[0].current.contributor).toEqual({ provider: 'first', model: 'primary', requests: 1 })
    for (const other of [{ installationId: 'two' }, { taskId: 'keywords' }, { executor: 'chat' }, { mode: 'foreground' }] as const) {
      expect(usageBudgetBlocked({ ...pluginContext('other'), ...other })).toBe(false)
    }
    restart()
    expect(usageBudgetBlocked(pluginContext('retry'))).toBe(true)
    beginUsageOperation(pluginContext('query'))?.('completed')
    expect(readAgentUsageInDatabase(db, pluginScope)).toMatchObject({ operations: 1, unmeasuredRequests: 1 })
    manageUsage(db, { action: 'pause', id, revision })
    clearAgentUsageInDatabase(db)
    expect(usageBudgetBlocked(pluginContext('retry'))).toBe(true)
    manageUsage(db, { action: 'resume', id, revision })
    const finish = beginModalityUsage(pluginContext('retry'), route)
    expect(usageBudgetBlocked(pluginContext('retry'))).toBe(true)
    clearAgentUsageInDatabase(db)
    finish?.('completed', { items: 2 })
    expect(usageBudgetBlocked(pluginContext('retry'))).toBe(false)
    expect(readBackgroundUsage(db, 'business-run', 'one', 'summary').requests).toBe(0)
  })

  it('honors measured token coverage and never treats an absent or stale balance as zero', () => {
    save({ action: 'limit', indicator: 'tokens', threshold: 200 })
    add('failed', now - 1, { usage: undefined, status: 'failed' })
    expect(usageBudgetBlocked(context())).toBe(false)
    add('settle', now)
    expect(usageBudgetBlocked(context())).toBe(true)
    expect(read().rules[0].current.metrics.unmeasuredRequests).toBe(1)
    let fresh = true
    const stop = registerUsageBalances(provider => ({ generatedAt: now, channels: [{ id: 'a', provider, name: 'one', source: 'deepseek_balance',
      status: fresh ? 'ready' : 'stale', observedAt: now, checkedAt: now, reading: { balances: [{ id: 'CNY', currency: 'CNY', amount: '1.25' }], windows: [] } }] }))
    try {
      const key = manageUsage(db, { action: 'read', providers: ['one'] }).balances[0].key
      const result = save({ indicator: 'balance', scope: { provider: 'one' }, balanceKey: key, threshold: 2 })
      expect(result.rules[1].current).toMatchObject({ value: 1.25, triggered: true })
      clearAgentUsageInDatabase(db)
      expect(read().incidents).toHaveLength(0)
      fresh = false
      expect(read().rules[1].current).toMatchObject({ value: null, triggered: false })
    } finally { stop() }
  })

  it('keeps a single delivery when workbench and assistant observe the same change', () => {
    const desktop = vi.fn(() => true), assistant = vi.fn(() => true)
    const stop = registerUsageMessenger(assistant)
    try {
      save()
      save({ delivery: 'secretary' })
      add('a', now - 500)
      add('b', now)
      const ports = { desktop, quiet: () => false, changed: vi.fn() }
      checkUsageRules(db, now, ports)
      checkUsageRules(db, now + 1, ports)
      expect(desktop).not.toHaveBeenCalled()
      expect(assistant).toHaveBeenCalledOnce()
      expect(read().incidents.map(item => item.delivery).sort()).toEqual(['record', 'secretary'])
    } finally { stop() }
  })

  it('groups summaries, respects cooldown and restores an expired rolling budget without auto-resuming a user pause', () => {
    const desktop = vi.fn(() => true)
    const ports = { desktop, quiet: () => false, changed: vi.fn() }
    save({ action: 'limit', delivery: 'summary', cooldownMinutes: 1 })
    save({ indicator: 'retries', threshold: 1, delivery: 'summary', cooldownMinutes: 1 })
    add('one', now - 1, { retry: true })
    add('two', now)
    checkUsageRules(db, now, ports)
    expect(usageBudgetBlocked(context())).toBe(true)
    expect(desktop).not.toHaveBeenCalled()
    checkUsageRules(db, now + 60000, ports)
    expect(desktop).toHaveBeenCalledOnce()
    expect(desktop).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('2 条'))
    vi.spyOn(Date, 'now').mockReturnValue(now + 600_000)
    expect(usageBudgetBlocked(context())).toBe(false)
    expect(read(now + 600_000).incidents.every(item => item.endedAt !== undefined)).toBe(true)
  })

  it('keeps the failure streak separate from retries and isolates malformed policies', () => {
    save({ indicator: 'failures' })
    db.prepare('INSERT INTO agent_usage_rules (id, revision, policy) VALUES (?, 1, ?)').run('invalid', '{')
    add('a', now - 4, { status: 'failed' })
    add('b', now - 3)
    add('c', now - 2, { status: 'failed' })
    expect(read().incidents).toHaveLength(0)
    add('d', now - 1, { status: 'failed' })
    expect(read().incidents[0].observation.value).toBe(2)
    expect(db.prepare('SELECT policy FROM agent_usage_rules WHERE id=?').pluck().get('invalid')).toBe('{')
  })

  it('limits only the selected routine and resolves the current owner without following a reused title', () => {
    db.exec(`CREATE TABLE secretary_routines(id TEXT PRIMARY KEY,session_id TEXT);
      CREATE TABLE scheduled_tasks(id TEXT PRIMARY KEY,session_id TEXT,request_key TEXT,document_json TEXT);`)
    const create = (id: string) => {
      const sessionId = 'parent-' + id
      db.prepare('INSERT INTO sessions(id,title,metadata,created_at,updated_at) VALUES (?,?,?,?,?)')
        .run(sessionId, 'routine', JSON.stringify({ workspaceContext: 'disabled', sessionProfile: 'secretary-topic' }), now, now)
      db.prepare('INSERT INTO secretary_routines VALUES(?,?)').run(id, sessionId)
      db.prepare('INSERT INTO scheduled_tasks VALUES(?,?,?,?)').run(id, sessionId, id,
        JSON.stringify({ version: 1, id, sessionId, requestKey: id, title: 'Same title', status: 'active' }))
    }
    create('one')
    create('two')
    const source = (id: string, installationId = 'original') => ({
      ...context(), operation: 'routine', trigger: 'routine' as const, workspacePath: null, installationId,
      routineKey: usageRoutineKey(installationId, id),
    })
    const first = source('one'), other = source('two')
    const choices = currentUsageRoutines(db, 'original')
    expect(choices.size).toBe(2)
    expect(choices.get(first.routineKey)?.id).toBe('one')
    save({ action: 'limit', threshold: 1, scope: { executor: 'secretary', operation: 'routine', mode: 'background', routineKey: first.routineKey } })
    add('other', now - 1, other)
    expect(usageBudgetBlocked(first)).toBe(false)
    add('original', now, first)
    expect(usageBudgetBlocked(first)).toBe(true)
    expect(usageBudgetBlocked(other)).toBe(false)
    expect(usageBudgetBlocked(source('one', 'replacement'))).toBe(false)
    const event = read().incidents[0]
    expect(readAgentUsageInDatabase(db, event.observation.query).details).toHaveLength(1)
    expect(usageNoticeRoutine(db, event.id, 'original')).toBe('one')
    expect(usageNoticeRoutine(db, event.id, 'replacement')).toBeUndefined()
    const broad = save({ scope: { operation: 'routine' } }).incidents.find(item => item.ruleId !== event.ruleId)!
    expect(usageNoticeRoutine(db, broad.id, 'original')).toBeUndefined()
    db.prepare('DELETE FROM secretary_routines WHERE id=?').run('one')
    create('replacement')
    expect(usageNoticeRoutine(db, event.id, 'original')).toBeUndefined()
    expect(usageBudgetBlocked(source('replacement'))).toBe(false)
  })

  it('leaves retired scopes inert and intact while other budgets and secretary maintenance triggers still work', () => {
    const insert = db.prepare('INSERT INTO agent_usage_rules (id, revision, policy, paused) VALUES (?, 1, ?, 1)')
    const legacy = [
      { ...policy, action: 'limit', scope: { operation: 'cache_maintenance' } },
      { ...policy, action: 'limit', indicator: 'tokens', scope: { operation: 'cache_maintenance', workspacePath: 'F:/one' } },
      { ...policy, scope: { kind: 'maintenance' } },
      { ...policy, scope: { operation: 'cache_maintenance', future: 'unrecognized' } },
    ]
    legacy.forEach((item, index) => {
      expect(() => parseCommand({ action: 'save', policy: item })).toThrow('agent_usage_policy_invalid')
      insert.run('old-' + index, JSON.stringify(item))
    })
    const observation = JSON.stringify({ query: { ...legacy[0].scope, since: now - 60_000, until: now, evidence: 'observed' },
      value: 2, triggered: true, running: 0, metrics: { ...emptyMetrics(), measuredRequests: 2 } })
    db.prepare(`INSERT INTO agent_usage_incidents
      (id,ruleId,revision,policy,openedAt,delivery,observation,latest) VALUES ('past','old-0',1,?,?,'pending',?,?)`)
      .run(JSON.stringify(legacy[0]), now, observation, observation)
    restart()
    const desktop = vi.fn(() => true)
    checkUsageRules(db, now, { desktop, quiet: () => false, changed: vi.fn() })
    expect(desktop).not.toHaveBeenCalled()
    expect(read()).toMatchObject({ rules: [], incidents: [] })
    expect(findUsageNotice(db, 'past')).toBeUndefined()
    expect(db.prepare("SELECT delivery FROM agent_usage_incidents WHERE id='past'").pluck().get()).toBe('pending')
    expect(() => manageUsage(db, { action: 'resume', id: 'old-0', revision: 1 })).toThrow('agent_usage_rule_changed')
    expect(usageBudgetBlocked(context())).toBe(false)
    const prediction = { ...context(), operation: 'prediction_auto', reservedTokens: 100 }
    expect(usageBudgetBlocked(prediction)).toBe(false)
    save({ action: 'limit', threshold: 1 })
    save({ action: 'limit', scope: { operation: 'prediction_auto' }, indicator: 'tokens', threshold: 100 })
    add('secretary', now)
    expect(read().rules).toHaveLength(2)
    expect(usageBudgetBlocked(context())).toBe(true)
    expect(usageBudgetBlocked({ ...context(), operation: 'dream' })).toBe(false)
    expect(usageBudgetBlocked(prediction)).toBe(false)
    expect(usageBudgetBlocked({ ...prediction, reservedTokens: 101 })).toBe(true)
    expect(db.prepare("SELECT policy FROM agent_usage_rules WHERE id LIKE 'old-%' AND paused=1 ORDER BY id").pluck().all())
      .toEqual(legacy.map(item => JSON.stringify(item)))
  })

  it('excludes historical maintenance from cache alerts without removing its costs from broad observations', () => {
    const usage = { inputTokens: 1000, outputTokens: 0, cacheReadInputTokens: 0 }
    for (const id of ['past-a', 'past-b']) {
      add(id, now - 100, { executor: 'system', kind: 'maintenance', trigger: 'schedule', operation: 'cache_maintenance', usage })
    }
    const cache = save({ indicator: 'cache', scope: {}, threshold: 20, minInput: 1000, minSamples: 2 })
    expect(cache.rules[0].current).toMatchObject({ value: null, triggered: false, metrics: { cacheMeasuredRequests: 0 } })
    const combined = save({ indicator: 'tokens', scope: {}, threshold: 3000 })
    expect(combined.rules[1].current).toMatchObject({ value: 2000, metrics: { measuredRequests: 2, cachedInputTokens: null } })
    expect(combined.incidents).toHaveLength(0)
    add('first', now - 10, { usage })
    add('second', now, { usage })
    expect(read().rules[0].current).toMatchObject({ value: 0, triggered: true, metrics: { cacheMeasuredRequests: 2 } })
  })
})

describe('prediction usage metering and budgets', () => {
  let db: Database.Database
  const now = new Date('2026-12-10T10:00:00Z').getTime()
  const restart = () => {
    const bytes = db.serialize()
    db.close()
    db = new Database(bytes)
    ensureAgentUsageLedger(db)
  }
  const read = () => readAgentUsageInDatabase(db, { since: now - 5, until: now + 1 }, now)
  const op = (requestId: string) => beginPredictionUsage({ database: db, requestId, kind: 'auto', workspacePath: 'E:/lab' })
  const target = { provider: 'local', model: 'alpha', pooled: false, estimatedInput: 100, maxOutput: 20 }
  const predictionRequestOverrides = {
    sessionId: 'draft', turnId: 'turn', modelId: undefined, messages: [],
    cacheHint: { key: 'test', stablePrefixMessageCount: 0 },
  } as const
  const limit = (indicator: 'requests' | 'tokens', threshold: number) => manageUsage(db, parseCommand({ action: 'save',
    policy: { scope: { operation: 'prediction_auto', workspacePath: 'E:/lab' }, indicator, threshold,
      minutes: 10, cooldownMinutes: 0, delivery: 'record', action: 'limit', enabled: true },
  }))
  async function collect(model: HarnessModel) {
    const events = []
    for await (const event of model.stream(createTestHarnessModelRequest(predictionRequestOverrides))) events.push(event.type)
    return events
  }
  const model: HarnessModel = { async *stream() {
    yield { type: 'usage', usage: { inputTokens: 100, cachedInputTokens: 70, outputTokens: 10, cacheWriteInputTokens: 9, reasoningOutputTokens: 3 }, final: true }
    yield { type: 'done' }
  } }

  beforeEach(() => {
    db = new Database(':memory:')
    ensureWorkbenchSchema(db)
    ensureAgentUsageLedger(db)
    vi.spyOn(Date, 'now').mockReturnValue(now)
  })
  afterEach(() => { db.close(); vi.restoreAllMocks() })

  it('keeps a prediction plan with its own attempts, distinguishes zero from unknown, and clears them together', async () => {
    db.prepare('INSERT INTO sessions(id,title,metadata,created_at,updated_at) VALUES (?,?,?,?,?)').run('room', 'room', '{}', now, now)
    const item = beginPredictionUsage({ database: db, requestId: 'private-key', sessionId: 'room', kind: 'manual' })
    const projection = { input: 112, reusable: 80, added: 32, reply: 8, instruction: 24, profile: 0, rules: 0,
      reference: 0, draft: 0, basis: 'verified' as const, text: 'never retain this' }
    item.plan(projection)
    await collect(item.model(model, target))
    item.finish('generated')
    const second = beginPredictionUsage({ database: db, requestId: 'other', sessionId: 'room', kind: 'manual' })
    await collect(second.model({ async *stream() {
      yield { type: 'usage', usage: { inputTokens: 20, cachedInputTokens: 0 }, final: true }
      yield { type: 'done' }
    } }, target))
    second.finish('generated')
    restart()
    const attempts = readConversationRequests(db, 'room', 'private-key')
    expect(attempts).toHaveLength(2)
    expect(attempts.find(row => row.selected)).toMatchObject({ read: 70, write: 9, input: 100, output: 10,
      estimate: { input: 112, added: 32, reusable: 80, basis: 'verified' } })
    expect(attempts.find(row => !row.selected)).toMatchObject({ read: 0, write: null, output: null })
    expect(readConversationRequests(db, 'other', 'private-key')).toEqual([])
    expect(db.serialize().includes('never retain this')).toBe(false)
    clearAgentUsageInDatabase(db)
    expect(readConversationRequests(db, 'room')).toEqual([])
  })

  it('correlates presentation with one successful operation, not with estimates or unshown attempts', async () => {
    const item = op('raw-id-never-stored')
    expect(item.blocked(200)).toBe(false)
    expect(read()).toMatchObject({ operations: 1, measuredRequests: 0, unmeasuredRequests: 0 })
    await collect(item.model(model, target))
    item.finish('generated')
    item.finish('cancelled')
    const submit = (event: string) => recordPredictionUsage('raw-id-never-stored', event, undefined, db)
    expect(() => submit('constructor')).toThrow('invalid')
    for (const event of ['shown', 'switched', 'switched', 'partial', 'accepted', 'edited', 'sent']) submit(event)
    op('disabled').finish('disabled')
    op('filtered').finish('filtered')
    op('empty').finish('empty')
    op('unused').finish('generated')
    recordPredictionUsage('unused', 'expired', undefined, db)
    restart()
    const snapshot = readAgentUsageInDatabase(db, { workspacePath: 'E:/lab' })
    expect(snapshot.predictions?.prediction_auto).toMatchObject({
      generated: 2, disabled: 1, empty: 1, filtered: 1, operations: 5, eligible: 4, started: 1, shown: 1, switched: 1, partial: 1, accepted: 1,
      edited: 1, sent: 1, expired: 1, dismissed: 0, cancelled: 0, totalTokens: 40, reasoningTokens: 3, estimatedInputTokens: 100,
      cachedInputTokens: 70, cacheCreationInputTokens: 9, measuredRequests: 1, unmeasuredRequests: 0,
    })
    expect(db.serialize().includes('raw-id-never-stored')).toBe(false)
    expect(readAgentUsageInDatabase(db, { provider: 'local' }).predictions?.prediction_auto).toMatchObject({ operations: 1, started: 1, sent: 1 })
    expect(read().details.find(row => row.status === 'completed')?.prediction).toMatchObject({ estimatedInputTokens: 100, reasoningTokens: 3 })
    expect(read().details.find(row => row.prediction?.events.includes('sent'))?.prediction?.events).toHaveLength(6)
  })

  it('isolates installs, manual input and profile runs and clears events without resurrecting stale writes', async () => {
    const id = 'same-key'
    for (const installationId of ['A', 'B']) {
      beginPredictionUsage({ database: db, kind: 'plugin', requestId: id, installationId }).finish('generated')
    }
    beginPredictionUsage({ database: db, kind: 'profile', requestId: id }).finish('generated')
    beginPredictionUsage({ database: db, kind: 'manual', requestId: id }).finish('generated')
    recordPredictionUsage(id, 'shown', 'A', db)
    recordPredictionUsage(id, 'dismissed', 'A', db)
    recordPredictionUsage(id, 'accepted', 'B', db)
    expect(read().predictions).toMatchObject({
      prediction_plugin: { dismissed: 1, accepted: 0, shown: 1 }, prediction_manual: { shown: 0 }, prediction_profile: { shown: 0 },
    })
    const old = op('old')
    clearAgentUsageInDatabase(db)
    recordPredictionUsage(id, 'shown', undefined, db)
    await collect(old.model(model, target))
    old.finish('generated')
    expect(read().details).toHaveLength(0)
  })

  it('checks token reservations before selection, while running, and after receipt with no cache assumptions', async () => {
    limit('tokens', 200)
    const scope = { database: db, workspacePath: 'E:/lab', kind: 'auto' as const, requestId: 'preview' }
    const changes = () => db.prepare('SELECT total_changes()').pluck().get()
    const before = changes()
    expect(budgetBlockedForPrediction(scope, 300, 20)).toBe(true)
    expect(budgetBlockedForPrediction(scope, 100, 20)).toBe(false)
    expect(changes()).toBe(before)
    const first = op('pooled')
    const second = op('race')
    expect(first.blocked(180, 20)).toBe(false)
    expect(first.blocked(181, 20)).toBe(true)
    expect(first.blocked(null, 20)).toBe(true)
    expect(first.blocked(100)).toBe(true)
    const queued = first.model({ async *stream(input) {
      yield { type: 'text_delta', delta: 'waiting' }
      noteCredentialSubmission(input)
      yield { type: 'text_delta', delta: 'issued' }
      yield* model.stream(input)
    } }, { ...target, pooled: true }).stream(createTestHarnessModelRequest(predictionRequestOverrides))[Symbol.asyncIterator]()
    await queued.next()
    expect(read().unmeasuredRequests).toBe(0)
    expect(second.blocked(70, 20)).toBe(true)
    expect(second.blocked(60, 20)).toBe(false)
    await queued.next()
    expect(read().unmeasuredRequests).toBe(1)
    expect(second.blocked(70, 20)).toBe(true)
    expect(second.blocked(60, 20)).toBe(false)
    while (!(await queued.next()).done) { /* drain */ }
    first.finish('generated')
    expect(second.blocked(140, 20)).toBe(false)
    expect(second.blocked(141, 20)).toBe(true)
    second.finish('budget')
    expect(read().predictions?.prediction_auto).toMatchObject({ operations: 2, started: 1, budget: 1, totalTokens: 40 })
  })

  it('checks permission and budget at each credential and drops denied or cancelled waits', async () => {
    const assertCurrent = vi.fn()
    const pooled: HarnessModel = { async *stream(input) {
      noteCredentialSubmission(input)
      noteCredentialSubmission(input)
      yield* model.stream(input)
    } }
    const first = op('retry')
    await collect(first.model(pooled, { ...target, pooled: true, assertCurrent }))
    first.finish('generated')
    expect(assertCurrent).toHaveBeenCalledTimes(3)
    restart()
    expect(read().predictions?.prediction_auto).toMatchObject({
      operations: 1, started: 1, retries: 1, measuredRequests: 1, unmeasuredRequests: 1, estimatedInputTokens: 200, estimatedRequests: 2,
    })
    limit('requests', 3)
    const retry = op('over-limit')
    await expect(collect(retry.model(pooled, { ...target, pooled: true }))).rejects.toThrow('usage_budget')
    retry.finish('budget')
    expect(read()).toMatchObject({ measuredRequests: 1, unmeasuredRequests: 2, retries: 1 })
    limit('tokens', 500)
    expect(op('guard').blocked(1, 1)).toBe(true)
    expect(beginPredictionUsage({ database: db, kind: 'manual', requestId: 'manual' }).blocked(100, 20)).toBe(false)

    clearAgentUsageInDatabase(db)
    const { id, revision } = manageUsage(db, { action: 'read' }).rules[0]
    manageUsage(db, { action: 'remove', id, revision })
    const { id: id2, revision: rev2 } = manageUsage(db, { action: 'read' }).rules[0]
    manageUsage(db, { action: 'remove', id: id2, revision: rev2 })
    let submitted = false
    const item = op('stale')
    let allowed = true
    const promise = collect(item.model({ async *stream(input) {
      allowed = false
      noteCredentialSubmission(input)
      submitted = true
      yield* model.stream(input)
    } }, { ...target, pooled: true, assertCurrent: () => { if (!allowed) throw new Error('revoked') } }))
    await expect(promise).rejects.toThrow('revoked')
    item.finish('denied')
    const waiting = op('cancel')
    await collect(waiting.model({ async *stream() { yield { type: 'done', finishReason: 'cancelled' } } }, { ...target, pooled: true }))
    waiting.finish('cancelled')
    expect(submitted).toBe(false)
    expect(read().predictions?.prediction_auto).toMatchObject({ denied: 1, cancelled: 1, started: 0, measuredRequests: 0, unmeasuredRequests: 0 })
  })
})
