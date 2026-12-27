// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessSessionSnapshot, JsonObject } from '@hongbaoshu/harness-core'
import {
  applyOrchestratorSettingsUpdate,
  DEFAULT_ORCHESTRATOR_SETTINGS,
  normalizeOrchestratorSettings,
  readSessionOrchestratorConfig,
  resolveDefaultOrchestratorModelSlot,
  SESSION_ORCHESTRATOR_METADATA_KEY,
} from '@shared/agents/orchestratorSettings'
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import {
  EXIT_PLAN_MODE_TOOL_NAME,
  parseRequestOrchestratorReviewArgs,
  REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
} from '@shared/chat/chatOrchestratorTools'
import { readDiscoveryPreferences } from '@shared/extensions/pluginDiscovery'
import { PLUGIN_MARKETPLACE_CATALOG, searchPluginMarketplaceCatalog } from '@shared/extensions/pluginMarketplaceCatalog'

const authority = vi.hoisted(() => ({ generation: 0 }))
const docRuntime = vi.hoisted(() => ({ prepareForSkill: vi.fn() }))
vi.mock('../../tools/programmatic/programmatic-runtime', () => ({ runProgrammaticCode: vi.fn() }))
vi.mock('../../persistence/session-runtime-authority-lifecycle', () => ({
  registerMainSessionRuntimeAuthorityRevoker: vi.fn(),
  getMainSessionRuntimeAuthorityGeneration: () => authority.generation,
}))
vi.mock('../../workspace/files/document-runtime', async (original) => ({
  ...await original<typeof import('../../workspace/files/document-runtime')>(),
  getDocumentRuntimeService: () => docRuntime,
}))

import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { marketplaceInventory } from '../agents/marketplace-inventory'
import { projectExternalPromptSegments } from '../prompts/effective-prompt-segments'
import { buildOrchestratorExternalContext, createOrchestratorContextLifecycle } from './orchestrator-context'
import {
  createHbsHarnessOrchestratorToolResolver,
  createOrchestratorExecutionMonitor,
  ORCHESTRATOR_CONSECUTIVE_FAILURE_REVIEW_THRESHOLD,
  ORCHESTRATOR_PERIODIC_REVIEW_ROUND_THRESHOLD,
  ORCHESTRATOR_READ_ONLY_BLOCKED_SESSION_TOOLS,
  ORCHESTRATOR_READ_ONLY_FILE_TOOLS,
  projectHbsHarnessOrchestratorToolDefinitions,
  readOrchestratorPhaseFromAssistantMetadata,
  readTurnOrchestratorPhaseFromDatabase,
  readTurnOrchestratorStateFromDatabase,
  resolveActiveOrchestratorTurnConfig,
} from './orchestrator-tools'
import { createHbsProgrammaticCatalog, projectToolAccessDefinitions } from './programmatic-catalog'
import { createHbsHarnessProgrammaticTools } from './programmatic-tools'
import { createHbsHarnessSkillToolResolver } from './skill-tools'
import { turnModelPreference } from '../../persistence/session-generation'
import { discoverTurnTools } from './tool-discovery'

const cleanup: Array<() => void> = []

function makeSessionSnapshot(): HarnessSessionSnapshot {
  return {
    schemaVersion: 1,
    id: 's',
    revision: 0,
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    contextCheckpoints: [],
    turns: [{ id: 't', status: 'running', inputMessageId: 'u', outputMessageIds: [], startedAt: 1 }],
  }
}

describe('orchestrator lifecycle, settings, and monitoring', () => {
  afterEach(() => {
    cleanup.splice(0).forEach((fn) => fn())
  })

  it('replays only retained stage boundaries and restores the accepted plan when its tool transaction is compacted', () => {
  const plan = 'Write the verified result to the workspace.'
  const config = { phase: 'executing', modelSlotSource: 'global_settings', readOnlyEnforced: false,
    activeToolName: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME, handoffDepth: 1, plan } as const
  const signal = new AbortController().signal
  const session: HarnessSessionSnapshot = { ...makeSessionSnapshot(), messages: [
    { id: 'u', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'start' }] },
    { id: 'p', role: 'assistant', createdAt: 2, content: [], toolCalls: [
      { id: 'call-plan', name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan }, argumentsJson: JSON.stringify({ plan }) },
    ] },
    { id: 'r', role: 'tool', createdAt: 3, content: [{ type: 'text', text: 'accepted' }],
      toolResult: { callId: 'call-plan', toolName: EXIT_PLAN_MODE_TOOL_NAME, status: 'completed', isError: false } },
    { id: 'a', role: 'assistant', createdAt: 4, content: [{ type: 'text', text: 'handoff' }] },
  ], turns: [
    { id: 'planner', status: 'completed', inputMessageId: 'u', outputMessageIds: ['p', 'r', 'a'], startedAt: 1 },
    { id: 'executor', status: 'running', inputMessageId: 'u', outputMessageIds: [], startedAt: 5, continuationOf: 'planner' },
  ] }
  const run = createOrchestratorContextLifecycle(config)
  const context = run.beforeTurn({ sessionId: 's', turnId: 'executor', session, signal })
  const timeline = { sourceMessageCount: 4, project: (n: number) => n }
  const visible = run.projectContext({ context, messages: session.messages, messageTimeline: timeline })
  expect(visible[0]?.content[0]).toMatchObject({ text: expect.stringContaining('call-plan') })
  expect(visible[0]?.content[0]).not.toMatchObject({ text: expect.stringContaining(plan) })
  expect(JSON.stringify(visible)).not.toContain(plan)
  expect(context[0]?.metadata?.plan).toBe(plan)
  const checkpoint = { requestId: 'original', messageIds: ['u','p','r','a'], contextCheckpointIds: [],
    modelTurn: 1, attempt: 1, context }
  const retrySession: HarnessSessionSnapshot = { ...session, turns: [session.turns[0]!,
    { ...session.turns[1]!, status: 'failed', samplingCheckpoint: checkpoint },
    { id: 'retry', status: 'running', inputMessageId: 'u', outputMessageIds: [], startedAt: 6, retryOf: 'original' },
  ] }
  const reopened = createOrchestratorContextLifecycle(config)
  expect(reopened.beforeTurn({ sessionId: 's', turnId: 'retry', session: retrySession, signal })).toEqual([])
  expect(reopened.projectContext({ context, messages: session.messages, messageTimeline: timeline })).toEqual(visible)
  const summary = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'summary' }] }]
  const cut = { sourceMessageCount: 4, project: () => 1 }
  const restored = reopened.projectContext({ context, messages: summary, messageTimeline: cut })
  expect(restored).toHaveLength(1)
  expect(restored[0]).toMatchObject({ content: [{ text: expect.stringContaining(plan) }], metadata: { projectedMessageIndex: 1 } })
  const missingAnchor = { ...context[0]!, metadata: { ...context[0]!.metadata, anchorMessageId: 'omitted-on-fork' } }
  const unanchored = reopened.projectContext({ context: [missingAnchor], messages: summary, messageTimeline: cut })
  expect(unanchored).toHaveLength(1)
  expect(unanchored[0]?.content[0]).toMatchObject({ text: expect.stringContaining(plan) })

  const next = createOrchestratorContextLifecycle({ ...config, plan: 'A new plan' })
  const nextSession: HarnessSessionSnapshot = { ...retrySession, messages: [...session.messages,
    { id: 'new', role: 'user', content: [{ type: 'text', text: 'next' }], createdAt: 7 }],
    turns: [...retrySession.turns, { id: 'next', status: 'running', startedAt: 8, inputMessageId: 'new', outputMessageIds: [] }] }
  const newContext = next.beforeTurn({ sessionId: 's', turnId: 'next', session: nextSession, signal })
  const afterCut = next.projectContext({ context: newContext, messages: [...summary, nextSession.messages.at(-1)!],
    messageTimeline: { sourceMessageCount: 5, project: count => count <= 4 ? 1 : 2 } })
  expect(afterCut).toHaveLength(1)
  expect(afterCut[0]?.content[0]).toMatchObject({ text: expect.stringContaining('A new plan') })
})

describe('orchestrator settings contracts & normalization', () => {
  it('normalizes untrusted inputs safely and applies partial patches without clobbering sibling slots', () => {
    expect(normalizeOrchestratorSettings(null)).toEqual(DEFAULT_ORCHESTRATOR_SETTINGS)
    expect(normalizeOrchestratorSettings({
      orchestratorModel: { provider: '  google  ', model: ' gemini-4-carbon ', thinkingTier: 'high', speedTier: 'fast' },
      executorModel: { provider: 'google', model: 'gemini-4-neon', thinkingTier: 'bogus', speedTier: 'invalid-speed' },
    })).toEqual({
      version: 1,
      orchestratorModel: { provider: 'google', model: 'gemini-4-carbon', thinkingTier: 'high', speedTier: 'fast' },
      executorModel: { provider: 'google', model: 'gemini-4-neon' },
    })

    const initial = normalizeOrchestratorSettings({
      orchestratorModel: { provider: 'google', model: 'gemini-4-carbon', thinkingTier: 'high', speedTier: 'fast' },
    })
    const updated = applyOrchestratorSettingsUpdate(initial, {
      executorModel: { provider: 'openai', model: 'gpt-6.1-terra', thinkingTier: 'xhigh', speedTier: 'flex' },
    })
    expect(updated).toEqual({
      version: 1,
      orchestratorModel: { provider: 'google', model: 'gemini-4-carbon', thinkingTier: 'high', speedTier: 'fast' },
      executorModel: { provider: 'openai', model: 'gpt-6.1-terra', thinkingTier: 'xhigh', speedTier: 'flex' },
    })

    expect(readSessionOrchestratorConfig({
      [SESSION_ORCHESTRATOR_METADATA_KEY]: {
        enabled: true,
        orchestratorModel: { provider: 'anthropic', model: 'claude-opus-4-6', thinkingTier: 'max' },
      },
    })).toEqual({
      version: 1,
      enabled: true,
      orchestratorModel: { provider: 'anthropic', model: 'claude-opus-4-6', thinkingTier: 'max' },
    })
    expect(readSessionOrchestratorConfig({})).toBeNull()
  })
})

describe('resolveActiveOrchestratorTurnConfig', () => {
  const globalSettings = normalizeOrchestratorSettings({
    orchestratorModel: { provider: 'google', model: 'gemini-4-carbon', thinkingTier: 'high', speedTier: 'fast' },
    executorModel: { provider: 'google', model: 'gemini-4-neon', thinkingTier: 'xhigh', speedTier: 'flex' },
  })

  it('prefers session override -> global settings -> session fallback in planning and forces readOnlyEnforced', () => {
    const overridden = resolveActiveOrchestratorTurnConfig({
      sessionMetadata: {
        [SESSION_ORCHESTRATOR_METADATA_KEY]: {
          version: 1,
          enabled: true,
          orchestratorModel: { provider: 'anthropic', model: 'claude-opus-4-6', thinkingTier: 'max' },
        },
      },
      orchestratorSettings: globalSettings,
      fallbackProvider: 'openai',
      fallbackModel: 'gpt-6',
      fallbackThinkingTier: 'mid',
    })
    expect(overridden).toMatchObject({
      phase: 'planning',
      provider: 'anthropic',
      model: 'claude-opus-4-6',
      thinkingTier: 'max',
      modelSlotSource: 'session_override',
      readOnlyEnforced: true,
      activeToolName: EXIT_PLAN_MODE_TOOL_NAME,
    })

    const sameModelSessionOverride = resolveActiveOrchestratorTurnConfig({
      sessionMetadata: {
        [SESSION_ORCHESTRATOR_METADATA_KEY]: {
          version: 1,
          enabled: true,
          orchestratorModel: { provider: 'google', model: 'gemini-4-carbon', thinkingTier: 'xhigh' },
        },
      },
      orchestratorSettings: globalSettings,
    })
    expect(sameModelSessionOverride).toMatchObject({
      phase: 'planning',
      provider: 'google',
      model: 'gemini-4-carbon',
      thinkingTier: 'xhigh',
      speedTier: 'fast',
      modelSlotSource: 'session_override',
    })

    const fromGlobal = resolveActiveOrchestratorTurnConfig({
      sessionMetadata: {
        [SESSION_ORCHESTRATOR_METADATA_KEY]: { version: 1, enabled: true, orchestratorModel: null },
      },
      orchestratorSettings: globalSettings,
      fallbackProvider: 'openai',
      fallbackModel: 'gpt-6',
      fallbackThinkingTier: 'low',
    })
    expect(fromGlobal).toMatchObject({
      phase: 'planning',
      provider: 'google',
      model: 'gemini-4-carbon',
      thinkingTier: 'high',
      speedTier: 'fast',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: true,
    })

    const executingFromGlobal = resolveActiveOrchestratorTurnConfig({
      sessionMetadata: {
        [SESSION_ORCHESTRATOR_METADATA_KEY]: { version: 1, enabled: true, orchestratorModel: null },
      },
      orchestratorSettings: globalSettings,
      orchestratorContinuation: {
        fromTurnId: 'turn-1',
        phase: 'executing',
        plan: 'Apply changes.',
        handoffDepth: 1,
      },
    })
    expect(executingFromGlobal).toMatchObject({
      phase: 'executing',
      provider: 'google',
      model: 'gemini-4-neon',
      thinkingTier: 'xhigh',
      speedTier: 'flex',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: false,
    })

    const fallback = resolveActiveOrchestratorTurnConfig({
      sessionMetadata: {
        [SESSION_ORCHESTRATOR_METADATA_KEY]: { version: 1, enabled: true, orchestratorModel: null },
      },
      orchestratorSettings: DEFAULT_ORCHESTRATOR_SETTINGS,
      fallbackProvider: 'openai',
      fallbackModel: 'gpt-6',
      fallbackThinkingTier: 'low',
    })
    expect(fallback).toMatchObject({
      phase: 'planning',
      provider: 'openai',
      model: 'gpt-6',
      thinkingTier: 'low',
      modelSlotSource: 'session_fallback',
      readOnlyEnforced: true,
    })

    const candidates = [
      { provider: 'google', model: 'gemini-4-neon', supportedThinkingTiers: ['low', 'mid', 'high'] as const },
      { provider: 'google', model: 'gemini-4-carbon', supportedThinkingTiers: ['low', 'mid', 'high'] as const },
    ]
    expect(resolveDefaultOrchestratorModelSlot('orchestrator', candidates)).toEqual({
      provider: 'google',
      model: 'gemini-4-carbon',
      thinkingTier: 'high',
    })
    expect(resolveDefaultOrchestratorModelSlot('executor', candidates)).toEqual({
      provider: 'google',
      model: 'gemini-4-neon',
      thinkingTier: 'default',
    })

    const fromCandidatesPlanning = resolveActiveOrchestratorTurnConfig({
      sessionMetadata: {
        [SESSION_ORCHESTRATOR_METADATA_KEY]: { version: 1, enabled: true, orchestratorModel: null },
      },
      orchestratorSettings: DEFAULT_ORCHESTRATOR_SETTINGS,
      defaultCandidates: candidates,
    })
    expect(fromCandidatesPlanning).toMatchObject({
      phase: 'planning',
      provider: 'google',
      model: 'gemini-4-carbon',
      thinkingTier: 'high',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: true,
    })

    const fromCandidatesExecuting = resolveActiveOrchestratorTurnConfig({
      sessionMetadata: {
        [SESSION_ORCHESTRATOR_METADATA_KEY]: { version: 1, enabled: true, orchestratorModel: null },
      },
      orchestratorSettings: DEFAULT_ORCHESTRATOR_SETTINGS,
      defaultCandidates: candidates,
      orchestratorContinuation: {
        fromTurnId: 'turn-1',
        phase: 'executing',
        plan: 'Apply changes.',
        handoffDepth: 1,
      },
    })
    expect(fromCandidatesExecuting).toMatchObject({
      phase: 'executing',
      provider: 'google',
      model: 'gemini-4-neon',
      thinkingTier: 'mid',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: false,
    })
  })

  it('routes executing phase to executorModel with readOnlyEnforced=false and review back to orchestrator with readOnlyEnforced=true', () => {
    const metadata = {
      [SESSION_ORCHESTRATOR_METADATA_KEY]: { version: 1, enabled: true, orchestratorModel: null },
    }
    const executing = resolveActiveOrchestratorTurnConfig({
      sessionMetadata: metadata,
      orchestratorSettings: globalSettings,
      orchestratorContinuation: {
        fromTurnId: 'turn-1',
        phase: 'executing',
        plan: '1. Edit foo.ts\n2. Run vitest',
        handoffDepth: 1,
      },
    })
    expect(executing).toMatchObject({
      phase: 'executing',
      provider: 'google',
      model: 'gemini-4-neon',
      thinkingTier: 'xhigh',
      readOnlyEnforced: false,
      activeToolName: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
      handoffDepth: 1,
      plan: '1. Edit foo.ts\n2. Run vitest',
    })

    const review = resolveActiveOrchestratorTurnConfig({
      sessionMetadata: metadata,
      orchestratorSettings: globalSettings,
      orchestratorContinuation: {
        fromTurnId: 'turn-2',
        phase: 'review',
        plan: '1. Edit foo.ts',
        reviewReport: 'Typecheck failed twice on foo.ts.',
        handoffDepth: 2,
      },
    })
    expect(review).toMatchObject({
      phase: 'review',
      provider: 'google',
      model: 'gemini-4-carbon',
      thinkingTier: 'high',
      readOnlyEnforced: true,
      activeToolName: EXIT_PLAN_MODE_TOOL_NAME,
      handoffDepth: 2,
      reviewReport: 'Typecheck failed twice on foo.ts.',
    })
  })

  it('returns null for disabled sessions, delegated subagents, and manual compaction', () => {
    const metadata = {
      [SESSION_ORCHESTRATOR_METADATA_KEY]: { version: 1, enabled: true, orchestratorModel: null },
    }
    expect(resolveActiveOrchestratorTurnConfig({
      sessionMetadata: { [SESSION_ORCHESTRATOR_METADATA_KEY]: { version: 1, enabled: false } },
      orchestratorSettings: globalSettings,
    })).toBeNull()
    expect(resolveActiveOrchestratorTurnConfig({
      sessionMetadata: metadata,
      orchestratorSettings: globalSettings,
      isDelegatedAgentTask: true,
    })).toBeNull()
    expect(resolveActiveOrchestratorTurnConfig({
      sessionMetadata: metadata,
      orchestratorSettings: globalSettings,
      isManualCompaction: true,
    })).toBeNull()
  })
})

describe('orchestrator tool resolver, protocol context, and phase metadata recovery', () => {
  it('exposes only the phase-appropriate tool, validates args, enforces authority generation, and invokes callbacks', async () => {
    authority.generation = 3
    const onPlanSubmitted = vi.fn()
    const onReviewRequested = vi.fn()
    const signal = new AbortController().signal

    expect(projectHbsHarnessOrchestratorToolDefinitions(undefined)).toEqual([])
    expect(projectHbsHarnessOrchestratorToolDefinitions('planning').map((t) => t.name)).toEqual([EXIT_PLAN_MODE_TOOL_NAME])
    expect(projectHbsHarnessOrchestratorToolDefinitions('executing').map((t) => t.name)).toEqual([REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME])

    const planningResolver = createHbsHarnessOrchestratorToolResolver({
      sessionId: 's',
      turnId: 't',
      runtimeAuthorityGeneration: 3,
      phase: 'planning',
      onPlanSubmitted,
    })
    const planningTools = await planningResolver({ sessionId: 's', turnId: 't', session: makeSessionSnapshot(), signal })
    expect(planningTools.map((tool) => tool.name)).toEqual([EXIT_PLAN_MODE_TOOL_NAME])
    let callSeq = 0
    const runPlanning = (args: JsonObject) => planningTools[0]!.execute({
      sessionId: 's',
      turnId: 't',
      modelTurn: 1,
      callId: `call-${++callSeq}`,
      arguments: args,
      signal,
    })

    expect(await runPlanning({ plan: '   ' })).toMatchObject({ status: 'failed' })
    expect(onPlanSubmitted).not.toHaveBeenCalled()
    expect(await runPlanning({ plan: 'Edit bar.ts and run unit tests.' })).toMatchObject({ status: 'completed' })
    expect(onPlanSubmitted).toHaveBeenCalledExactlyOnceWith('Edit bar.ts and run unit tests.')

    const executingResolver = createHbsHarnessOrchestratorToolResolver({
      sessionId: 's',
      turnId: 't',
      runtimeAuthorityGeneration: 3,
      phase: 'executing',
      onReviewRequested,
    })
    const executingTools = await executingResolver({ sessionId: 's', turnId: 't', session: makeSessionSnapshot(), signal })
    expect(executingTools.map((tool) => tool.name)).toEqual([REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME])
    const runReview = (args: JsonObject) => executingTools[0]!.execute({
      sessionId: 's',
      turnId: 't',
      modelTurn: 1,
      callId: `call-${++callSeq}`,
      arguments: args,
      signal,
    })

    expect(await runReview({ report: '' })).toMatchObject({ status: 'failed' })
    expect(await runReview({ report: 'Schema mismatch found.' })).toMatchObject({ status: 'completed' })
    expect(onReviewRequested).toHaveBeenCalledExactlyOnceWith('Schema mismatch found.', undefined)
    expect(await runReview({ report: 'Tests failed twice.', reason: 'verification_failed' })).toMatchObject({ status: 'completed' })
    expect(onReviewRequested).toHaveBeenLastCalledWith('Tests failed twice.', 'verification_failed')
    expect(parseRequestOrchestratorReviewArgs({ report: 'Ok', reason: 'progress_review' })).toEqual({
      report: 'Ok',
      reason: 'progress_review',
    })
    expect(parseRequestOrchestratorReviewArgs({ report: 'Bad', reason: 'not_a_reason' })).toBeNull()
    expect(ORCHESTRATOR_READ_ONLY_FILE_TOOLS.has('generate_image')).toBe(true)
    expect(ORCHESTRATOR_READ_ONLY_BLOCKED_SESSION_TOOLS.has('schedule')).toBe(true)

    authority.generation = 4
    expect(await runReview({ report: 'Late review after generation bump.' })).toMatchObject({ status: 'failed' })
    expect(onReviewRequested).toHaveBeenCalledTimes(2)
  })

  it('builds distinct phase external contexts and recovers turn state from assistant metadata and sampling checkpoints', () => {
    const planContext = buildOrchestratorExternalContext({
      phase: 'planning',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: true,
      activeToolName: EXIT_PLAN_MODE_TOOL_NAME,
      handoffDepth: 0,
    })
    expect(planContext[0]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('exit_plan_mode'),
    })
    expect(planContext[1]?.metadata).toMatchObject({
      source: 'hbs-orchestrator',
      phase: 'planning',
      handoffDepth: 0,
    })

    const execContext = buildOrchestratorExternalContext({
      phase: 'executing',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: false,
      activeToolName: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
      handoffDepth: 1,
      plan: 'Step A then Step B',
    })
    expect(execContext[1]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Step A then Step B'),
    })
    expect(execContext[1]?.metadata).toMatchObject({
      source: 'hbs-orchestrator',
      phase: 'executing',
      handoffDepth: 1,
      plan: 'Step A then Step B',
    })

    const reviewContext = buildOrchestratorExternalContext({
      phase: 'review',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: true,
      activeToolName: EXIT_PLAN_MODE_TOOL_NAME,
      handoffDepth: 2,
      plan: 'Step A',
      reviewReport: 'Blocked on Step A',
      reviewReason: 'verification_failed',
    })
    expect(reviewContext[1]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Blocked on Step A'),
    })
    expect(reviewContext[1]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('测试或校验连续失败'),
    })

    expect(readOrchestratorPhaseFromAssistantMetadata({
      providerStats: { source: 'hbs-orchestrator', phase: 'executing' },
    })).toBe('executing')
    expect(readOrchestratorPhaseFromAssistantMetadata({
      harnessCoreMessageV1: {
        metadata: {
          hbsProviderMessageMetadataV1: {
            metadata: { providerStats: { source: 'hbs-orchestrator', phase: 'review' } },
          },
        },
      },
    })).toBe('review')

    // Minimal table without sampling_checkpoint_json still falls back cleanly.
    const minimalDb = new Database(':memory:')
    cleanup.push(() => minimalDb.close())
    minimalDb.exec(`
      CREATE TABLE hbs_harness_core_turns (session_id TEXT, turn_id TEXT, assistant_message_id TEXT);
      CREATE TABLE messages (session_id TEXT, id TEXT, metadata TEXT);
    `)
    minimalDb.prepare('INSERT INTO hbs_harness_core_turns VALUES (?, ?, ?)').run('s1', 't-exec', 'msg-1')
    minimalDb.prepare('INSERT INTO messages VALUES (?, ?, ?)').run(
      's1',
      'msg-1',
      JSON.stringify({ providerStats: { source: 'hbs-orchestrator', phase: 'executing' } }),
    )
    expect(readTurnOrchestratorPhaseFromDatabase(minimalDb, 's1', 't-exec')).toBe('executing')
    expect(readTurnOrchestratorPhaseFromDatabase(minimalDb, 's1', 'missing')).toBeUndefined()

    // Full table recovers plan, reviewReport, reviewReason, and handoffDepth from sampling_checkpoint_json.
    const fullDb = new Database(':memory:')
    cleanup.push(() => fullDb.close())
    fullDb.exec(`
      CREATE TABLE hbs_harness_core_turns (session_id TEXT, turn_id TEXT, turn_ordinal INTEGER, assistant_message_id TEXT, sampling_checkpoint_json TEXT);
      CREATE TABLE messages (session_id TEXT, id TEXT, metadata TEXT);
    `)
    fullDb.prepare('INSERT INTO hbs_harness_core_turns VALUES (?, ?, ?, ?, ?)').run(
      's1',
      't-review',
      2,
      'msg-2',
      JSON.stringify({ context: reviewContext }),
    )
    fullDb.prepare('INSERT INTO messages VALUES (?, ?, ?)').run(
      's1',
      'msg-2',
      JSON.stringify({ orchestratorPhase: 'review' }),
    )
    expect(readTurnOrchestratorStateFromDatabase(fullDb, 's1', 't-review')).toEqual({
      phase: 'review',
      handoffDepth: 2,
      plan: 'Step A',
      reviewReport: 'Blocked on Step A',
      reviewReason: 'verification_failed',
    })
  })

  it('monitors mid-turn steering, consecutive verification failures, and long-task periodic review', () => {
    const signal = new AbortController().signal

    // 1. Mid-execution human steering triggers model_step handback and guarantees fallback review handoff; delegated steering is ignored.
    const steeringMonitor = createOrchestratorExecutionMonitor({
      phase: 'executing',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: false,
      activeToolName: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
      handoffDepth: 1,
      plan: 'Original plan',
    })
    const delegatedOnlySession: HarnessSessionSnapshot = {
      ...makeSessionSnapshot(),
      messages: [
        { id: 'u', role: 'user', content: [{ type: 'text', text: 'Start' }], createdAt: 1 },
        {
          id: 'agent-steer-1',
          role: 'user',
          content: [{ type: 'text', text: 'Subagent note' }],
          createdAt: 2,
          metadata: { delegatedAgentMessage: { senderSessionId: 'child', taskId: 't1', executionId: 'e1' } },
        },
      ],
      turns: [{ id: 't', status: 'running', inputMessageId: 'u', steeringMessageIds: ['agent-steer-1'], outputMessageIds: [], startedAt: 1 }],
    }
    expect(steeringMonitor.beforeModelRequest({ sessionId: 's', turnId: 't', session: delegatedOnlySession, signal })).toEqual([])

    const humanSteeredSession: HarnessSessionSnapshot = {
      ...delegatedOnlySession,
      messages: [
        ...delegatedOnlySession.messages,
        { id: 'human-steer-1', role: 'user', content: [{ type: 'text', text: 'Also add flag X' }], createdAt: 3 },
      ],
      turns: [{ id: 't', status: 'running', inputMessageId: 'u', steeringMessageIds: ['agent-steer-1', 'human-steer-1'], outputMessageIds: [], startedAt: 1 }],
    }
    const steeringEntries = steeringMonitor.beforeModelRequest({ sessionId: 's', turnId: 't', session: humanSteeredSession, signal })
    expect(steeringEntries).toHaveLength(1)
    expect(steeringEntries[0]).toMatchObject({
      id: 'orchestrator-steering-handback',
      metadata: { placement: 'model_step', sourceMessageCount: 3 },
    })
    // Even without an explicit request_orchestrator_review tool call, Host guarantees handback to review.
    expect(steeringMonitor.resolveTurnHandoff({
      turnId: 't',
      completed: true,
      aborted: false,
      assistantResponseText: 'Paused after step 1.',
    })).toEqual({
      fromTurnId: 't',
      phase: 'review',
      plan: 'Original plan',
      reviewReport: 'Paused after step 1.',
      reviewReason: 'user_steering',
      handoffDepth: 2,
    })

    // 2. Human steering in planning invalidates any previously submitted plan and unlocks handoff state.
    const planningMonitor = createOrchestratorExecutionMonitor({
      phase: 'planning',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: true,
      activeToolName: EXIT_PLAN_MODE_TOOL_NAME,
      handoffDepth: 0,
    })
    planningMonitor.recordPlanSubmitted('Stale plan')
    expect(planningMonitor.isHandoffCommitted()).toBe(true)
    const replanEntries = planningMonitor.beforeModelRequest({ sessionId: 's', turnId: 't', session: humanSteeredSession, signal })
    expect(replanEntries[0]?.id).toBe('orchestrator-steering-replan')
    expect(planningMonitor.isHandoffCommitted()).toBe(false)
    expect(planningMonitor.resolveTurnHandoff({ turnId: 't', completed: true, aborted: false, assistantResponseText: 'Answered.' })).toBeUndefined()

    // 3. Consecutive failures: benign rg exit_code=1 does not trigger; two consecutive vitest exit_code=1 rounds trigger verification_failed prompt.
    const failureMonitor = createOrchestratorExecutionMonitor({
      phase: 'executing',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: false,
      activeToolName: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
      handoffDepth: 1,
      plan: 'Fix tests',
    })
    const makeCommandRound = (index: number, cmd: string, exitCode: number): HarnessSessionSnapshot['messages'] => ([
      {
        id: `a-${index}`,
        role: 'assistant',
        content: [],
        createdAt: index * 10,
        toolCalls: [{ id: `c-${index}`, name: 'exec_command', arguments: { cmd }, argumentsJson: JSON.stringify({ cmd }) }],
      },
      {
        id: `tr-${index}`,
        role: 'tool',
        content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'completed', data: { exit_code: exitCode } }) }],
        createdAt: index * 10 + 1,
        toolResult: { callId: `c-${index}`, toolName: 'exec_command', status: 'completed', isError: false },
      },
    ])
    const rgRounds = [...makeCommandRound(1, 'rg missing_symbol src/', 1), ...makeCommandRound(2, 'git grep missing src/', 1)]
    const rgSession: HarnessSessionSnapshot = {
      ...makeSessionSnapshot(),
      messages: [{ id: 'u', role: 'user', content: [{ type: 'text', text: 'Go' }], createdAt: 1 }, ...rgRounds],
      turns: [{ id: 't', status: 'running', inputMessageId: 'u', outputMessageIds: rgRounds.map(m => m.id), startedAt: 1 }],
    }
    expect(failureMonitor.beforeModelRequest({ sessionId: 's', turnId: 't', session: rgSession, signal })).toEqual([])

    const failedTestRounds = Array.from(
      { length: ORCHESTRATOR_CONSECUTIVE_FAILURE_REVIEW_THRESHOLD },
      (_, idx) => makeCommandRound(idx + 3, 'npx vitest run foo.test.ts', 1),
    ).flat()
    const failedSession: HarnessSessionSnapshot = {
      ...makeSessionSnapshot(),
      messages: [{ id: 'u', role: 'user', content: [{ type: 'text', text: 'Go' }], createdAt: 1 }, ...rgRounds, ...failedTestRounds],
      turns: [{ id: 't', status: 'running', inputMessageId: 'u', outputMessageIds: [...rgRounds, ...failedTestRounds].map(m => m.id), startedAt: 1 }],
    }
    const failureEntries = failureMonitor.beforeModelRequest({ sessionId: 's', turnId: 't', session: failedSession, signal })
    expect(failureEntries).toHaveLength(1)
    expect(failureEntries[0]?.id).toBe('orchestrator-failure-handback')

    // 4. Long-task periodic progress review after ORCHESTRATOR_PERIODIC_REVIEW_ROUND_THRESHOLD (6) settled rounds.
    const periodicMonitor = createOrchestratorExecutionMonitor({
      phase: 'executing',
      modelSlotSource: 'global_settings',
      readOnlyEnforced: false,
      activeToolName: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
      handoffDepth: 1,
      plan: 'Long refactor',
    })
    const okRounds = Array.from(
      { length: ORCHESTRATOR_PERIODIC_REVIEW_ROUND_THRESHOLD },
      (_, idx) => makeCommandRound(idx + 1, 'node -e "process.exit(0)"', 0),
    ).flat()
    const longSession: HarnessSessionSnapshot = {
      ...makeSessionSnapshot(),
      messages: [{ id: 'u', role: 'user', content: [{ type: 'text', text: 'Refactor' }], createdAt: 1 }, ...okRounds],
      turns: [{ id: 't', status: 'running', inputMessageId: 'u', outputMessageIds: okRounds.map(m => m.id), startedAt: 1 }],
    }
    const periodicEntries = periodicMonitor.beforeModelRequest({ sessionId: 's', turnId: 't', session: longSession, signal })
    expect(periodicEntries).toHaveLength(1)
    expect(periodicEntries[0]?.id).toBe('orchestrator-periodic-review')
    expect(periodicMonitor.resolveTurnHandoff({
      turnId: 't',
      completed: true,
      aborted: false,
      assistantResponseText: 'Finished part 1 of refactor.',
    })).toEqual({
      fromTurnId: 't',
      phase: 'review',
      plan: 'Long refactor',
      reviewReport: 'Finished part 1 of refactor.',
      reviewReason: 'progress_review',
      handoffDepth: 2,
    })
  })
})
})

describe('skill tools and managed document runtime', () => {
  beforeEach(() => {
    authority.generation = 0
    docRuntime.prepareForSkill.mockReset()
    vi.mocked(runProgrammaticCode).mockReset()
  })

  it('rechecks current skills and turn authority, returning failures as tool results', async () => {
    const source: AssetInventoryResult = {
      roots: { profileRoot: '', workspaceRoot: null }, errors: [],
      assets: [{
        kind: 'skill', scope: 'profile', manifestPath: 'F:/skills/word/SKILL.md',
        asset: { id: 'word', kind: 'skill', schemaVersion: 1, version: '1', name: 'Word', description: 'Word documents', source: 'local', scope: 'global', entry: 'SKILL.md', enabled: true, metadata: { body: 'Apply the template.' } },
      }],
    }
    const snapshot: HarnessSessionSnapshot = { schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [], turns: [{ id: 't', status: 'running', startedAt: 1, inputMessageId: 'u', outputMessageIds: [] }] }
    const controller = new AbortController()
    let allowed = ['word']
    const tools = await createHbsHarnessSkillToolResolver({ sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, inventory: async () => source, allowedSkillIds: () => allowed })({ sessionId: 's', turnId: 't', session: snapshot, signal: controller.signal })
    let call = 0
    const read = () => tools[1].execute({ sessionId: 's', turnId: 't', modelTurn: 1, callId: `read-${++call}`, arguments: { id: 'word', scope: 'profile' }, signal: controller.signal })
    expect(await read()).toMatchObject({ status: 'completed' })
    allowed = []
    expect(await read()).toMatchObject({ status: 'failed' })
    allowed = ['word']
    source.assets[0].asset.enabled = false
    expect(await read()).toMatchObject({ status: 'failed', metadata: { reasonCode: 'skill_disabled' } })
    source.assets[0].asset.enabled = true
    expect(await read()).toMatchObject({ status: 'completed' })
    authority.generation++
    expect(await read()).toMatchObject({ status: 'failed' })
    authority.generation = 0
    controller.abort()
    expect(await read()).toMatchObject({ status: 'cancelled' })
  })

  it('prepares the managed document runtime only on a valid Office skill read, and keeps preparation failure available as data', async () => {
    docRuntime.prepareForSkill.mockResolvedValueOnce({ status: 'ready', python: 'F:/host-cache/python.exe', root: 'F:/host-cache', helpersDirectory: 'F:/bundled/helpers', pythonVersion: 'test', reused: true })
    const source: AssetInventoryResult = {
      roots: { profileRoot: '', workspaceRoot: null }, errors: [],
      assets: [{
        kind: 'skill', scope: 'system', manifestPath: 'F:/office/word/SKILL.md',
        asset: { id: 'extension:hbs.office:word', kind: 'skill', schemaVersion: 1, version: '1', name: 'Word', source: 'local', scope: 'global', entry: 'SKILL.md', enabled: true, metadata: { body: 'Preserve originals.' } },
      }],
    }
    const session: HarnessSessionSnapshot = { schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [], turns: [{ id: 't', status: 'running', startedAt: 1, inputMessageId: 'u', outputMessageIds: [] }] }
    const signal = new AbortController().signal
    const tools = await createHbsHarnessSkillToolResolver({ sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, inventory: async () => source, workspacePath: 'F:/workspace' })({ sessionId: 's', turnId: 't', session, signal })
    const request = { sessionId: 's', turnId: 't', modelTurn: 1, signal }
    await tools[0].execute({ ...request, callId: 'list', arguments: {} })
    expect(docRuntime.prepareForSkill).not.toHaveBeenCalled()
    const read = (id: string) => tools[1].execute({ ...request, callId: id, arguments: { id: 'extension:hbs.office:word', scope: 'system' } })
    const result = await read('ready')
    expect(JSON.stringify(result)).toContain('documentRuntime')
    expect(JSON.stringify(result)).toContain('host-cache/python.exe')
    expect(docRuntime.prepareForSkill).toHaveBeenCalledWith('extension:hbs.office:word', 'F:/workspace')
    docRuntime.prepareForSkill.mockRejectedValueOnce(new Error('Download unavailable'))
    const failedPreparation = await read('failed')
    expect(failedPreparation).toMatchObject({ status: 'completed' })
    expect(JSON.stringify(failedPreparation)).toContain('Download unavailable')
    expect(JSON.stringify(failedPreparation)).toContain('Preserve originals.')
    source.assets[0].asset.enabled = false
    expect(await read('disabled')).toMatchObject({ status: 'failed' })
    expect(docRuntime.prepareForSkill).toHaveBeenCalledTimes(2)
  })

  it('cancels a reader promptly while the shared preparation remains usable by a later read', async () => {
    let finish!: (value: unknown) => void
    const pending = new Promise((resolve) => { finish = resolve })
    docRuntime.prepareForSkill.mockReturnValue(pending)
    const source: AssetInventoryResult = {
      roots: { profileRoot: '', workspaceRoot: null }, errors: [],
      assets: [{
        kind: 'skill', scope: 'system', manifestPath: 'F:/office/word/SKILL.md',
        asset: { id: 'extension:hbs.office:word', kind: 'skill', schemaVersion: 1, version: '1', name: 'Word', source: 'local', scope: 'global', entry: 'SKILL.md', enabled: true, metadata: { body: 'Preserve originals.' } },
      }],
    }
    const session: HarnessSessionSnapshot = { schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [], turns: [{ id: 't', status: 'running', startedAt: 1, inputMessageId: 'u', outputMessageIds: [] }] }
    const controller = new AbortController()
    const tools = await createHbsHarnessSkillToolResolver({ sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, inventory: async () => source })({ sessionId: 's', turnId: 't', session, signal: new AbortController().signal })
    const read = (callId: string, signal: AbortSignal) => tools[1].execute({ sessionId: 's', turnId: 't', modelTurn: 1, callId, arguments: { id: 'extension:hbs.office:word', scope: 'system' }, signal })
    const first = read('cancelled', controller.signal)
    await vi.waitFor(() => expect(docRuntime.prepareForSkill).toHaveBeenCalledTimes(1))
    controller.abort()
    expect(await first).toMatchObject({ status: 'cancelled' })
    const next = read('next', new AbortController().signal)
    finish({ status: 'ready', python: 'F:/cache/python.exe' })
    expect(await next).toMatchObject({ status: 'completed' })
  })

  it('projects structured skill discovery data before a program follows pagination and read coordinates', async () => {
    const source: AssetInventoryResult = {
      roots: { profileRoot: '', workspaceRoot: null }, errors: [],
      assets: Array.from({ length: 26 }, (_, index) => ({
        kind: 'skill', scope: 'profile', manifestPath: `F:/skills/skill-${index}/SKILL.md`,
        asset: { id: `skill-${index}`, kind: 'skill', schemaVersion: 1, version: '1', name: `Skill ${index}`, source: 'local', scope: 'global', entry: 'SKILL.md', enabled: true, metadata: { body: 'Apply these instructions.' } },
      })),
    }
    const session: HarnessSessionSnapshot = { schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [], turns: [{ id: 't', status: 'running', startedAt: 1, inputMessageId: 'u', outputMessageIds: [] }] }
    const signal = new AbortController().signal
    const leaves = await createHbsHarnessSkillToolResolver({ sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, inventory: async () => source })({ sessionId: 's', turnId: 't', session, signal })
    vi.mocked(runProgrammaticCode).mockImplementation(async (input) => {
      const listSpec = await input.executeTool('get', { name: 'skills_list' }, input.signal, 'catalog') as { outputDescription: string }
      expect(listSpec.outputDescription).toContain('data contains')
      expect(listSpec.outputDescription).toContain('nextCursor')
      expect(listSpec.outputDescription).toContain('incompleteSources')
      const first = await input.executeTool('skills_list', { scope: 'profile' }, input.signal, 'hbs') as { data: { total: number; incompleteSources: unknown[]; nextCursor: string; skills: { read: JsonObject }[] }; content: { type: string; text: string }[] }
      expect(first.data).toMatchObject({ total: 26, incompleteSources: [], nextCursor: expect.any(String) })
      expect(first.data.skills).toHaveLength(25)
      expect(JSON.parse(first.content[0].text)).toEqual(first.data)
      const next = await input.executeTool('skills_list', { scope: 'profile', cursor: first.data.nextCursor }, input.signal, 'hbs') as { data: Record<string, unknown>; content: { text: string }[] }
      expect(next.data).toMatchObject({ total: 26, nextCursor: null, skills: [expect.any(Object)] })
      const readSpec = await input.executeTool('get', { name: 'skills_read' }, input.signal, 'catalog') as { outputDescription: string }
      expect(readSpec.outputDescription).toContain('data contains')
      expect(readSpec.outputDescription).toContain('instructions')
      const read = await input.executeTool('skills_read', first.data.skills[0].read, input.signal, 'hbs') as { data: { instructions: string }; content: { text: string }[] }
      expect(read.data.instructions).toBe('Apply these instructions.')
      return { status: 'completed', value: { instructions: read.data.instructions }, logs: [], pendingCalls: 0 }
    })
    const program = createHbsHarnessProgrammaticTools(leaves).find((tool) => tool.name === 'run_tool_script')!
    const result = await program.execute({
      sessionId: 's', turnId: 't', modelTurn: 1, callId: 'skill-program', arguments: { code: 'skills' }, signal,
      invokeTool: async (call, childSignal) => leaves.find((tool) => tool.name === call.name)!.execute({ sessionId: 's', turnId: 't', modelTurn: 1, callId: call.id, arguments: call.arguments ?? {}, signal: childSignal ?? signal }),
    })
    expect(result).toMatchObject({ status: 'completed', content: [{ type: 'text', text: JSON.stringify({ value: { instructions: 'Apply these instructions.' }, logs: [], summary: { total: 3, completed: 3, failed: 0, indeterminate: 0, cancelled: 0 } }) }] })
  })

  it('reads builtin skill sub-resources such as references/mockups.md via skills_read without external plugin installation', async () => {
    const { getBuiltinGenerativeUiSkillAssetEntries, builtinGenerativeUiMockupsReference } = await import('@shared/assets/builtinGenerativeUiSkill')
    const source: AssetInventoryResult = {
      roots: { profileRoot: '', workspaceRoot: null }, errors: [],
      assets: getBuiltinGenerativeUiSkillAssetEntries(),
    }
    const session: HarnessSessionSnapshot = {
      schemaVersion: 1, id: 's-builtin', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [],
      turns: [{ id: 't-builtin', status: 'running', startedAt: 1, inputMessageId: 'u', outputMessageIds: [] }],
    }
    const signal = new AbortController().signal
    const tools = await createHbsHarnessSkillToolResolver({
      sessionId: 's-builtin', turnId: 't-builtin', runtimeAuthorityGeneration: 0, inventory: async () => source,
    })({ sessionId: 's-builtin', turnId: 't-builtin', session, signal })

    const skillsRead = tools.find((tool) => tool.name === 'skills_read')!
    const mockupsRead = await skillsRead.execute({
      sessionId: 's-builtin', turnId: 't-builtin', modelTurn: 1, callId: 'read-mockups',
      arguments: { id: 'hbs-generative-ui', scope: 'system', resource: 'references/mockups.md' }, signal,
    })
    expect(mockupsRead).toMatchObject({ status: 'completed' })
    const firstPart = mockupsRead.content?.[0]
    const rawText = firstPart && 'text' in firstPart && typeof firstPart.text === 'string' ? firstPart.text : '{}'
    const parsed = JSON.parse(rawText) as { id: string; resource: { path: string; content: string; bytes: number; sha256: string } }
    expect(parsed.id).toBe('hbs-generative-ui')
    expect(parsed.resource.path).toBe('references/mockups.md')
    expect(parsed.resource.content).toBe(builtinGenerativeUiMockupsReference)
    expect(parsed.resource.sha256).toMatch(/^[0-9a-f]{64}$/u)

    const missingRead = await skillsRead.execute({
      sessionId: 's-builtin', turnId: 't-builtin', modelTurn: 1, callId: 'read-missing',
      arguments: { id: 'hbs-generative-ui', scope: 'system', resource: 'references/nonexistent.md' }, signal,
    })
    expect(missingRead).toMatchObject({ status: 'failed' })
  })

  it('authorizes allowedSkillIds and prepares managed document runtimes using the canonical resolved skill id', async () => {
    docRuntime.prepareForSkill.mockResolvedValueOnce({ status: 'ready', python: 'F:/host-cache/python.exe', root: 'F:/host-cache', helpersDirectory: 'F:/bundled/helpers', pythonVersion: 'test', reused: true })
    const source: AssetInventoryResult = {
      roots: { profileRoot: '', workspaceRoot: null }, errors: [],
      assets: [{
        kind: 'skill', scope: 'system', manifestPath: 'F:/office/word/SKILL.md',
        asset: {
          id: 'extension:hbs.office:word', kind: 'skill', schemaVersion: 1, version: '0.4.0', name: 'Word 文档',
          source: 'imported', scope: 'global', entry: 'skills/word/SKILL.md', enabled: true,
          metadata: { body: 'Preserve originals.', extensionId: 'ext-office', extensionSkillId: 'word' },
        },
      }],
    }
    const session: HarnessSessionSnapshot = { schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [], turns: [{ id: 't', status: 'running', startedAt: 1, inputMessageId: 'u', outputMessageIds: [] }] }
    const signal = new AbortController().signal
    const tools = await createHbsHarnessSkillToolResolver({
      sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, inventory: async () => source,
      allowedSkillIds: () => ['extension:hbs.office:word'], workspacePath: 'F:/workspace',
    })({ sessionId: 's', turnId: 't', session, signal })
    const skillsRead = tools.find((tool) => tool.name === 'skills_read')!
    const result = await skillsRead.execute({
      sessionId: 's', turnId: 't', modelTurn: 1, callId: 'read-alias',
      arguments: { id: 'word', scope: 'system' }, signal,
    })
    expect(result).toMatchObject({ status: 'completed' })
    expect(docRuntime.prepareForSkill).toHaveBeenCalledWith('extension:hbs.office:word', 'F:/workspace')
    const firstPart = result.content?.[0]
    const rawText = firstPart && 'text' in firstPart && typeof firstPart.text === 'string' ? firstPart.text : '{}'
    expect(JSON.parse(rawText)).toMatchObject({ id: 'extension:hbs.office:word', scope: 'system', instructions: 'Preserve originals.' })
  })
})

describe('local discovery inside the admitted surface', () => {
  const base = {
    preferences: readDiscoveryPreferences(undefined), surface: 'chat',
    direct: ['web_search', 'read'], deferred: ['manage_plugins', 'transcribe_media', 'generate_video', 'view_image'],
    market: () => PLUGIN_MARKETPLACE_CATALOG, publicHints: () => [], platform: 'win32',
  }
  const textOf = (text: string, options: Partial<Parameters<typeof discoverTurnTools>[0]> = {}) =>
    JSON.stringify(discoverTurnTools({ ...base, ...options, text }).context)

  it('keeps the stable prefix independent of arbitrary leaf names, without truncating access', () => {
    const baseline = projectToolAccessDefinitions([], false)
    for (const size of [10, 100, 1000]) {
      const leaves = Array.from({ length: size }, (_, i) => ({ name: 'plugin_demo_task_' + i, inputSchema: {}, execute: vi.fn() }))
      expect(projectToolAccessDefinitions(leaves, false)).toEqual(baseline)
      const catalog = createHbsProgrammaticCatalog(leaves)
      expect(catalog.search('', catalog.entries())).toHaveLength(size)
      expect(catalog.search(leaves.at(-1)!.name, catalog.entries())[0]?.tool.name).toBe(leaves.at(-1)!.name)
    }
  })

  it.each(['把会议录音整理成带时间戳的字幕', '请给这个音频生成字幕', 'Please transcribe this MP3', '请生成 subtitles', 'transcribe_media'])('recognizes %s', (text) => {
    expect(textOf(text)).toContain('transcribe_media')
  })

  it.each(['不要转写，只检查文件名', '不要读取录音', '不用安装 Figma', 'How to transcribe?', 'Do not transcribe', '转写怎么配置', '我喜欢字幕', '请整理', '网页搜索', '帮我搜索网页', '请生成视频并转写录音'])('does not nudge for %s', (text) => {
    expect(textOf(text)).toEqual('[]')
  })

  it.each(['chat', 'secretary'])('suggests a deferred owner without promoting or granting it on %s', surface => {
    const options = { ...base, surface, deferred: ['manage_model_library'] }
    const text = '请安装 https://huggingface.co/team/demo 并验证'
    const match = discoverTurnTools({ ...options, text })
    expect(match.promotedTool).toBeUndefined()
    expect(JSON.stringify(match.context)).toContain('manage_model_library')
    expect(JSON.stringify(match.context)).not.toContain('team/demo')
    expect(textOf(text, { ...options, deferred: [] })).toBe('[]')
    for (const url of ['https://huggingface.co.evil.test/x', 'https://example.org/?source=huggingface.co', 'https://huggingface.co@other.test/a']) {
      expect(textOf('请安装 ' + url, options)).toBe('[]')
    }
    expect(textOf('不要安装 https://huggingface.co/team/demo', options)).toBe('[]')
    expect(textOf(text, { ...options, preferences: readDiscoveryPreferences({ mode: 'query' }) })).toBe('[]')
  })

  it('puts only matched routing facts in the turn tail and reissues them only for a changed preference', () => {
    const settings = { voiceSettings: { speechToText: { execution: 'openai' } } }
    const preference = vi.fn((id: string) => turnModelPreference(id, settings, {}))
    const args = { ...base, text: '请转写录音', modelPreference: preference }
    expect(discoverTurnTools({ ...args, text: '你好' }).context).toEqual([])
    expect(preference).not.toHaveBeenCalled()
    const first = discoverTurnTools(args)
    const preview = projectExternalPromptSegments(first.context, 'codex')
    expect(preview[0]).toMatchObject({ placement: 'user-turn-tail', content: expect.stringContaining('本轮模型偏好 · 全局') })
    expect(JSON.stringify(preview)).not.toContain('openai')
    const previous = String(first.context[0]?.metadata?.discoveryKey)
    expect(discoverTurnTools({ ...args, previous }).context).toEqual([])
    settings.voiceSettings.speechToText.execution = 'google'
    expect(discoverTurnTools({ ...args, previous }).context).toHaveLength(1)
    expect(turnModelPreference('generate_image', {}, { generationDefaults: { image: { model: 'private', channelId: 'custom' } } })?.text)
      .toBe('本轮模型偏好 · 会话创建时 · 指定目标')
  })

  it('uses admitted attachment type, per-surface preference, exclusions and previous acceptance', () => {
    const suggestion = discoverTurnTools({ ...base, text: '请整理', attachmentTypes: ['audio/mpeg'] })
    expect(suggestion.context[0]?.metadata?.placement).toBe('user-turn-tail')
    expect(projectExternalPromptSegments(suggestion.context, 'codex')[0]).toMatchObject({
      id: 'local-discovery', placement: 'user-turn-tail', title: '本轮能力匹配 · 附件类型与当前请求',
    })
    const previous = String(suggestion.context[0]?.metadata?.discoveryKey)
    expect(textOf('请转写', { previous })).toBe('[]')
    expect(textOf('请转写', { deferred: ['manage_plugins'] })).toBe('[]')
    const preferences = readDiscoveryPreferences({
      mode: 'query', surfaces: { chat: 'dynamic' },
      rules: [{ id: 'transcribe_media', aliases: ['庭审笔录'], exclude: ['无需处理', '校对'], ignore: false }],
    })
    expect(discoverTurnTools({ ...base, text: '请制作庭审笔录', preferences }).promotedTool).toBe('transcribe_media')
    expect(discoverTurnTools({ ...base, text: '请制作庭审笔录', isolated: true, preferences }).promotedTool).toBeUndefined()
    expect(discoverTurnTools({ ...base, text: '请校对庭审笔录', preferences }).promotedTool).toBeUndefined()
    expect(textOf('请转写', { preferences, surface: 'other' })).toBe('[]')
  })

  it('matches only disclosed capability IDs, prioritizes available providers, never projects author text', () => {
    const market = vi.fn(() => PLUGIN_MARKETPLACE_CATALOG)
    const publicHints = () => (['needs_config', 'available', 'needs_auth'] as const).map((status) => ({
      status, id: 'org.example:' + status, aliases: ['提取角色'], title: 'untrusted-description',
    }))
    const hint = textOf('请提取角色', { market, publicHints })
    expect(hint).toContain('org.example:available')
    expect(hint).not.toContain('untrusted-description')
    expect(market).not.toHaveBeenCalled()
    expect(textOf('请提取角色', { publicHints: () => publicHints().slice(-1) })).toContain('待授权')
    expect(textOf('请提取角色', { publicHints: () => publicHints().slice(0, 1) })).toContain('待配置')
    expect(textOf('请提取角色', { deferred: [], publicHints })).toBe('[]')
  })

  it('uses only public IDs and suppresses disabled, excluded and already mounted matches', () => {
    const entry = PLUGIN_MARKETPLACE_CATALOG.find((item) => item.id === 'exa')!
    const asset = {
      scope: 'profile' as const, kind: 'mcp-server' as const, manifestPath: 'sensitive',
      asset: { kind: 'mcp-server' as const, schemaVersion: 1, version: '1', scope: 'global' as const, source: 'local' as const, name: 'private-name', id: 'private-id', enabled: true, transport: 'http' as const, url: 'https://mcp.exa.ai/mcp' },
    }
    const inventory = marketplaceInventory([asset], [], [])
    expect(inventory).toEqual({ exa: 'installed' })
    expect(textOf('请使用 Exa', { inventory })).toContain('尚未挂载')
    expect(textOf('请使用 Exa', { inventory: marketplaceInventory([asset], ['private-id'], []) })).toBe('[]')
    expect(textOf('请使用 Exa', { inventory: marketplaceInventory([asset], [], ['private-id']) })).toBe('[]')
    expect(textOf('请使用 Exa', { inventory: { exa: 'hidden' } })).toBe('[]')
    expect(searchPluginMarketplaceCatalog({ queries: ['引擎甲'], rules: [{ id: 'exa', aliases: ['引擎甲'], exclude: [], ignore: true }] }).entries).toEqual([entry])
  })

  it('allows explicit alternatives, fully isolates market when disabled and avoids false positive subtitles', () => {
    const market = vi.fn(() => PLUGIN_MARKETPLACE_CATALOG)
    expect(textOf('网页搜索有什么替代插件', { market })).toContain('exa')
    market.mockClear()
    expect(textOf('帮我实现设计稿转代码', { preferences: readDiscoveryPreferences({ marketplace: false }), market })).toBe('[]')
    expect(market).not.toHaveBeenCalled()
    expect(textOf('函数有哪些调用方')).toContain('codegraph')
    expect(textOf('帮我实现设计稿转代码')).toContain('figma')
    expect(searchPluginMarketplaceCatalog({ queries: ['把会议录音做成字幕'] }).entries).toEqual([])
    for (const [query, id] of [['设计稿还原网页', 'figma'], ['函数有哪些调用方', 'codegraph'], ['网页搜索', 'exa']]) {
      expect(searchPluginMarketplaceCatalog({ queries: [query] }).entries[0]?.id).toBe(id)
    }
  })
})
