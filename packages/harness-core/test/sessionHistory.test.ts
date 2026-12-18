// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import {
  createHarnessCore,
  createHarnessSessionBranchSnapshot,
  createInMemoryHarnessStorage,
  decodeHarnessSessionSnapshot,
  HarnessSessionHistoryError,
  planHarnessSessionEditAndResend,
  planHarnessSessionLivePrefixBranch,
  planHarnessSessionRegenerate,
  planHarnessSessionRevert,
  planHarnessSessionTruncate,
  type HarnessEvent,
  type HarnessMessage,
  type HarnessSessionSnapshot,
} from '../src/index.js'

const text = (value: string) => Object.freeze({ type: 'text' as const, text: value })

describe('steering history boundaries', () => {
  function steered(): HarnessSessionSnapshot {
    const source = historySnapshot()
    return decodeHarnessSessionSnapshot({ ...source, turns: [{
      ...source.turns[0], completedAt: 6, assistantMessageId: 'assistant-2',
      steeringMessageIds: ['user-2'],
      outputMessageIds: ['assistant-1', 'assistant-call-2', 'tool-2', 'assistant-2'],
    }, source.turns[2]] })
  }
  it('edits a supplemental user without losing the preceding assistant segment', () => {
    const plan = planHarnessSessionEditAndResend({ snapshot: steered(), boundaryMessageId: 'user-2',
      updatedAt: 9, signal: new AbortController().signal })
    expect(plan.snapshot.messages.map(message => message.id)).toEqual(['user-1', 'assistant-1', 'user-2'])
    expect(plan.snapshot.turns[0]?.outputMessageIds).toEqual(['assistant-1'])
    expect(plan.snapshot.turns[0]?.steeringMessageIds).toEqual([])
    expect(plan.snapshot.turns[0]?.assistantMessageId).toBeUndefined()
  })
  it('regenerates only the segment after the latest supplemental user', () => {
    const plan = planHarnessSessionRegenerate({ snapshot: steered(), boundaryMessageId: 'assistant-2',
      updatedAt: 9, signal: new AbortController().signal })
    expect(plan.snapshot.messages.map(message => message.id)).toEqual(['user-1', 'assistant-1', 'user-2'])
    expect(plan.snapshot.turns[0]?.outputMessageIds).toEqual(['assistant-1'])
  })
  it('branches and reverts at a steering boundary without retaining later output', () => {
    const source = steered()
    for (const boundaryMessageId of ['user-2', 'assistant-1']) {
      const branch = createHarnessSessionBranchSnapshot({ snapshot: source, boundaryMessageId,
        targetSessionId: 'branch', createdAt: 10 })
      expect(branch.messages.map(message => message.id)).toEqual(boundaryMessageId === 'user-2'
        ? ['user-1', 'assistant-1', 'user-2'] : ['user-1', 'assistant-1'])
    }
    const plan = planHarnessSessionRevert({ snapshot: source, boundaryMessageId: 'user-2',
      updatedAt: 9, signal: new AbortController().signal })
    expect(plan.snapshot.messages.map(message => message.id)).toEqual(['user-1', 'assistant-1'])
  })
})

function historySnapshot(): HarnessSessionSnapshot {
  return decodeHarnessSessionSnapshot({
    schemaVersion: 1,
    id: 'history-source',
    revision: 7,
    createdAt: 1,
    updatedAt: 8,
    modelId: 'model-1',
    systemPrompt: 'Be precise.',
    systemPromptCachePrefixLength: 'Be precise.'.length,
    messages: [{
      id: 'user-1',
      role: 'user',
      content: [text('first')],
      createdAt: 1,
    }, {
      id: 'assistant-1',
      role: 'assistant',
      content: [text('first answer')],
      createdAt: 2,
    }, {
      id: 'user-2',
      role: 'user',
      content: [text('second'), {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' },
        name: 'evidence.png',
      }],
      createdAt: 3,
      metadata: { displayContent: 'second' },
    }, {
      id: 'assistant-call-2',
      role: 'assistant',
      content: [],
      createdAt: 4,
      toolCalls: [{
        id: 'call-2',
        name: 'lookup',
        arguments: {},
        argumentsJson: '{}',
      }],
    }, {
      id: 'tool-2',
      role: 'tool',
      content: [text('lookup result')],
      createdAt: 5,
      toolResult: {
        callId: 'call-2',
        toolName: 'lookup',
        status: 'completed',
        isError: false,
      },
    }, {
      id: 'assistant-2',
      role: 'assistant',
      content: [text('second answer')],
      createdAt: 6,
    }, {
      id: 'user-3',
      role: 'user',
      content: [text('third')],
      createdAt: 7,
    }, {
      id: 'assistant-3',
      role: 'assistant',
      content: [text('third answer')],
      createdAt: 8,
    }],
    turns: [{
      id: 'turn-1',
      status: 'completed',
      startedAt: 1,
      completedAt: 2,
      inputMessageId: 'user-1',
      assistantMessageId: 'assistant-1',
      outputMessageIds: ['assistant-1'],
    }, {
      id: 'turn-2',
      status: 'completed',
      startedAt: 3,
      completedAt: 6,
      inputMessageId: 'user-2',
      assistantMessageId: 'assistant-2',
      outputMessageIds: ['assistant-call-2', 'tool-2', 'assistant-2'],
    }, {
      id: 'turn-3',
      status: 'completed',
      startedAt: 7,
      completedAt: 8,
      inputMessageId: 'user-3',
      assistantMessageId: 'assistant-3',
      outputMessageIds: ['assistant-3'],
    }],
    contextCheckpoints: [{
      id: 'checkpoint-1',
      createdAt: 2,
      sourceMessageCount: 2,
      sourceMessageIds: ['user-1', 'assistant-1'],
      summary: [text('first summary')],
      estimatedTokensBefore: 20,
      estimatedTokensAfter: 5,
    }, {
      id: 'checkpoint-user-2',
      createdAt: 3,
      sourceMessageCount: 3,
      sourceMessageIds: ['user-1', 'assistant-1', 'user-2'],
      summary: [text('through second user')],
      estimatedTokensBefore: 30,
      estimatedTokensAfter: 8,
    }, {
      id: 'checkpoint-tool-2',
      createdAt: 5,
      sourceMessageCount: 5,
      sourceMessageIds: [
        'user-1',
        'assistant-1',
        'user-2',
        'assistant-call-2',
        'tool-2',
      ],
      summary: [text('through lookup')],
      estimatedTokensBefore: 50,
      estimatedTokensAfter: 10,
    }],
    metadata: { owner: 'core', nested: { stable: true } },
  })
}

function editedUser(source: HarnessSessionSnapshot): HarnessMessage {
  const original = source.messages[2]!
  return {
    ...original,
    content: [text('edited second'), original.content[1]!],
    metadata: { displayContent: 'edited second' },
  }
}

describe('Harness session history planning', () => {
  it('plans edit-and-resend as a CAS rewrite with one unowned user tail', () => {
    const source = historySnapshot()
    const signal = new AbortController().signal
    const plan = planHarnessSessionEditAndResend({
      snapshot: source,
      boundaryMessageId: 'user-2',
      replacementMessage: editedUser(source),
      updatedAt: 20,
      signal,
    })

    expect(plan).toMatchObject({
      expectedRevision: 7,
      retainedMessageCount: 3,
      operation: 'edit_resend',
      boundaryMessageId: 'user-2',
      signal,
    })
    expect(plan.snapshot).toMatchObject({
      id: source.id,
      revision: 8,
      createdAt: source.createdAt,
      updatedAt: 20,
      modelId: source.modelId,
      systemPrompt: source.systemPrompt,
      systemPromptCachePrefixLength: source.systemPromptCachePrefixLength,
      metadata: source.metadata,
    })
    expect(plan.snapshot.messages.map((message) => message.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
    ])
    expect(plan.snapshot.messages.at(-1)).toMatchObject({
      id: 'user-2',
      role: 'user',
      content: [text('edited second'), expect.objectContaining({ type: 'image' })],
      metadata: { displayContent: 'edited second' },
    })
    expect(plan.snapshot.turns.map((turn) => turn.id)).toEqual(['turn-1'])
    expect(plan.snapshot.contextCheckpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'checkpoint-1',
    ])
    expect(Object.isFrozen(plan.snapshot)).toBe(true)
    expect(Object.isFrozen(plan.snapshot.messages)).toBe(true)
  })

  it('uses the same edit plan for exact resend without changing the durable user', () => {
    const source = historySnapshot()
    const plan = planHarnessSessionEditAndResend({
      snapshot: source,
      boundaryMessageId: 'user-2',
      updatedAt: 21,
      signal: new AbortController().signal,
    })

    expect(plan.snapshot.messages.at(-1)).toEqual(source.messages[2])
    expect(plan.snapshot.turns.map((turn) => turn.id)).toEqual(['turn-1'])
    expect(plan.snapshot.turns.some((turn) => turn.inputMessageId === 'user-2')).toBe(false)
    expect(plan.snapshot.contextCheckpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'checkpoint-1',
    ])
  })

  it('regenerates from the first output and never leaves a partial tool batch', () => {
    const source = historySnapshot()
    const plan = planHarnessSessionRegenerate({
      snapshot: source,
      boundaryMessageId: 'assistant-2',
      updatedAt: 22,
      signal: new AbortController().signal,
    })

    expect(plan.operation).toBe('regenerate')
    expect(plan.retainedMessageCount).toBe(3)
    expect(plan.snapshot.messages.map((message) => message.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
    ])
    expect(plan.snapshot.turns.map((turn) => turn.id)).toEqual(['turn-1'])
    expect(plan.snapshot.contextCheckpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'checkpoint-1',
    ])
  })

  it('expands intermediate assistant actions to their complete turn boundary', () => {
    const source = historySnapshot()
    const signal = new AbortController().signal

    const regenerate = planHarnessSessionRegenerate({
      snapshot: source,
      boundaryMessageId: 'assistant-call-2',
      updatedAt: 22,
      signal,
    })
    const branch = createHarnessSessionBranchSnapshot({
      snapshot: source,
      boundaryMessageId: 'assistant-call-2',
      targetSessionId: 'complete-turn-branch',
      createdAt: 30,
    })

    expect(regenerate.boundaryMessageId).toBe('assistant-call-2')
    expect(regenerate.snapshot.messages.map((message) => message.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
    ])
    expect(branch.messages.map((message) => message.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
      'assistant-call-2',
      'tool-2',
      'assistant-2',
    ])
    expect(branch.turns.map((turn) => turn.id)).toEqual(['turn-1', 'turn-2'])
  })

  it('truncates users literally and assistant activity at the complete-turn boundary', () => {
    const source = historySnapshot()
    const signal = new AbortController().signal
    const fromUser = planHarnessSessionRevert({
      snapshot: source,
      boundaryMessageId: 'user-2',
      updatedAt: 23,
      signal,
    })
    const fromIntermediateAssistant = planHarnessSessionTruncate({
      snapshot: source,
      boundaryMessageId: 'assistant-call-2',
      updatedAt: 23,
      signal,
    })

    expect(fromUser.snapshot.messages.map((message) => message.id)).toEqual([
      'user-1',
      'assistant-1',
    ])
    expect(fromIntermediateAssistant.boundaryMessageId).toBe('assistant-call-2')
    expect(fromIntermediateAssistant.snapshot.messages.map((message) => message.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
    ])
    expect(fromIntermediateAssistant.snapshot.messages.at(-1)?.role).toBe('user')
    expect(fromIntermediateAssistant.snapshot.turns.map((turn) => turn.id)).toEqual(['turn-1'])
  })

  it('creates revision-zero branches through a user or complete assistant turn', () => {
    const source = historySnapshot()
    const throughUser = createHarnessSessionBranchSnapshot({
      snapshot: source,
      boundaryMessageId: 'user-2',
      targetSessionId: 'branch-user',
      createdAt: 30,
    })
    const throughAssistant = createHarnessSessionBranchSnapshot({
      snapshot: source,
      boundaryMessageId: 'assistant-2',
      targetSessionId: 'branch-assistant',
      createdAt: 31,
      metadata: { branch: true },
    })

    expect(throughUser).toMatchObject({
      id: 'branch-user',
      revision: 0,
      createdAt: 30,
      updatedAt: 30,
      modelId: source.modelId,
      systemPrompt: source.systemPrompt,
      systemPromptCachePrefixLength: source.systemPromptCachePrefixLength,
      metadata: source.metadata,
    })
    expect(throughUser.messages.map((message) => message.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
    ])
    expect(throughUser.turns.map((turn) => turn.id)).toEqual(['turn-1'])
    expect(throughUser.contextCheckpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'checkpoint-1',
      'checkpoint-user-2',
    ])

    expect(throughAssistant).toMatchObject({
      id: 'branch-assistant',
      revision: 0,
      metadata: { branch: true },
    })
    expect(throughAssistant.messages.map((message) => message.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
      'assistant-call-2',
      'tool-2',
      'assistant-2',
    ])
    expect(throughAssistant.turns.map((turn) => turn.id)).toEqual(['turn-1', 'turn-2'])
  })

  it('supports before_boundary checkpoint exclusion, multi-retry user boundaries, and full-head forks', () => {
    const base = historySnapshot()
    const fullMessageIds = [...base.messages.map((message) => message.id), 'user-4']
    const withRetriedFailure = decodeHarnessSessionSnapshot({
      ...base,
      messages: [...base.messages, {
        id: 'user-4',
        role: 'user',
        content: [text('retry me')],
        createdAt: 9,
      }],
      turns: [...base.turns, {
        id: 'turn-4a',
        status: 'failed',
        startedAt: 9,
        completedAt: 10,
        inputMessageId: 'user-4',
        outputMessageIds: [],
        error: { code: 'provider_activity_interrupted', message: 'first failure' },
        samplingCheckpoint: {
          requestId: 'req-4a',
          messageIds: fullMessageIds,
          contextCheckpointIds: ['checkpoint-user-2'],
          modelTurn: 1,
          attempt: 1,
        },
      }, {
        id: 'turn-4b',
        status: 'failed',
        startedAt: 11,
        completedAt: 12,
        inputMessageId: 'user-4',
        continuationOf: 'turn-4a',
        outputMessageIds: [],
        error: { code: 'provider_activity_interrupted', message: 'second failure' },
        samplingCheckpoint: {
          requestId: 'req-4b',
          messageIds: fullMessageIds,
          contextCheckpointIds: ['checkpoint-user-2'],
          modelTurn: 1,
          attempt: 1,
        },
      }],
    })

    const beforeBoundary = createHarnessSessionBranchSnapshot({
      snapshot: withRetriedFailure,
      boundaryMessageId: 'user-2',
      checkpointRetention: 'before_boundary',
      targetSessionId: 'branch-before-compaction',
      createdAt: 40,
    })
    expect(beforeBoundary.contextCheckpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'checkpoint-1',
    ])

    const retriedUserBoundary = createHarnessSessionBranchSnapshot({
      snapshot: withRetriedFailure,
      boundaryMessageId: 'user-4',
      checkpointRetention: 'before_boundary',
      targetSessionId: 'branch-retried-user',
      createdAt: 41,
    })
    expect(retriedUserBoundary.messages.at(-1)?.id).toBe('user-4')
    expect(retriedUserBoundary.turns.map((turn) => turn.id)).toEqual(['turn-1', 'turn-2', 'turn-3'])

    const fullHead = createHarnessSessionBranchSnapshot({
      snapshot: withRetriedFailure,
      targetSessionId: 'branch-full-head',
      createdAt: 42,
    })
    expect(fullHead.messages.map((message) => message.id)).toEqual(
      withRetriedFailure.messages.map((message) => message.id),
    )
    expect(fullHead.turns.map((turn) => turn.id)).toEqual([
      'turn-1',
      'turn-2',
      'turn-3',
      'turn-4a',
      'turn-4b',
    ])
    expect(fullHead.turns.at(-1)?.samplingCheckpoint).toMatchObject({
      requestId: 'req-4b',
    })
    expect(fullHead.contextCheckpoints.map((checkpoint) => checkpoint.id)).toEqual(
      withRetriedFailure.contextCheckpoints.map((checkpoint) => checkpoint.id),
    )
  })

  it('rejects running snapshots, unsafe interleaving, and replacement identity changes', () => {
    const source = historySnapshot()
    const signal = new AbortController().signal
    const running = decodeHarnessSessionSnapshot({
      ...source,
      revision: 8,
      updatedAt: 9,
      messages: [...source.messages, {
        id: 'running-user',
        role: 'user',
        content: [text('running')],
        createdAt: 9,
      }],
      turns: [...source.turns, {
        id: 'running-turn',
        status: 'running',
        startedAt: 9,
        inputMessageId: 'running-user',
        outputMessageIds: [],
        runtimeId: 'live-runtime',
      }],
    })
    expect(() => planHarnessSessionRevert({
      snapshot: running,
      boundaryMessageId: 'user-2',
      updatedAt: 24,
      signal,
    })).toThrowError(expect.objectContaining({ reason: 'running_turn' }))

    expect(() => planHarnessSessionEditAndResend({
      snapshot: source,
      boundaryMessageId: 'user-2',
      replacementMessage: { ...editedUser(source), id: 'forged-user' },
      updatedAt: 24,
      signal,
    })).toThrowError(expect.objectContaining({ reason: 'replacement_identity_mismatch' }))

    const interleaved = decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: 'interleaved',
      revision: 1,
      createdAt: 1,
      updatedAt: 4,
      messages: [{
        id: 'interleaved-user-1',
        role: 'user',
        content: [text('one')],
        createdAt: 1,
      }, {
        id: 'interleaved-user-2',
        role: 'user',
        content: [text('two')],
        createdAt: 2,
      }, {
        id: 'interleaved-assistant-2',
        role: 'assistant',
        content: [text('two answer')],
        createdAt: 3,
      }, {
        id: 'interleaved-assistant-1',
        role: 'assistant',
        content: [text('one answer')],
        createdAt: 4,
      }],
      turns: [{
        id: 'interleaved-turn-1',
        status: 'completed',
        startedAt: 1,
        completedAt: 4,
        inputMessageId: 'interleaved-user-1',
        assistantMessageId: 'interleaved-assistant-1',
        outputMessageIds: ['interleaved-assistant-1'],
      }, {
        id: 'interleaved-turn-2',
        status: 'completed',
        startedAt: 2,
        completedAt: 3,
        inputMessageId: 'interleaved-user-2',
        assistantMessageId: 'interleaved-assistant-2',
        outputMessageIds: ['interleaved-assistant-2'],
      }],
      contextCheckpoints: [],
    })
    expect(() => createHarnessSessionBranchSnapshot({
      snapshot: interleaved,
      boundaryMessageId: 'interleaved-assistant-2',
      targetSessionId: 'interleaved-branch',
      createdAt: 5,
    })).toThrowError(expect.objectContaining({ reason: 'boundary_splits_turn' }))
  })

  it('exposes typed history errors for missing and invalid boundaries', () => {
    const source = historySnapshot()
    const signal = new AbortController().signal
    let failure: unknown
    try {
      planHarnessSessionRevert({
        snapshot: source,
        boundaryMessageId: 'missing',
        updatedAt: 25,
        signal,
      })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(HarnessSessionHistoryError)
    expect(failure).toMatchObject({
      code: 'session_history_operation_invalid',
      sessionId: source.id,
      operation: 'revert',
      reason: 'boundary_not_found',
    })
  })
})

describe('planHarnessSessionLivePrefixBranch', () => {
  it('branches the settled contiguous prefix while a parent turn is actively running without mutating the source', () => {
    const base = historySnapshot()
    const liveSource = decodeHarnessSessionSnapshot({
      ...base,
      messages: [
        ...base.messages.slice(0, 6),
        { id: 'user-live', role: 'user', content: [text('delegate task now')], createdAt: 10 },
        {
          id: 'assistant-live-call',
          role: 'assistant',
          content: [],
          createdAt: 11,
          toolCalls: [{ id: 'spawn-1', name: 'dispatch_agent_task', arguments: { prompt: 'go' }, argumentsJson: '{"prompt":"go"}' }],
        },
      ],
      turns: [
        base.turns[0]!,
        base.turns[1]!,
        {
          id: 'turn-live',
          status: 'running',
          startedAt: 10,
          inputMessageId: 'user-live',
          outputMessageIds: ['assistant-live-call'],
          runtimeId: 'rt-1',
        },
      ],
      contextCheckpoints: [{
        id: 'cp-retained',
        createdAt: 6,
        sourceMessageCount: 2,
        sourceMessageIds: ['user-1', 'assistant-1'],
        summary: [text('checkpoint 1')],
        estimatedTokensBefore: 100,
        estimatedTokensAfter: 20,
      }, {
        id: 'cp-beyond-cut',
        createdAt: 11,
        sourceMessageCount: 8,
        sourceMessageIds: [
          'user-1', 'assistant-1', 'user-2', 'assistant-call-2', 'tool-2', 'assistant-2',
          'user-live', 'assistant-live-call',
        ],
        summary: [text('checkpoint 2')],
        estimatedTokensBefore: 300,
        estimatedTokensAfter: 50,
      }],
    })

    const branched = planHarnessSessionLivePrefixBranch({
      snapshot: liveSource,
      targetSessionId: 'child-fork-1',
      createdAt: 20,
      beforeTurnId: 'turn-live',
      metadata: { forkedChild: true },
    })

    expect(branched.cut).toEqual({
      empty: false,
      retainedTurnCount: 2,
      retainedMessageCount: 6,
      boundaryMessageId: 'assistant-2',
      droppedTurnIds: ['turn-live'],
      stopReason: 'before_turn',
    })
    expect(branched.snapshot.id).toBe('child-fork-1')
    expect(branched.snapshot.revision).toBe(0)
    expect(branched.snapshot.messages.map(m => m.id)).toEqual([
      'user-1', 'assistant-1', 'user-2', 'assistant-call-2', 'tool-2', 'assistant-2',
    ])
    expect(branched.snapshot.contextCheckpoints.map(cp => cp.id)).toEqual(['cp-retained'])
    expect(branched.snapshot.metadata).toEqual({ forkedChild: true })
  })

  it('produces a clean empty child snapshot when forking on the very first running turn', () => {
    const firstTurnRunning = decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: 'parent-first-turn',
      revision: 1,
      createdAt: 1,
      updatedAt: 2,
      messages: [
        { id: 'u1', role: 'user', content: [text('first prompt')], createdAt: 1 },
      ],
      turns: [{
        id: 't1',
        status: 'running',
        startedAt: 1,
        inputMessageId: 'u1',
        outputMessageIds: [],
        runtimeId: 'rt-1',
      }],
      contextCheckpoints: [],
    })

    const branched = planHarnessSessionLivePrefixBranch({
      snapshot: firstTurnRunning,
      targetSessionId: 'child-empty',
      createdAt: 5,
      beforeTurnId: 't1',
    })

    expect(branched.cut.empty).toBe(true)
    expect(branched.cut.retainedTurnCount).toBe(0)
    expect(branched.cut.retainedMessageCount).toBe(0)
    expect(branched.snapshot.messages).toEqual([])
    expect(branched.snapshot.turns).toEqual([])
  })

  it('retains closed balanced tool rounds from an active running turn when includeClosedRunningTurnPrefix is true while excluding unsettled batches', async () => {
    const runningWithClosedRounds = decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: 'parent-live-turn1',
      revision: 3,
      createdAt: 1,
      updatedAt: 10,
      systemPrompt: 'Inspect the repository.',
      messages: [
        { id: 'u1', role: 'user', content: [text('Audit mobile repo')], createdAt: 1 },
        {
          id: 'a1',
          role: 'assistant',
          content: [],
          toolCalls: [{ id: 'c-glob', name: 'glob', arguments: {}, argumentsJson: '{}' }],
          createdAt: 2,
        },
        {
          id: 't1',
          role: 'tool',
          content: [text('apps/reader/src/App.tsx')],
          toolResult: { callId: 'c-glob', toolName: 'glob', status: 'completed', isError: false },
          createdAt: 3,
        },
        {
          id: 'a2',
          role: 'assistant',
          content: [],
          toolCalls: [{ id: 'c-read', name: 'read', arguments: {}, argumentsJson: '{}' }],
          createdAt: 4,
        },
        {
          id: 't2',
          role: 'tool',
          content: [text('export function App() {}')],
          toolResult: { callId: 'c-read', toolName: 'read', status: 'completed', isError: false },
          createdAt: 5,
        },
        {
          id: 'a3-open-spawn',
          role: 'assistant',
          content: [],
          toolCalls: [{ id: 'c-spawn', name: 'spawn_agent', arguments: {}, argumentsJson: '{}' }],
          createdAt: 6,
        },
      ],
      turns: [{
        id: 't1',
        status: 'running',
        startedAt: 1,
        inputMessageId: 'u1',
        assistantMessageId: 'a-reserved-final',
        assistantMetadata: { reserved: true },
        outputMessageIds: ['a1', 't1', 'a2', 't2', 'a3-open-spawn'],
        runtimeId: 'rt-parent',
      }],
      contextCheckpoints: [],
    })

    // Default remains strict before-turn cut.
    const defaultCut = planHarnessSessionLivePrefixBranch({
      snapshot: runningWithClosedRounds,
      targetSessionId: 'child-default',
      createdAt: 20,
      beforeTurnId: 't1',
    })
    expect(defaultCut.cut.empty).toBe(true)
    expect(defaultCut.cut.stopReason).toBe('before_turn')

    // Intra-turn closed prefix retains u1, a1, t1, a2, t2 and drops unsettled a3-open-spawn.
    const intraTurnCut = planHarnessSessionLivePrefixBranch({
      snapshot: runningWithClosedRounds,
      targetSessionId: 'child-intra-fork',
      createdAt: 20,
      beforeTurnId: 't1',
      includeClosedRunningTurnPrefix: true,
    })
    expect(intraTurnCut.cut).toEqual({
      empty: false,
      retainedTurnCount: 1,
      retainedMessageCount: 5,
      boundaryMessageId: 't2',
      droppedTurnIds: [],
      stopReason: 'intra_turn_closed_prefix',
    })
    expect(intraTurnCut.snapshot.messages.map((m) => m.id)).toEqual(['u1', 'a1', 't1', 'a2', 't2'])
    expect(intraTurnCut.snapshot.turns).toHaveLength(1)
    expect(intraTurnCut.snapshot.turns[0]).toMatchObject({
      id: 't1',
      status: 'cancelled',
      completedAt: 20,
      inputMessageId: 'u1',
      outputMessageIds: ['a1', 't1', 'a2', 't2'],
    })

    // Verify a forked child runtime can import and append a new turn seamlessly after t2.
    const storage = createInMemoryHarnessStorage()
    await storage.importSession!({
      snapshot: intraTurnCut.snapshot,
      expectedSource: { kind: 'absent' },
      signal: new AbortController().signal,
    })
    let observedMessageCount = 0
    const core = createHarnessCore({
      storage,
      model: {
        async *stream(req) {
          observedMessageCount = req.messages.length
          yield { type: 'text_delta', delta: 'Reviewed from forked intra-turn prefix.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })
    const childEvents: HarnessEvent[] = []
    for await (const ev of core.runTurn({
      sessionId: 'child-intra-fork',
      message: [text('Focus on ReaderScreen anchor logic.')],
    })) {
      childEvents.push(ev)
    }
    expect(childEvents.at(-1)?.type).toBe('turn_completed')
    expect(observedMessageCount).toBe(6)
  })
})
