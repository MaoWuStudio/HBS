// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import type {
  RuntimeCommandAggregate,
  RuntimeCommandJournalEvent,
} from '../commands/runtimeCommandFactSpine'
import { BoundedLruMap } from './boundedLruMap'
import {
  createRuntimeCommandLifecycleDraftRecord,
  parseRuntimeCommandLifecycleFacts,
} from './events/runtimeCommandLifecycleProjection'
import { projectStructuredPayloadForRenderer } from './rendererStructuredPayloadProjection'
import {
  parseRuntimeContextLedgerResponse,
  projectRendererRuntimeContextLedgerRequest,
  projectRuntimeContextLedgerResponse,
} from './runtimeContextLedger'
import {
  isRuntimeEventDraft,
  projectRuntimeEventDraft,
  RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
  type RuntimeEventDraft,
} from './runtimeEventEnvelope'
import {
  applyRuntimeTodoUpdate,
  normalizeRuntimeTodoList,
} from './runtimeTodos'
import {
  encodeUtf8,
  sliceUtf8Prefix,
  sliceUtf8Suffix,
  utf8ByteLength,
} from './utf8'

describe('runtime context ledger IPC contract', () => {
  function createMainToolsLedger(sessionId = 'session-1') {
    return {
      version: 1,
      detailLevel: 'tools',
      generatedAt: '2026-08-30T00:00:00.000Z',
      session: { id: sessionId, title: 'Session', messageCount: 2 },
      workspace: { path: 'D:\\workspace' },
      route: { backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-5' },
      contextPolicy: {
        profileId: null,
        profileName: null,
        scope: 'profile',
        globalTokenBudget: 8_000,
        activeSources: [],
        sources: [],
        updatedAt: null,
      },
      stats: {
        estimatedTotalTokens: 20,
        contextScopeTokens: 5,
        promptAppendTokens: 5,
        promptBlockTokens: 0,
        documentTokens: 0,
        historyTokens: 10,
        historyMessages: 2,
      },
      prompt: {
        profileId: null,
        profileName: null,
        libraryAccessEnabled: true,
        resolvedPromptModuleIds: [],
        resolvedPromptModules: [],
        unresolvedPromptModuleIds: [],
        disabledPromptModuleIds: [],
        hashes: null,
        blocks: [],
        chatDispatchSystemPromptMirror: null,
        providerTurnSettlementProjection: null,
      },
      documents: { manifestPath: null, pinned: [], excluded: [] },
      plan: {
        includedInContextScope: false,
        sessionPlan: null,
        globalPlan: null,
        scope: null,
      },
      tools: {
        requestSnapshot: null,
        allowedTools: ['read_file'],
        compiledSurface: {
          schemaVersion: 'runtime-tools.v1',
          source: 'runtime-context-ledger',
          toolsSourceEnabled: true,
          visible: 30,
          executable: 30,
          visibleToolNames: Array.from({ length: 24 }, (_, index) => `tool-${index}`),
          executableToolNames: Array.from({ length: 24 }, (_, index) => `tool-${index}`),
        },
        commandSurface: null,
        commandExecutionDiagnostics: { internal: true },
        mcpServers: [],
        capabilitySummary: {
          total: 1,
          availability: { ready: 1, unavailable: 0 },
          risk: { low: 1 },
        },
        capabilities: [{
          id: 'read_file',
          name: 'Read file',
          kind: 'builtin.tool',
          risk: 'low',
          enabled: true,
          mounted: true,
          source: 'builtin',
          auditState: 'ready',
          reason: 'ready',
        }],
      },
    }
  }

  it('retains individual document read errors through Main projection and Renderer parsing', () => {
    const main = createMainToolsLedger()
    const entry = { path: 'large.md', title: 'Large', excerpt: '', source: 'file', readError: 'host_readable_file_bytes_exceeded' }
    const expected = { sessionId: 'session-1', detailLevel: 'tools' as const }
    const response = projectRuntimeContextLedgerResponse({ ...main, documents: { ...main.documents, pinned: [entry] } }, expected)
    expect(response?.documents.pinned).toEqual([entry])
    expect(parseRuntimeContextLedgerResponse(response, expected)?.documents.pinned).toEqual([entry])
  })

  it('accepts only the two exact Renderer request variants', () => {
    expect(projectRendererRuntimeContextLedgerRequest({
      sessionId: 'session-1',
      detailLevel: 'tools',
    })).toEqual({
      ok: true,
      request: { sessionId: 'session-1', detailLevel: 'tools' },
    })
    expect(projectRendererRuntimeContextLedgerRequest({
      sessionId: 'session-1',
      checkpointOnly: true,
    })).toEqual({
      ok: true,
      request: { sessionId: 'session-1', checkpointOnly: true },
    })
  })

  it.each(['workspacePath', 'backendType', 'apiProvider', 'model', 'unknown'])(
    'rejects the authority or unknown field %s even when undefined',
    (field) => {
      expect(projectRendererRuntimeContextLedgerRequest({
        sessionId: 'session-1',
        detailLevel: 'summary',
        [field]: undefined,
      })).toEqual({ ok: false })
    },
  )

  it('rejects mixed, malformed, accessor, symbol, and inherited requests', () => {
    expect(projectRendererRuntimeContextLedgerRequest({
      sessionId: 'session-1',
      checkpointOnly: true,
      detailLevel: 'summary',
    })).toEqual({ ok: false })
    expect(projectRendererRuntimeContextLedgerRequest({
      sessionId: ' session-1',
      detailLevel: 'summary',
    })).toEqual({ ok: false })
    expect(projectRendererRuntimeContextLedgerRequest({
      sessionId: 'session-1',
      detailLevel: 'unknown',
    })).toEqual({ ok: false })
    const accessor = Object.defineProperty({}, 'sessionId', {
      enumerable: true,
      get: () => 'session-1',
    })
    Object.defineProperty(accessor, 'detailLevel', { enumerable: true, value: 'summary' })
    expect(projectRendererRuntimeContextLedgerRequest(accessor)).toEqual({ ok: false })
    expect(projectRendererRuntimeContextLedgerRequest({
      sessionId: 'session-1',
      detailLevel: 'summary',
      [Symbol('forged')]: true,
    })).toEqual({ ok: false })
    expect(projectRendererRuntimeContextLedgerRequest(Object.assign(
      Object.create({ workspacePath: 'D:\\forged' }),
      { sessionId: 'session-1', detailLevel: 'summary' },
    ))).toEqual({ ok: false })
  })

  it('normalizes the richer current Main shape into the strict public DTO', () => {
    const response = projectRuntimeContextLedgerResponse(createMainToolsLedger(), {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })

    expect(response).toMatchObject({
      plan: { assignedPlanId: null, assignedStepId: null },
      tools: {
        toolScopes: [],
        channels: [],
        capabilities: [{ policyState: 'ready' }],
      },
    })
    expect(parseRuntimeContextLedgerResponse(response, {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })).toEqual(response)
  })

  it('preserves hostile record keys as own data without changing the projected prototype', () => {
    const ledger = createMainToolsLedger()
    const scope = Object.create(null) as Record<string, unknown>
    Object.defineProperty(scope, '__proto__', {
      enumerable: true,
      value: { polluted: true },
    })

    const response = projectRuntimeContextLedgerResponse({
      ...ledger,
      plan: { ...ledger.plan, scope },
    }, {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })!
    const projectedSummary = response.plan.scope!

    expect(Object.getPrototypeOf(projectedSummary)).toBe(Object.prototype)
    expect(Object.prototype.hasOwnProperty.call(projectedSummary, '__proto__')).toBe(true)
    expect((projectedSummary as { polluted?: boolean }).polluted).toBeUndefined()
  })

  it('strictly rejects wrong identity, missing required-nullable fields, and extra response fields', () => {
    const response = projectRuntimeContextLedgerResponse(createMainToolsLedger(), {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })!
    expect(parseRuntimeContextLedgerResponse(response, {
      sessionId: 'session-2',
      detailLevel: 'tools',
    })).toBeNull()
    const { backendType: _backendType, ...routeWithoutBackend } = response.route
    expect(parseRuntimeContextLedgerResponse({
      ...response,
      route: routeWithoutBackend,
    }, {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })).toBeNull()
    expect(parseRuntimeContextLedgerResponse({
      ...response,
      route: { ...response.route, backendType: undefined },
    }, {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })).toBeNull()
    expect(parseRuntimeContextLedgerResponse({
      ...response,
      tools: {
        ...response.tools,
        capabilities: response.tools.capabilities.map((capability) => ({
          ...capability,
          policyState: undefined,
        })),
      },
    }, {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })).toBeNull()
    const stripped = parseRuntimeContextLedgerResponse({ ...response, internal: true }, {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })
    expect(stripped).toEqual(response)
    expect(stripped && 'internal' in stripped).toBe(false)
  })

  it('accepts truncated tool-name previews but rejects previews larger than their totals', () => {
    const response = projectRuntimeContextLedgerResponse(createMainToolsLedger(), {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })!
    expect(response.tools.compiledSurface.executableToolNames).toHaveLength(24)
    expect(parseRuntimeContextLedgerResponse(response, {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })).not.toBeNull()
    expect(parseRuntimeContextLedgerResponse({
      ...response,
      tools: {
        ...response.tools,
        compiledSurface: {
          ...response.tools.compiledSurface,
          executable: 1,
        },
      },
    }, {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })).toBeNull()
  })

  it('accepts the prompt cache sentinel for no stable prefix', () => {
    const response = projectRuntimeContextLedgerResponse(createMainToolsLedger(), {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })!
    response.prompt.chatDispatchSystemPromptMirror = {
      schemaVersion: 'prompt-mirror.v1',
      source: 'chat-dispatch-system-prompt',
      compiledSystemPromptHash: 'hash',
      compiledSystemPromptLength: 0,
      blockCount: 0,
      cacheProjection: {
        expectedStableThrough: -1,
        lastTurnDeltaBlocks: [],
        blockHashes: [],
      },
      blocks: [],
    }

    expect(parseRuntimeContextLedgerResponse(response, {
      sessionId: 'session-1',
      detailLevel: 'tools',
    })).not.toBeNull()
  })

  it('projects and parses optional lineage, compaction checkpoints, active window, and workspace folders', () => {
    const rich = {
      ...createMainToolsLedger(),
      detailLevel: 'full' as const,
      lineage: {
        parentSessionId: 'parent-1',
        branchedFromMessageId: 'msg-100',
        branchBoundarySequence: 100,
      },
      workspace: {
        path: 'E:/repo-a',
        folders: [
          {
            path: 'E:/repo-a',
            name: 'repo-a',
            instructions: {
              present: true,
              fileName: 'AGENTS.md',
              mode: 'inline' as const,
              totalLines: 42,
              estimatedTokens: 640,
              budgetTokens: 10_000,
              excerpt: '# Repo A guidelines',
              content: '# Repo A guidelines\nKeep tests clean.',
            },
          },
        ],
      },
      compaction: {
        checkpoints: [
          {
            id: 'cp-1',
            ordinal: 0,
            createdAt: '2026-12-06T00:00:00.000Z',
            trigger: 'manual' as const,
            sourceProjection: 'full' as const,
            summary: '## Summary\nRetained key facts.',
            summaryTokens: 420,
            startSequence: 1,
            endSequence: 100,
            visibleMessageCount: 40,
            firstVisibleMessageId: 'msg-1',
            lastVisibleMessageId: 'msg-100',
            estimatedTokensBefore: 180_000,
            estimatedTokensAfter: 12_000,
            inherited: true,
          },
        ],
        activeWindow: {
          afterSequence: 100,
          visibleMessageCount: 12,
          firstVisibleMessageId: 'msg-101',
          lastVisibleMessageId: 'msg-112',
          conversationTokens: 3_200,
          toolResultTokens: 14_500,
          activeSummaryTokens: 420,
          providerAnchorTokens: 28_000,
          contextWindowTokens: 200_000,
          activeToolCalls: [
            { messageId: 'msg-110', callId: 'call-1', name: 'read', hasResult: true },
          ],
        },
      },
    }
    const projected = projectRuntimeContextLedgerResponse(rich, {
      sessionId: 'session-1',
      detailLevel: 'full',
    })
    expect(projected).not.toBeNull()
    expect(projected?.lineage).toEqual(rich.lineage)
    expect(projected?.workspace.folders).toEqual(rich.workspace.folders)
    expect(projected?.compaction).toEqual(rich.compaction)
    const parsed = parseRuntimeContextLedgerResponse(projected, {
      sessionId: 'session-1',
      detailLevel: 'full',
    })
    expect(parsed).toEqual(projected)
  })
})

describe('runtime command lifecycle projection and event envelope', () => {
  it('projects prepared command lifecycle facts and rejects non-canonical keys', () => {
    const aggregate: RuntimeCommandAggregate = {
      commandId: 'command-1',
      schemaVersion: 1,
      version: 1,
      state: 'prepared',
      capabilityId: 'capability:run-command',
      capabilityName: 'run_command',
      runnerKind: 'general_run_command',
      sessionId: 'session-1',
      workspaceHash: 'workspace-hash',
      intentHash: 'intent-hash',
      executionProfileHash: 'profile-hash',
      safeExecutionProfile: {
        schemaVersion: 1,
        runnerKind: 'general_run_command',
        shellMode: 'exec_file_shell_false',
        cwdPolicy: 'host_authorized_cwd',
        envPolicy: 'host_restricted_private_environment_baseline',
        sandboxMode: 'hbs_host_sandbox',
        timeoutMs: 10_000,
        maxOutputBytes: 1_024,
      },
      targetProcessSpawnState: 'not_started',
      finalStateKnown: false,
      preparedAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      lastEventId: 'event-1',
    }
    const journal: RuntimeCommandJournalEvent = {
      eventId: 'event-1',
      commandId: 'command-1',
      sequence: 1,
      eventType: 'prepared',
      payloadJson: '{}',
      payloadSha256: 'payload-hash',
      observedAt: '2026-06-01T00:00:00.000Z',
    }

    const record = createRuntimeCommandLifecycleDraftRecord({
      aggregate,
      journal,
      outboxId: 'outbox-1',
    })

    expect(record).toMatchObject({
      draftId: 'runtime-command:command-1:ledger-draft:1',
      messageId: 'event-1',
      messageRole: 'system',
      messageTimestamp: Date.parse(journal.observedAt),
      ingestionSource: 'runtime-command-outbox',
      draft: {
        schemaVersion: '2026-06-01.runtime-event-draft.v1',
        id: 'runtime-command:command-1:ledger-draft:1',
        type: 'runtime.command.lifecycle',
        timestamp: journal.observedAt,
        actorRef: 'runtime-actor:host',
        sessionId: 'session-1',
        toolResultRef: 'event-1',
        facts: {
          status: 'prepared',
          commandLifecycle: {
            schemaVersion: 1,
            commandId: 'command-1',
            journalSequence: 1,
            aggregateVersion: 1,
            lifecycleEventType: 'prepared',
            aggregateState: 'prepared',
            capabilityName: 'run_command',
            runnerKind: 'general_run_command',
            targetProcessSpawnState: 'not_started',
            finalStateKnown: false,
          },
        },
      },
    })
    expect(parseRuntimeCommandLifecycleFacts({
      ...record.draft.facts.commandLifecycle,
      unexpected: true,
    })).toBeUndefined()
  })

  it('recognizes the current runtime event draft schema and projects only canonical fields', () => {
    const draft: RuntimeEventDraft = {
      schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
      id: 'runtime-event:command-1',
      type: 'runtime.command.lifecycle',
      timestamp: '2026-06-01T00:00:00.000Z',
      actorRef: 'runtime-actor:host',
      sessionId: 'session-1',
      objectRefs: [],
      evidenceRefs: [],
      artifactRefs: [],
      storageRefs: [],
      attribution: { source: 'runtime-command' },
      facts: { status: 'prepared' },
    }
    const input = { ...draft, unexpected: 'drop-me' }

    expect(isRuntimeEventDraft(input)).toBe(true)
    expect(projectRuntimeEventDraft(input)).toEqual(draft)
    expect(projectRuntimeEventDraft(input)).not.toHaveProperty('unexpected')
    expect(isRuntimeEventDraft({ ...draft, schemaVersion: 'wrong-version' })).toBe(false)
  })
})

describe('runtime todo explicit-update ownership', () => {
  it('preserves persisted legacy evidence while normalizing the list', () => {
    const list = normalizeRuntimeTodoList({
      schemaVersion: 1,
      listId: 'list-1',
      sessionId: 'session-1',
      createdAt: '2026-08-08T00:00:00.000Z',
      updatedAt: '2026-08-08T00:00:00.000Z',
      activeItemId: 'todo-1',
      items: [{
        id: 'todo-1',
        title: 'Verify the implementation',
        status: 'in_progress',
        createdAt: '2026-08-08T00:00:00.000Z',
        updatedAt: '2026-08-08T00:00:00.000Z',
        evidenceRefs: [{
          kind: 'tool',
          id: 'legacy-call-1',
          label: 'file_edit',
          status: 'completed',
          at: '2026-08-08T00:30:00.000Z',
        }],
      }],
    })

    expect(list?.items[0]?.evidenceRefs).toEqual([expect.objectContaining({
      id: 'legacy-call-1',
      label: 'file_edit',
    })])
  })

  it('changes status only through an explicit todo update', () => {
    const updated = applyRuntimeTodoUpdate(null, {
      items: [{ id: 'todo-1', title: 'Verify the implementation', status: 'completed' }],
    }, {
      sessionId: 'session-1',
      now: '2026-08-08T01:00:00.000Z',
    })

    expect(updated.items[0]).toMatchObject({
      id: 'todo-1',
      status: 'completed',
      completedAt: '2026-08-08T01:00:00.000Z',
    })
  })

  it('rejects an invalid later item without changing the existing checklist', () => {
    const current = applyRuntimeTodoUpdate(null, {
      todos: [{ content: 'Keep this task', status: 'pending' }],
    })
    const before = JSON.stringify(current)

    expect(() => applyRuntimeTodoUpdate(current, {
      todos: [
        { content: 'A valid replacement', status: 'in_progress' },
        { content: ' \n\t ', status: 'pending' },
      ],
    })).toThrow(/non-empty content/u)
    expect(JSON.stringify(current)).toBe(before)
  })

  it('continues to support explicit clearing and an identified partial update', () => {
    const current = applyRuntimeTodoUpdate(null, {
      items: [{ id: 'keep', title: 'Keep this task', status: 'pending' }],
    })
    expect(applyRuntimeTodoUpdate(current, {
      merge: true,
      items: [{ id: 'keep', status: 'completed' }],
    }).items[0]).toMatchObject({ id: 'keep', title: 'Keep this task', status: 'completed' })
    expect(applyRuntimeTodoUpdate(current, { todos: [] }).items).toEqual([])
  })
})

describe('BoundedLruMap', () => {
  it('evicts the least recently used entry at its fixed capacity', () => {
    const cache = new BoundedLruMap<string, number>(2)
    cache.set('first', 1)
    cache.set('second', 2)

    expect(cache.get('first')).toBe(1)
    cache.set('third', 3)

    expect(cache.get('second')).toBeUndefined()
    expect(cache.get('first')).toBe(1)
    expect(cache.get('third')).toBe(3)
    expect(cache.size).toBe(2)
  })

  it('deletes one owner without disturbing other owners', () => {
    const cache = new BoundedLruMap<string, { owner: string }>(4)
    cache.set('a-1', { owner: 'a' })
    cache.set('b-1', { owner: 'b' })
    cache.set('a-2', { owner: 'a' })

    expect(cache.deleteMatching((value) => value.owner === 'a')).toBe(2)
    expect([...cache.keys()]).toEqual(['b-1'])
  })

  it('drops more than one hundred process-owned entries on scope switch or unmount', () => {
    const cache = new BoundedLruMap<string, number>(128)
    for (let index = 0; index < 128; index += 1) {
      cache.set(`before-switch-${index}`, index)
    }

    cache.clear()

    expect(cache.size).toBe(0)
    expect(cache.get('before-switch-127')).toBeUndefined()
  })

  it('stays bounded across more than one hundred keys and reports the evicted value', () => {
    const cache = new BoundedLruMap<string, number>(32)
    let lastEviction: Readonly<{ key: string; value: number }> | undefined

    for (let index = 0; index < 128; index += 1) {
      lastEviction = cache.setAndTakeEvicted(`key-${index}`, index)
    }

    expect(cache.size).toBe(32)
    expect(cache.has('key-95')).toBe(false)
    expect(cache.has('key-96')).toBe(true)
    expect(lastEviction).toEqual({ key: 'key-95', value: 95 })
    expect([...cache.entriesIterator()]).toHaveLength(32)
  })

  it('lets an owner dispose all 128 values across LRU eviction and unmount cleanup', () => {
    const cache = new BoundedLruMap<string, { dispose: () => void }>(32)
    const disposers = Array.from({ length: 128 }, () => vi.fn())

    for (let index = 0; index < disposers.length; index += 1) {
      const evicted = cache.setAndTakeEvicted(`model-${index}`, { dispose: disposers[index] })
      evicted?.value.dispose()
    }
    for (const entry of cache.values()) {
      entry.dispose()
    }
    cache.clear()

    expect(cache.size).toBe(0)
    expect(disposers.every((dispose) => dispose.mock.calls.length === 1)).toBe(true)
  })
})

describe('shared UTF-8 encoding and bounded slices', () => {
  const cases = [
    ['ASCII', 'runtime-capability'],
    ['BMP', '红宝书-é'],
    ['emoji', 'agent-😀-tool'],
    ['lone high surrogate', `before-${String.fromCharCode(0xd800)}-after`],
    ['lone low surrogate', `before-${String.fromCharCode(0xdc00)}-after`],
    ['mixed surrogate input', `${String.fromCharCode(0xd800)}😀${String.fromCharCode(0xdc00)}`],
  ] as const

  it.each(cases)('matches TextEncoder for %s', (_label, value) => {
    const expected = new TextEncoder().encode(value)
    expect([...encodeUtf8(value)]).toEqual([...expected])
    expect(utf8ByteLength(value)).toBe(expected.byteLength)
  })

  it('returns the largest scalar-aligned prefix and suffix within the byte budget', () => {
    const value = 'A汉🙂B'

    expect(sliceUtf8Prefix(value, 8)).toBe('A汉🙂')
    expect(sliceUtf8Suffix(value, 8)).toBe('汉🙂B')
    expect(utf8ByteLength(sliceUtf8Prefix(value, 8))).toBeLessThanOrEqual(8)
    expect(utf8ByteLength(sliceUtf8Suffix(value, 8))).toBeLessThanOrEqual(8)
  })

  it('never splits a surrogate pair and preserves the input identity when it fits', () => {
    const value = '🙂'.repeat(4)

    expect(sliceUtf8Prefix(value, 7)).toBe('🙂')
    expect(sliceUtf8Suffix(value, 7)).toBe('🙂')
    expect(sliceUtf8Prefix(value, 16)).toBe(value)
    expect(sliceUtf8Suffix(value, 16)).toBe(value)
  })

  it('handles zero, fractional, and non-finite limits deterministically', () => {
    expect(sliceUtf8Prefix('abc', 1.9)).toBe('a')
    expect(sliceUtf8Suffix('abc', 1.9)).toBe('c')
    expect(sliceUtf8Prefix('abc', 0)).toBe('')
    expect(sliceUtf8Suffix('abc', Number.NaN)).toBe('')
    expect(sliceUtf8Prefix('abc', Number.POSITIVE_INFINITY)).toBe('abc')
    expect(sliceUtf8Suffix('abc', Number.POSITIVE_INFINITY)).toBe('abc')
    expect(sliceUtf8Prefix('abc', Number.NEGATIVE_INFINITY)).toBe('')
  })
})

describe('Renderer structured payload projection', () => {
  it('bounds object enumeration without invoking accessors', () => {
    const getter = vi.fn(() => {
      throw new Error('must not execute')
    })
    const source: Record<string, unknown> = {}
    Object.defineProperty(source, 'accessor', {
      enumerable: true,
      get: getter,
    })
    for (let index = 0; index < 32; index += 1) source[`key${index}`] = index

    expect(projectStructuredPayloadForRenderer(source, { maxObjectKeys: 4 })).toEqual({
      accessor: { rendererProjectionOmitted: 'limit' },
      key0: 0,
      key1: 1,
      key2: 2,
      rendererProjectionTruncated: true,
    })
    expect(getter).not.toHaveBeenCalled()
  })

  it('uses a JSON primitive when even the ordinary omission marker exceeds the byte ceiling', () => {
    const projected = projectStructuredPayloadForRenderer(
      { text: 'large' },
      { maxSerializedBytes: 2 },
    )

    expect(JSON.stringify(projected)).toBe('null')
  })
})
