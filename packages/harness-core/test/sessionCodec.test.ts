// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import {
  cloneFrozenJsonValue,
  cloneJsonValue,
  createHarnessCore,
  createHarnessDeferredMessage,
  createHarnessSessionBranchSnapshot,
  createInMemoryHarnessStorage,
  decodeHarnessDeferredSessionSnapshot,
  decodeHarnessMessage,
  decodeHarnessSamplingCheckpointWithMessagePrefix,
  decodeHarnessTextMessage,
  decodeHarnessSessionSnapshot,
  decodeHarnessSessionSnapshotBoundary,
  HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION,
  isJsonValue,
  isModelVisibleMessage,
  planHarnessSessionRegenerate,
  serializeJson,
} from '../src/index.js'
import { appendVerifiedToolSettlement, decodeHarnessSessionSnapshotRevision } from '../src/sessionCodec.js'
import type {
  HarnessModel,
  HarnessSessionSnapshot,
  HarnessStorage,
  JsonObject,
  JsonValue,
} from '../src/index.js'

it('decodes text columns with the same scalar and immutability guarantees as a full envelope', () => {
  for (const role of ['user', 'assistant']) {
    const message = decodeHarnessTextMessage('id', role, '', -0)
    expect(message).toEqual(decodeHarnessMessage({ id: 'id', role, content: [{ type: 'text', text: '' }], createdAt: 0 }))
    expect(Object.isFrozen(message.content[0])).toBe(true)
    expect(Object.isFrozen(message.content)).toBe(true)
    expect(Object.isFrozen(message)).toBe(true)
  }
  expect(() => decodeHarnessTextMessage('', 'user', '', 0)).toThrow()
  expect(() => decodeHarnessTextMessage('id', 'tool', '', 0)).toThrow()
  expect(() => decodeHarnessTextMessage('id', 'user', {}, 0)).toThrow()
  expect(() => decodeHarnessTextMessage('id', 'user', '', -1)).toThrow()
})

it('preserves supplemental inputs and rejects output or reused input identities', () => {
  const source = validSnapshot()
  const user = { id: 'steer', role: 'user', content: [{ type: 'text', text: 'additional' }], createdAt: 4 }
  const snapshot = { ...source, messages: [...source.messages.slice(0, -1), user, source.messages.at(-1)],
    turns: source.turns.map(turn => ({ ...turn, steeringMessageIds: ['steer'] })) }
  expect(decodeHarnessSessionSnapshot(snapshot).turns[0]?.steeringMessageIds).toEqual(['steer'])
  for (const ids of [['user-1'], ['assistant-call'], ['steer', 'steer']]) {
    expect(() => decodeHarnessSessionSnapshot({ ...snapshot,
      turns: source.turns.map(turn => ({ ...turn, steeringMessageIds: ids })),
    })).toThrow()
  }
})

function validSnapshot(): HarnessSessionSnapshot {
  return {
    schemaVersion: 1,
    id: 'session-1',
    revision: 2,
    createdAt: 1,
    updatedAt: 4,
    modelId: 'model-1',
    systemPrompt: 'Be concise.',
    messages: [{
      id: 'user-1',
      role: 'user',
      content: [{ type: 'text', text: 'Find this.' }, {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' },
        detail: 'high',
        name: 'map.png',
        width: 1,
        height: 2,
      }],
      createdAt: 1,
      metadata: { offset: -0 },
    }, {
      id: 'assistant-call',
      role: 'assistant',
      content: [],
      createdAt: 2,
      reasoning: 'Need one lookup.',
      finishReason: 'tool_calls',
      modelMetadata: [{ providerEvent: 1 }],
      toolCalls: [{
        id: 'call-1',
        name: 'lookup',
        arguments: { offset: -0 },
        argumentsJson: '{"offset":-0}',
      }],
    }, {
      id: 'tool-1',
      role: 'tool',
      content: [{
        type: 'image',
        source: { type: 'url', url: 'https://example.test/map', mediaType: 'image/png' },
        detail: 'auto',
      }],
      createdAt: 3,
      toolResult: {
        callId: 'call-1',
        toolName: 'lookup',
        status: 'completed',
        isError: false,
      },
    }, {
      id: 'assistant-1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Go east.' }],
      createdAt: 4,
      finishReason: 'stop',
    }],
    turns: [{
      id: 'turn-1',
      status: 'completed',
      startedAt: 1,
      completedAt: 4,
      inputMessageId: 'user-1',
      assistantMessageId: 'assistant-1',
      assistantMetadata: { correlation: 'one' },
      outputMessageIds: ['assistant-call', 'tool-1', 'assistant-1'],
      runtimeId: 'runtime-1',
      modelId: 'model-1',
    }],
    contextCheckpoints: [{
      id: 'checkpoint-1',
      createdAt: 4,
      sourceMessageCount: 3,
      sourceMessageIds: ['user-1', 'assistant-call', 'tool-1'],
      summary: [{ type: 'text', text: 'The lookup found an east route.' }],
      estimatedTokensBefore: 100,
      estimatedTokensAfter: 20,
      metadata: { source: 'model' },
    }],
    metadata: { host: 'test' },
  }
}

it('round-trips structural cache hints and rejects offsets that cannot identify a text boundary', () => {
  const snapshot = { ...validSnapshot(), systemPrompt: 'Stable 🌏\n\nDynamic', systemPromptCachePrefixLength: 'Stable 🌏'.length }
  const persisted = JSON.parse(JSON.stringify(snapshot))
  expect(decodeHarnessSessionSnapshot(persisted)).toEqual(persisted)
  expect(decodeHarnessSessionSnapshot({ ...snapshot, systemPromptCachePrefixLength: 0 }).systemPromptCachePrefixLength).toBe(0)
  for (const invalid of [-1, 0.5, 1_000, '9', 8]) {
    expect(() => decodeHarnessSessionSnapshot({ ...snapshot, systemPromptCachePrefixLength: invalid })).toThrow(/systemPromptCachePrefixLength/)
  }
  const { systemPrompt: _prompt, ...withoutPrompt } = snapshot
  expect(() => decodeHarnessSessionSnapshot(withoutPrompt)).toThrow(/systemPromptCachePrefixLength/)
})

function mutableSnapshot(): Record<string, any> {
  return structuredClone(validSnapshot()) as unknown as Record<string, any>
}

describe('Harness session codecs', () => {
  it('revalidates caller-owned message arrays across deferred loads', () => {
    const source = mutableSnapshot()
    const first = decodeHarnessDeferredSessionSnapshot(source)
    decodeHarnessDeferredSessionSnapshot({ ...source, messages: [...source.messages] })
    source.messages[0].content[0].text = 'New payload'
    const next = decodeHarnessDeferredSessionSnapshot(source)
    expect(next.messages[0]!.content[0]).toEqual({ type: 'text', text: 'New payload' })
    expect(first.messages[0]!.content[0]).toEqual({ type: 'text', text: 'Find this.' })
    source.messages[1].id = source.messages[0].id
    expect(() => decodeHarnessDeferredSessionSnapshot(source)).toThrow(/duplicate ids/)
  })

  it('extends only an exact open tool batch and keeps previous snapshots valid for siblings', () => {
    const source = validSnapshot()
    const owner = source.messages[1]!
    const call = owner.toolCalls![0]!
    const start = decodeHarnessSessionSnapshot({
      ...source, contextCheckpoints: [],
      messages: [source.messages[0], { ...owner, toolCalls: [call, { ...call, id: 'call-2' }] }],
      turns: [{ id: 'turn', status: 'running', startedAt: 1, inputMessageId: 'user-1',
        assistantMessageId: 'reserved', outputMessageIds: [owner.id] }],
    })
    const result = source.messages[2]!
    const append = (snapshot: HarnessSessionSnapshot, value: typeof result) => appendVerifiedToolSettlement(snapshot, 'turn', value, () => 5)
    expect(append(start, { ...result, id: 'reserved' })).toBeUndefined()
    const first = append(start, result)!
    expect(first).toBeDefined()
    expect(append(first, { ...result, id: 'duplicate-call' })).toBeUndefined()
    const other = { ...result, id: 'tool-2', toolResult: { ...result.toolResult!, callId: 'call-2' } }
    expect(() => appendVerifiedToolSettlement(first, 'turn', other, () => first.createdAt - 1)).toThrow(/updatedAt/)
    expect(() => appendVerifiedToolSettlement(first, 'turn', other, () => NaN)).toThrow(/updatedAt/)
    const last = append(first, other)!
    expect(last).toEqual(decodeHarnessSessionSnapshot(last))
    expect(last.turns[0]!.outputMessageIds).toEqual([owner.id, result.id, other.id])
    expect(start.messages).toHaveLength(2)
    expect(first.messages).toHaveLength(3)
  })

  it('reuses a context checkpoint only for an immutable verified message prefix', () => {
    const old = decodeHarnessSessionSnapshot(validSnapshot())
    const next = decodeHarnessSessionSnapshotRevision({ ...old, revision: old.revision + 1 }, old)
    expect(next.contextCheckpoints[0]).toBe(old.contextCheckpoints[0])
    const invalid = { ...old.contextCheckpoints[0]!, sourceMessageIds: ['wrong', 'assistant-call', 'tool-1'] }
    expect(() => decodeHarnessSessionSnapshotRevision({ ...next, contextCheckpoints: [invalid] }, next)).toThrow(/prefix/)
  })

  it('retains nested ownership across overlapping async batches during incremental settlement', () => {
    const source = validSnapshot()
    const work = source.messages[1]!
    const call = work.toolCalls![0]!
    const nextBatch = { ...work, id: 'second-batch', toolCalls: [{ ...call, id: 'call-2' }] }
    const start = decodeHarnessSessionSnapshot({
      ...source, contextCheckpoints: [],
      messages: [source.messages[0], { ...work, toolCalls: [{ ...call, async: true }] }, nextBatch],
      turns: [{ id: 'turn', status: 'running', startedAt: 1, inputMessageId: 'user-1', outputMessageIds: [work.id, nextBatch.id] }],
    })
    const nested = { modelVisibility: 'history_only' as const, metadata: { harnessNestedToolV1: { parentCallId: call.id, modelTurn: 1 } } }
    const child = { ...work, ...nested, id: 'child-start', toolCalls: [{ ...call, id: 'child' }] }
    const append = (snapshot: HarnessSessionSnapshot, message: typeof work) => appendVerifiedToolSettlement(snapshot, 'turn', message, () => 6)
    const withChild = append(start, child)!
    const result = source.messages[2]!
    expect(append(withChild, result)).toBeUndefined()
    const otherDone = append(withChild, { ...result, id: 'second-result', toolResult: { ...result.toolResult!, callId: 'call-2' } })!
    const childDone = append(otherDone, { ...result, ...nested, id: 'child-done', toolResult: { ...result.toolResult!, callId: 'child' } })!
    const final = append(childDone, result)!
    expect(final).toEqual(decodeHarnessSessionSnapshot(final))
  })

  it('reuses sampling checks only for an unchanged transcript prefix and live context checkpoints', () => {
    const source = validSnapshot()
    const previous = decodeHarnessSessionSnapshot({
      ...source,
      turns: source.turns.map((turn) => ({
        ...turn,
        samplingCheckpoint: {
          requestId: 'sampling-1',
          messageIds: source.messages.map((message) => message.id),
          contextCheckpointIds: ['checkpoint-1'],
          modelTurn: 1,
          attempt: 1,
        },
      })),
    })
    const next = { ...previous, revision: previous.revision + 1 }
    expect(decodeHarnessSessionSnapshotRevision(next, previous)).toEqual(decodeHarnessSessionSnapshot(next))
    expect(() => decodeHarnessSessionSnapshotRevision({ ...next, contextCheckpoints: [] }, previous))
      .toThrow('sampling checkpoint does not match durable history')

    const rewritten = {
      ...next,
      messages: next.messages.map((message) => message.id === 'user-1' ? { ...message, id: 'rewritten-user' } : message),
      turns: next.turns.map((turn) => ({ ...turn, inputMessageId: 'rewritten-user' })),
      contextCheckpoints: next.contextCheckpoints.map((checkpoint) => ({
        ...checkpoint,
        sourceMessageIds: ['rewritten-user', ...checkpoint.sourceMessageIds.slice(1)],
      })),
    }
    expect(() => decodeHarnessSessionSnapshotRevision(rewritten, previous))
      .toThrow('sampling checkpoint does not match durable history')
  })

  it('materializes deferred transcripts and compact sampling checkpoints across JSON and history APIs while validating untrusted shapes', () => {
    const complete = decodeHarnessSessionSnapshot(validSnapshot())
    const ids = Object.freeze(complete.messages.map((message) => message.id))
    const compactSampling = decodeHarnessSamplingCheckpointWithMessagePrefix({
      requestId: 'sampling-compact',
      contextCheckpointIds: ['checkpoint-1'],
      modelTurn: 1,
      attempt: 1,
    }, ids, ids.length)
    const withCompactSampling = decodeHarnessSessionSnapshotBoundary({
      ...complete,
      turns: complete.turns.map((turn) => ({ ...turn, samplingCheckpoint: compactSampling })),
    })
    const clonedCompact = cloneJsonValue(withCompactSampling as unknown as JsonValue) as Record<string, any>
    expect(Object.isFrozen(clonedCompact)).toBe(false)
    expect(clonedCompact.turns[0].samplingCheckpoint.messageIds).toEqual([...ids])

    let loads = 0
    const deferredUser = createHarnessDeferredMessage({
      id: complete.messages[0]!.id,
      role: complete.messages[0]!.role,
      createdAt: complete.messages[0]!.createdAt,
      keys: Object.keys(complete.messages[0]!),
      modelVisible: isModelVisibleMessage(complete.messages[0]!),
    }, () => {
      loads += 1
      return complete.messages[0]!
    })
    const deferred = decodeHarnessDeferredSessionSnapshot({
      ...withCompactSampling,
      messages: [deferredUser, ...withCompactSampling.messages.slice(1)],
    })
    expect(loads).toBe(0)
    expect(isJsonValue(deferred)).toBe(true)
    expect(loads).toBe(1)
    expect(serializeJson(deferred as unknown as JsonValue)).toBe(serializeJson(withCompactSampling as unknown as JsonValue))
    expect(cloneFrozenJsonValue(deferredUser as unknown as JsonValue)).toEqual(complete.messages[0])
    expect(cloneJsonValue(deferred as unknown as JsonValue)).toEqual(clonedCompact)
    expect(decodeHarnessMessage(deferredUser)).toEqual(complete.messages[0])
    expect(decodeHarnessSessionSnapshot({ ...deferred, revision: deferred.revision + 1 }).messages[0]).toEqual(complete.messages[0])
    expect(createHarnessSessionBranchSnapshot({
      snapshot: deferred,
      targetSessionId: 'branch-from-deferred',
      createdAt: 99,
    }).messages).toEqual(complete.messages)
    expect(planHarnessSessionRegenerate({
      snapshot: deferred,
      boundaryMessageId: complete.messages.at(-1)!.id,
      updatedAt: 100,
      signal: new AbortController().signal,
    }).retainedMessageCount).toBe(1)

    expect(() => createHarnessDeferredMessage({
      id: '',
      role: 'user',
      createdAt: 1,
      keys: ['id', 'role', 'content', 'createdAt'],
      modelVisible: true,
    }, () => complete.messages[0]!)).toThrow()
    const mismatched = createHarnessDeferredMessage({
      id: complete.messages[0]!.id,
      role: 'user',
      createdAt: complete.messages[0]!.createdAt,
      keys: Object.keys(complete.messages[0]!),
      modelVisible: true,
    }, () => decodeHarnessTextMessage('other-id', 'user', 'body', complete.messages[0]!.createdAt))
    expect(() => mismatched.content).toThrow('Deferred Harness message does not match its declared shape')
  })

  it('shares rechecked mutable history and detaches later edits without losing aliases or key order', () => {
    const input = mutableSnapshot()
    const nested = { note: 'before' }
    input.metadata = { nested, other: nested }
    const first = decodeHarnessSessionSnapshotBoundary(input)
    input.revision++
    const second = decodeHarnessSessionSnapshotBoundary(input)
    expect(second.revision).toBe(first.revision + 1)
    expect(second.messages[0]).toBe(first.messages[0])
    expect(second.turns[0]).toBe(first.turns[0])
    expect(second.metadata).toBe(first.metadata)

    nested.note = 'after'
    delete input.metadata.nested
    input.metadata.nested = nested
    input.messages[0].content[0].text = 'Edited'
    const changed = decodeHarnessSessionSnapshotBoundary(input)
    expect(Object.keys(changed.metadata!)).toEqual(['other', 'nested'])
    expect(changed.metadata!.nested).toBe(changed.metadata!.other)
    expect(changed.metadata!.nested).toEqual({ note: 'after' })
    expect(changed.messages[0]?.content[0]).toEqual({ type: 'text', text: 'Edited' })
    expect(first.messages[0]?.content[0]).toEqual({ type: 'text', text: 'Find this.' })
    expect(first.metadata!.nested).toEqual({ note: 'before' })
  })

  it('revalidates mutable descriptors, cycles, sparse arrays and turn ownership after a cache hit', () => {
    const input = mutableSnapshot()
    decodeHarnessSessionSnapshotBoundary(input)
    decodeHarnessSessionSnapshotBoundary(input)
    let invoked = false
    const text = input.messages[0].content[0]
    Object.defineProperty(text, 'text', { configurable: true, get() { invoked = true; return 'unsafe' } })
    expect(() => decodeHarnessSessionSnapshotBoundary(input)).toThrow('finite, acyclic JSON')
    expect(invoked).toBe(false)
    Object.defineProperty(text, 'text', { configurable: true, value: 'restored', writable: true })
    input.metadata = { cyclic: input }
    expect(() => decodeHarnessSessionSnapshotBoundary(input)).toThrow('finite, acyclic JSON')
    delete input.metadata
    const user = input.messages[0]
    delete input.messages[0]
    expect(() => decodeHarnessSessionSnapshotBoundary(input)).toThrow('dense arrays')
    input.messages[0] = user
    input.turns[0].outputMessageIds[1] = 'missing'
    expect(() => decodeHarnessSessionSnapshotBoundary(input)).toThrow('invalid message reference')
    input.turns[0].outputMessageIds[1] = 'tool-1'
    expect(decodeHarnessSessionSnapshotBoundary(input).messages[0]?.content[0]).toEqual({ type: 'text', text: 'restored' })
  })

  it('exports one version and returns a detached, deeply frozen canonical v1 snapshot', () => {
    const input = mutableSnapshot()
    const decoded = decodeHarnessSessionSnapshot(input)

    expect(HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION).toBe(1)
    expect(JSON.parse(JSON.stringify(decoded))).toEqual(JSON.parse(JSON.stringify(validSnapshot())))
    expect(Object.is(decoded.messages[0]?.metadata?.offset, -0)).toBe(false)
    expect(Object.is(decoded.messages[1]?.toolCalls?.[0]?.arguments?.offset, -0)).toBe(false)
    expect(decoded.messages[1]?.toolCalls?.[0]?.argumentsJson).toBe('{"offset":-0}')
    expect(Object.isFrozen(decoded)).toBe(true)
    expect(Object.isFrozen(decoded.messages)).toBe(true)
    const decodedImage = decoded.messages[0]?.content[1]
    expect(decodedImage?.type).toBe('image')
    expect(Object.isFrozen(decodedImage?.type === 'image' ? decodedImage.source : undefined)).toBe(true)
    expect(Object.isFrozen(decoded.turns[0]?.assistantMetadata)).toBe(true)
    input.messages[0].content[0].text = 'mutated'
    input.turns[0].outputMessageIds.push('forged')
    expect(decoded.messages[0]?.content[0]).toEqual({ type: 'text', text: 'Find this.' })
    expect(decoded.turns[0]?.outputMessageIds).toHaveLength(3)
  })

  it('canonicalizes a wide shared JSON DAG once while preserving frozen identity', () => {
    let shared: Record<string, any> = { offset: -0 }
    const depth = 8
    for (let index = 0; index < depth; index += 1) {
      shared = { left: shared, right: shared }
    }
    const input = mutableSnapshot()
    input.metadata = {
      roots: Array.from({ length: 16 }, () => shared),
    }

    const decoded = decodeHarnessSessionSnapshot(input)
    const roots = decoded.metadata?.roots
    expect(Array.isArray(roots)).toBe(true)
    if (!Array.isArray(roots)) throw new Error('Expected decoded shared roots.')
    expect(roots[0]).toBe(roots.at(-1))
    expect(Object.isFrozen(roots)).toBe(true)

    let cursor: JsonValue = roots[0]!
    for (let index = 0; index < depth; index += 1) {
      if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) {
        throw new Error('Expected a decoded shared object node.')
      }
      const node = cursor as JsonObject
      expect(node.left).toBe(node.right)
      expect(Object.isFrozen(node)).toBe(true)
      cursor = node.left!
    }
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) {
      throw new Error('Expected a decoded shared object leaf.')
    }
    expect(Object.is((cursor as JsonObject).offset, -0)).toBe(false)
  })

  it('reuses only codec-owned immutable snapshots at the in-memory boundary', async () => {
    const storage = createInMemoryHarnessStorage()
    const decoded = decodeHarnessSessionSnapshot(validSnapshot())
    await storage.save(decoded, null)

    expect(await storage.load(decoded.id)).toBe(decoded)

    const frozenForgery = Object.freeze({
      ...decoded,
      productSessionId: 'forged',
    }) as unknown as HarnessSessionSnapshot
    const otherStorage = createInMemoryHarnessStorage()
    await otherStorage.save(frozenForgery, null)
    const loadedForgery = await otherStorage.load(decoded.id)
    expect(loadedForgery).not.toBe(frozenForgery)
    expect(loadedForgery).not.toHaveProperty('productSessionId')

    const nonJsonForgery = Object.freeze({
      ...decoded,
      metadata: { invalid: Number.NaN },
    }) as unknown as HarnessSessionSnapshot
    await expect(otherStorage.save(nonJsonForgery, null)).rejects.toThrow('finite, acyclic JSON')
  })

  it('shares validated metadata across revisions while detaching new mutable input', () => {
    const input = mutableSnapshot()
    input.metadata = { rows: Array.from({ length: 200 }, (_, index) => ({ index, content: 'retained metadata' })) }
    const first = decodeHarnessSessionSnapshot(input)
    const next = decodeHarnessSessionSnapshot({ ...first, revision: first.revision + 1, updatedAt: first.updatedAt + 1 })
    expect(next.metadata).toBe(first.metadata)
    expect(next.messages[0]).toBe(first.messages[0])
    expect(next.turns[0]).toBe(first.turns[0])
    expect(next.messages[0]?.metadata).toBe(first.messages[0]?.metadata)
    const mutable = { added: ['new'] }
    const changed = decodeHarnessSessionSnapshot({ ...next, metadata: { ...next.metadata, mutable } })
    mutable.added.push('not admitted')
    expect(changed.metadata?.mutable).toEqual({ added: ['new'] })
    const untrusted = Object.freeze({ ...next, metadata: { nested: { unsafe: () => 'not JSON' } } })
    expect(() => decodeHarnessSessionSnapshot(untrusted)).toThrow('finite, acyclic JSON')
    const withFutureField = decodeHarnessSessionSnapshot({ ...next, futureField: true } as unknown as HarnessSessionSnapshot)
    expect(withFutureField).not.toHaveProperty('futureField')
  })

  it('checks new history relationships even when all retained payloads were already decoded', () => {
    const first = decodeHarnessSessionSnapshot(validSnapshot())
    expect(() => decodeHarnessSessionSnapshot({ ...first, messages: first.messages.slice(1) }))
      .toThrow('input does not reference a persisted message')
    expect(() => decodeHarnessSessionSnapshot({ ...first, turns: [...first.turns, first.turns[0]] }))
      .toThrow('duplicate identities')
    const withExtraMessageProp = decodeHarnessSessionSnapshot({
      ...first,
      messages: [Object.freeze({ ...first.messages[0]!, extra: true }) as unknown as HarnessSessionSnapshot['messages'][number], ...first.messages.slice(1)],
    })
    expect(withExtraMessageProp.messages[0]).not.toHaveProperty('extra')
  })

  it('fails closed on wrong-id loads and duplicate session lists from custom storage', async () => {
    const stored = validSnapshot()
    const storage: HarnessStorage = {
      load: async () => stored,
      save: async () => undefined,
      delete: async () => undefined,
      list: async () => [stored, structuredClone(stored)],
    }
    const model: HarnessModel = {
      async *stream() {
        throw new Error('The storage-boundary test must not sample a model.')
      },
    }
    const core = createHarnessCore({ model, storage })

    await expect(core.getSession('requested-session')).rejects.toThrow(
      'Harness storage returned session "session-1" for "requested-session"',
    )
    await expect(core.listSessions()).rejects.toThrow(
      'Harness session snapshot list contains duplicate session ids',
    )
  })

  it('decodes a standalone message while stripping unknown envelope fields', () => {
    const message = validSnapshot().messages[1]!
    const decoded = decodeHarnessMessage(message)
    expect(JSON.parse(JSON.stringify(decoded))).toEqual(JSON.parse(JSON.stringify(message)))
    expect(Object.isFrozen(decoded.toolCalls?.[0]?.arguments)).toBe(true)

    const withEnvelopeField = decodeHarnessMessage({ ...message, productRoute: 'hbs' })
    expect(withEnvelopeField).not.toHaveProperty('productRoute')
    expect(() => decodeHarnessMessage({ ...message, role: 'user' })).toThrow(
      'assistant-only',
    )
  })

  it('rejects unsupported versions, missing required fields, and non-JSON snapshot shapes', () => {
    expect(() => decodeHarnessSessionSnapshot({
      ...mutableSnapshot(),
      schemaVersion: 2,
    })).toThrow('schema version is unsupported')
    const missingRequired = mutableSnapshot()
    delete missingRequired.turns
    expect(() => decodeHarnessSessionSnapshot(missingRequired)).toThrow('invalid shape')

    const sparse = mutableSnapshot()
    sparse.messages = new Array(1)
    expect(() => decodeHarnessSessionSnapshot(sparse)).toThrow('dense arrays')

    const cyclic = mutableSnapshot()
    cyclic.metadata = { cycle: cyclic }
    expect(() => decodeHarnessSessionSnapshot(cyclic)).toThrow('finite, acyclic JSON')

    let getterInvoked = false
    const accessor = mutableSnapshot()
    Object.defineProperty(accessor, 'metadata', {
      enumerable: true,
      get() {
        getterInvoked = true
        return {}
      },
    })
    expect(() => decodeHarnessSessionSnapshot(accessor)).toThrow('finite, acyclic JSON')
    expect(getterInvoked).toBe(false)
  })

  it('uses one strict text and image value contract', () => {
    const fractionalWidth = mutableSnapshot()
    fractionalWidth.messages[0].content[1].width = 1.5
    expect(() => decodeHarnessSessionSnapshot(fractionalWidth)).toThrow(
      'width must be a safe integer',
    )

    const invalidDetail = mutableSnapshot()
    invalidDetail.messages[0].content[1].detail = 'medium'
    expect(() => decodeHarnessSessionSnapshot(invalidDetail)).toThrow('detail is invalid')

    const extraSourceKey = mutableSnapshot()
    extraSourceKey.messages[0].content[1].source.secret = true
    const decodedExtraSource = decodeHarnessSessionSnapshot(extraSourceKey)
    const decodedSource = decodedExtraSource.messages[0]?.content[1]
    expect(decodedSource?.type === 'image' ? decodedSource.source : undefined).not.toHaveProperty('secret')

    const invalidUrlMediaType = mutableSnapshot()
    invalidUrlMediaType.messages[2].content[0].source.mediaType = 42
    expect(() => decodeHarnessSessionSnapshot(invalidUrlMediaType)).toThrow(
      'source.mediaType must be a non-empty string',
    )
  })

  it('rejects malformed tool values and transcript pairing', () => {
    const mismatchedArguments = mutableSnapshot()
    mismatchedArguments.messages[1].toolCalls[0].argumentsJson = '{"offset":1}'
    expect(() => decodeHarnessSessionSnapshot(mismatchedArguments)).toThrow(
      'arguments and argumentsJson must describe the same object',
    )

    const mismatchedError = mutableSnapshot()
    mismatchedError.messages[2].toolResult.isError = true
    expect(() => decodeHarnessSessionSnapshot(mismatchedError)).toThrow(
      'isError does not match its status',
    )

    const resultOutsideBatch = mutableSnapshot()
    resultOutsideBatch.messages.splice(1, 1)
    resultOutsideBatch.turns[0].outputMessageIds.splice(0, 1)
    resultOutsideBatch.contextCheckpoints = []
    expect(() => decodeHarnessSessionSnapshot(resultOutsideBatch)).toThrow(
      'outside an active batch',
    )

    const interruptedBatch = mutableSnapshot()
    interruptedBatch.messages.splice(2, 1)
    interruptedBatch.turns[0].outputMessageIds.splice(1, 1)
    interruptedBatch.contextCheckpoints = []
    expect(() => decodeHarnessSessionSnapshot(interruptedBatch)).toThrow(
      'interrupts an unsettled tool call batch',
    )
  })

  it('binds tool batches to one owning turn and permits only a running unsettled tail', () => {
    const wrongOutputOrder = mutableSnapshot()
    wrongOutputOrder.turns[0].outputMessageIds = ['assistant-call', 'assistant-1']
    expect(() => decodeHarnessSessionSnapshot(wrongOutputOrder)).toThrow(
      'does not match its owning turn output sequence',
    )

    const unsettledTerminal = mutableSnapshot()
    unsettledTerminal.messages.splice(2)
    delete unsettledTerminal.turns[0].assistantMessageId
    delete unsettledTerminal.turns[0].assistantMetadata
    unsettledTerminal.turns[0].outputMessageIds = ['assistant-call']
    unsettledTerminal.contextCheckpoints = []
    expect(() => decodeHarnessSessionSnapshot(unsettledTerminal)).toThrow(
      'only on a running turn',
    )

    unsettledTerminal.turns[0].status = 'running'
    delete unsettledTerminal.turns[0].completedAt
    expect(decodeHarnessSessionSnapshot(unsettledTerminal).turns[0]?.status).toBe('running')
  })

  it('rejects invalid turn identities, references, and terminal fields', () => {
    const missingInput = mutableSnapshot()
    missingInput.turns[0].inputMessageId = 'missing'
    expect(() => decodeHarnessSessionSnapshot(missingInput)).toThrow(
      'turn input does not reference a persisted message',
    )

    const runningTerminal = mutableSnapshot()
    runningTerminal.turns[0].status = 'running'
    expect(() => decodeHarnessSessionSnapshot(runningTerminal)).toThrow(
      'cannot have terminal fields while running',
    )

    const duplicateOutput = mutableSnapshot()
    duplicateOutput.turns[0].outputMessageIds.push('assistant-call')
    expect(() => decodeHarnessSessionSnapshot(duplicateOutput)).toThrow(
      'outputMessageIds contains duplicate ids',
    )

    const assistantInput = mutableSnapshot()
    assistantInput.messages[0].role = 'assistant'
    expect(() => decodeHarnessSessionSnapshot(assistantInput)).toThrow(
      'turn input must reference a user message',
    )

    const inputAlsoOutput = mutableSnapshot()
    inputAlsoOutput.turns[0].outputMessageIds.splice(1, 0, 'user-1')
    expect(() => decodeHarnessSessionSnapshot(inputAlsoOutput)).toThrow(
      'turn output cannot also be a turn input',
    )

    const systemOutput = mutableSnapshot()
    systemOutput.messages.push({
      id: 'system-output',
      role: 'system',
      content: [{ type: 'text', text: 'not a turn output' }],
      createdAt: 4,
    })
    systemOutput.turns[0].outputMessageIds.splice(2, 0, 'system-output')
    expect(() => decodeHarnessSessionSnapshot(systemOutput)).toThrow(
      'turn output must reference an assistant or tool message',
    )
  })

  it('requires ordered post-input outputs and a persisted completed assistant tail', () => {
    const missingCompletedAssistant = mutableSnapshot()
    missingCompletedAssistant.messages.pop()
    missingCompletedAssistant.turns[0].outputMessageIds.pop()
    expect(() => decodeHarnessSessionSnapshot(missingCompletedAssistant)).toThrow(
      'completed turn assistant id must reference its final persisted output',
    )

    const nonTailCompletedAssistant = mutableSnapshot()
    nonTailCompletedAssistant.turns[0].assistantMessageId = 'assistant-call'
    expect(() => decodeHarnessSessionSnapshot(nonTailCompletedAssistant)).toThrow(
      'completed turn assistant id must reference its final persisted output',
    )

    const reorderedOutputs = mutableSnapshot()
    reorderedOutputs.turns[0].outputMessageIds = [
      'tool-1',
      'assistant-call',
      'assistant-1',
    ]
    expect(() => decodeHarnessSessionSnapshot(reorderedOutputs)).toThrow(
      'turn outputs must follow strict transcript order',
    )

    const preInputOutput = mutableSnapshot()
    preInputOutput.messages.unshift({
      id: 'early-output',
      role: 'assistant',
      content: [{ type: 'text', text: 'too early' }],
      createdAt: 0,
    })
    preInputOutput.turns[0].outputMessageIds.unshift('early-output')
    preInputOutput.contextCheckpoints = []
    expect(() => decodeHarnessSessionSnapshot(preInputOutput)).toThrow(
      'turn output must follow its input in the transcript',
    )
  })

  it.each(['failed', 'cancelled'] as const)(
    'allows a %s turn to reserve an assistant id that was never persisted',
    (status) => {
      const terminalWithoutAssistant = mutableSnapshot()
      terminalWithoutAssistant.messages.pop()
      terminalWithoutAssistant.turns[0].outputMessageIds.pop()
      terminalWithoutAssistant.turns[0].assistantMessageId = 'reserved-assistant'
      terminalWithoutAssistant.turns[0].status = status

      expect(decodeHarnessSessionSnapshot(terminalWithoutAssistant).turns[0]).toMatchObject({
        status,
        assistantMessageId: 'reserved-assistant',
      })
    },
  )

  it('requires every checkpoint to describe an exact transcript prefix', () => {
    const wrongPrefix = mutableSnapshot()
    wrongPrefix.contextCheckpoints[0].sourceMessageIds[1] = 'tool-1'
    expect(() => decodeHarnessSessionSnapshot(wrongPrefix)).toThrow(
      'is not a transcript prefix',
    )

    const splitToolBatch = mutableSnapshot()
    splitToolBatch.contextCheckpoints[0].sourceMessageCount = 2
    splitToolBatch.contextCheckpoints[0].sourceMessageIds = [
      'user-1',
      'assistant-call',
    ]
    expect(() => decodeHarnessSessionSnapshot(splitToolBatch)).toThrow(
      'cannot split an assistant tool call batch',
    )

    const duplicateCheckpoint = mutableSnapshot()
    duplicateCheckpoint.contextCheckpoints.push(
      structuredClone(duplicateCheckpoint.contextCheckpoints[0]),
    )
    expect(() => decodeHarnessSessionSnapshot(duplicateCheckpoint)).toThrow(
      'contains duplicate ids',
    )
  })

  it('round-trips file content parts with slicing metadata and rejects malformed file slices', () => {
    const snapshot = mutableSnapshot()
    snapshot.messages[0].content.push({
      type: 'file',
      name: 'report.pdf',
      detail: 'high',
      source: {
        type: 'base64',
        mediaType: 'application/pdf',
        data: 'JVBERi0xLjQK',
      },
      slice: {
        pages: {
          startPage: 2,
          endPage: 5,
          contentLayers: ['page_text', 'page_image'],
        },
      },
    })
    snapshot.messages[2].content.push({
      type: 'file',
      name: 'walkthrough.mp4',
      source: {
        type: 'url',
        url: 'hongbaoshu://stored-file/0123456789abcdef?byteLength=1024&sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        mediaType: 'video/mp4',
      },
      slice: {
        video: {
          startOffsetSeconds: 10,
          endOffsetSeconds: 42.5,
          fps: 1,
          contentLayers: ['frames', 'transcript'],
          processing: 'agentic',
        },
      },
    })

    const decoded = decodeHarnessSessionSnapshot(snapshot)
    expect(decoded.messages[0]?.content[2]).toEqual({
      type: 'file',
      name: 'report.pdf',
      detail: 'high',
      source: {
        type: 'base64',
        mediaType: 'application/pdf',
        data: 'JVBERi0xLjQK',
      },
      slice: {
        pages: {
          startPage: 2,
          endPage: 5,
          contentLayers: ['page_text', 'page_image'],
        },
      },
    })
    expect(Object.isFrozen(decoded.messages[0]?.content[2])).toBe(true)
    expect(Object.isFrozen((decoded.messages[0]?.content[2] as { slice?: object })?.slice)).toBe(true)

    const emptySlice = structuredClone(snapshot)
    emptySlice.messages[0].content[2].slice = {}
    expect(() => decodeHarnessSessionSnapshot(emptySlice)).toThrow(/at least one/)

    const reversedPages = structuredClone(snapshot)
    reversedPages.messages[0].content[2].slice = { pages: { startPage: 6, endPage: 2 } }
    expect(() => decodeHarnessSessionSnapshot(reversedPages)).toThrow('must be greater than or equal to startPage')

    const autoVideo = structuredClone(snapshot)
    autoVideo.messages[2].content[1].slice = { video: { processing: 'auto' } }
    expect(decodeHarnessSessionSnapshot(autoVideo).messages[2]?.content[1]).toMatchObject({
      type: 'file',
      slice: { video: { processing: 'auto' } },
    })

    const invalidProcessing = structuredClone(snapshot)
    invalidProcessing.messages[2].content[1].slice = { video: { processing: 'dynamic' } }
    expect(() => decodeHarnessSessionSnapshot(invalidProcessing)).toThrow('video.processing is invalid')

    const invalidFps = structuredClone(snapshot)
    invalidFps.messages[2].content[1].slice = { video: { fps: 0 } }
    expect(() => decodeHarnessSessionSnapshot(invalidFps)).toThrow('must be in (0, 24]')
  })
})
