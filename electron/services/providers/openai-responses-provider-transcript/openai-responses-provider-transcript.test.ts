// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import {
  OpenAIResponsesProviderTranscriptError,
  appendOpenAIResponsesProviderAssistantTurn,
  createOpenAIResponsesProviderToolCallReference,
  createOpenAIResponsesProviderTranscript,
  deserializeOpenAIResponsesProviderTranscript,
  isOpenAIResponsesProviderTranscriptTurnSettled,
  projectOpenAIResponsesProviderTranscriptInput,
  serializeOpenAIResponsesProviderTranscript,
  settleOpenAIResponsesProviderToolResult,
  type OpenAIResponsesProviderTranscriptIdentity,
} from '../openai-responses-provider-transcript'
import {
  InMemoryOpenAIResponsesProviderTranscriptStorageAdapter,
  OpenAIResponsesProviderTranscriptStore,
  createInMemoryOpenAIResponsesProviderTranscriptStoreForTest,
  type OpenAIResponsesProviderTranscriptStorageAdapter,
  type OpenAIResponsesProviderTranscriptStoredRow,
} from './openai-responses-provider-transcript-store'

describe('OpenAI Responses durable Provider transcript', () => {
  const identity: OpenAIResponsesProviderTranscriptIdentity = {
    sessionId: 'responses-session',
    provider: 'xai',
    endpointFingerprint: `sha256:${'a'.repeat(64)}`,
    credentialKeyId: `sha256:${'b'.repeat(64)}`,
    model: 'grok-4.5',
    profile: 'openai-responses-default@1',
  }

  function unsettled() {
    return appendOpenAIResponsesProviderAssistantTurn(
      createOpenAIResponsesProviderTranscript(identity),
      {
        assistantItems: [{
          type: 'reasoning',
          id: 'reasoning-1',
          encrypted_content: 'opaque-provider-state',
        }, {
          type: 'message',
          id: 'message-1',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Reading. ' }],
        }, {
          type: 'function_call',
          id: 'item-1',
          call_id: 'call-1',
          name: 'file_read',
          arguments: '{"path":"README.md"}',
        }],
      },
    )
  }

  it('enforces the same exact settlement reserve as live appends across sequence digit and escaping boundaries', () => {
    let prefix = createOpenAIResponsesProviderTranscript(identity)
    for (let index = 0; index < 9; index++) prefix = appendOpenAIResponsesProviderAssistantTurn(prefix, {
      assistantItems: [{ type: 'message', content: [{ type: 'output_text', text: '引号"\n🙂' }] }],
    })
    const input = { assistantItems: [{ type: 'function_call', name: 'file_read', call_id: 'last-call', arguments: '{}' }] }
    const budget = { maxToolResultChars: 16, maxToolResultBytes: 16, maxToolResultsPerTurnBytes: 16 }
    const encoded = JSON.stringify(appendOpenAIResponsesProviderAssistantTurn(prefix, input, budget))
    let low = encoded.length, high = low + 4096
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      try { appendOpenAIResponsesProviderAssistantTurn(prefix, input, { ...budget, maxSerializedChars: mid }); high = mid }
      catch { low = mid + 1 }
    }
    expect(low).toBeGreaterThan(encoded.length)
    expect(() => deserializeOpenAIResponsesProviderTranscript(encoded, { limits: { ...budget, maxSerializedChars: low - 1 } })).toThrowError(expect.objectContaining({ code: 'limit_exceeded' }))
    expect(deserializeOpenAIResponsesProviderTranscript(encoded, { limits: { ...budget, maxSerializedChars: low } }).nextSequence).toBe(10)
  })

  it('retains more than 64 tools with long IDs and a result larger than 2 MiB', () => {
    const items = Array.from({ length: 65 }, (_, index) => ({ type: 'function_call', id: `item-${index}`, call_id: `call-${index}-` + 'x'.repeat(600), name: 'read', arguments: '{}' }))
    let transcript = appendOpenAIResponsesProviderAssistantTurn(createOpenAIResponsesProviderTranscript(identity), { assistantItems: items })
    const output = 'result'.repeat(400_000)
    transcript = settleOpenAIResponsesProviderToolResult(transcript, { turnSequence: 0, callId: items[0]!.call_id, output, isError: false, provenance: 'host_execution' })
    const restored = deserializeOpenAIResponsesProviderTranscript(serializeOpenAIResponsesProviderTranscript(transcript))
    expect(restored.turns[0]!.toolCalls).toHaveLength(65)
    expect(restored.turns[0]!.toolResults[0]!.output === output).toBe(true)
    expect(createOpenAIResponsesProviderToolCallReference(restored, 0, items[0]!.call_id)).toMatchObject({ toolCallId: items[0]!.call_id })
  })

  it('round-trips more than 256 native output items without losing their order', () => {
    const assistantItems = Array.from({ length: 300 }, (_, index) => ({ type: 'message', id: `message-${index}`, role: 'assistant', content: [{ type: 'output_text', text: String(index) }] }))
    const transcript = appendOpenAIResponsesProviderAssistantTurn(createOpenAIResponsesProviderTranscript(identity), { assistantItems })
    const restored = deserializeOpenAIResponsesProviderTranscript(serializeOpenAIResponsesProviderTranscript(transcript))
    expect(restored.turns[0]!.assistantItems).toEqual(assistantItems)
    expect(projectOpenAIResponsesProviderTranscriptInput(restored)).toEqual(assistantItems)
  })

  it('round-trips complete tool arguments beyond the former default retention ceiling', () => {
    const argumentsJson = JSON.stringify({ content: 'x'.repeat(16 * 1024 * 1024 + 1) })
    const transcript = appendOpenAIResponsesProviderAssistantTurn(createOpenAIResponsesProviderTranscript(identity), {
      assistantItems: [{ type: 'function_call', id: 'item-large', call_id: 'call-large', name: 'write', arguments: argumentsJson }],
    })
    const restored = deserializeOpenAIResponsesProviderTranscript(serializeOpenAIResponsesProviderTranscript(transcript))
    expect(restored.turns[0]!.toolCalls[0]!.argumentsJson).toBe(argumentsJson)
  })

  it('round-trips exact output items and their paired function_call_output', () => {
    const pending = unsettled()
    const transcript = settleOpenAIResponsesProviderToolResult(pending, {
      turnSequence: 0,
      callId: 'call-1',
      output: '{"ok":true}',
      isError: false,
      provenance: 'host_execution',
    })
    const restored = deserializeOpenAIResponsesProviderTranscript(
      serializeOpenAIResponsesProviderTranscript(transcript),
      { expectedIdentity: identity },
    )

    expect(restored).toEqual(transcript)
    expect(projectOpenAIResponsesProviderTranscriptInput(restored)).toEqual([
      ...transcript.turns[0]!.assistantItems,
      { type: 'function_call_output', call_id: 'call-1', output: '{"ok":true}' },
    ])
    expect(createOpenAIResponsesProviderToolCallReference(restored, 0, 'call-1'))
      .toMatchObject({
        protocol: 'openai-responses',
        turnSequence: 0,
        toolCallId: 'call-1',
      })
  })

  it('rejects accessor-backed output rather than executing it during cloning', () => {
    let accessed = false
    const item: Record<string, unknown> = { type: 'message' }
    Object.defineProperty(item, 'content', {
      enumerable: true,
      get: () => {
        accessed = true
        return []
      },
    })

    expect(() => appendOpenAIResponsesProviderAssistantTurn(
      createOpenAIResponsesProviderTranscript(identity),
      { assistantItems: [item] },
    )).toThrowError(expect.objectContaining({ code: 'invalid_output_item' }))
    expect(accessed).toBe(false)
  })

  it('rejects compaction items before they can enter the durable transcript', () => {
    expect(() => appendOpenAIResponsesProviderAssistantTurn(
      createOpenAIResponsesProviderTranscript(identity),
      {
        assistantItems: [{
          type: 'compaction',
          id: 'compaction-1',
          encrypted_content: 'opaque-compaction-state',
        }, {
          type: 'function_call',
          call_id: 'call-1',
          name: 'file_read',
          arguments: '{}',
        }],
      },
    )).toThrowError(expect.objectContaining({
      code: 'invalid_output_item',
      path: 'assistantItems[0]',
    }))
  })

  it('rejects persisted call metadata that contradicts the exact output item', () => {
    const raw = JSON.parse(serializeOpenAIResponsesProviderTranscript(unsettled()))
    raw.turns[0].toolCalls[0].name = 'forged_tool'

    expect(() => deserializeOpenAIResponsesProviderTranscript(JSON.stringify(raw)))
      .toThrowError(expect.objectContaining({ code: 'invalid_tool_call' }))
  })

  it('rejects duplicate durable results even when their bytes are identical', () => {
    const pending = unsettled()
    const settled = settleOpenAIResponsesProviderToolResult(pending, {
      turnSequence: 0,
      callId: 'call-1',
      output: '{}',
      isError: false,
      provenance: 'host_protocol',
    })
    const raw = JSON.parse(serializeOpenAIResponsesProviderTranscript(settled))
    raw.turns[0].toolResults.push({ ...raw.turns[0].toolResults[0] })

    expect(() => deserializeOpenAIResponsesProviderTranscript(JSON.stringify(raw)))
      .toThrowError(expect.objectContaining({ code: 'invalid_tool_result' }))
  })

  it('reserves bounded settlement capacity before a tool call can be precommitted', () => {
    expect(() => appendOpenAIResponsesProviderAssistantTurn(
      createOpenAIResponsesProviderTranscript(identity, {
        maxSerializedChars: 1_024,
      }),
      {
        assistantItems: [{
          type: 'function_call',
          call_id: 'call-1',
          name: 'file_read',
          arguments: '{}',
        }],
      },
      {
        maxSerializedChars: 1_024,
        maxToolResultChars: 128,
        maxToolResultBytes: 128,
        maxToolResultsPerTurnBytes: 128,
      },
    )).toThrowError(expect.objectContaining({ code: 'limit_exceeded' }))
  })

  it('settles and round-trips more than eight tool-returned images in a single turn', () => {
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const calls = Array.from({ length: 10 }, (_, index) => ({
      type: 'function_call',
      call_id: `call-image-${index}`,
      name: 'view_image',
      arguments: JSON.stringify({ path: `page-${index}.png` }),
    }))
    let transcript = appendOpenAIResponsesProviderAssistantTurn(
      createOpenAIResponsesProviderTranscript(identity),
      { assistantItems: calls },
    )
    for (const call of calls) {
      transcript = settleOpenAIResponsesProviderToolResult(transcript, {
        turnSequence: 0,
        callId: call.call_id,
        output: '{"ok":true}',
        images: [{ type: 'image', mediaType: 'image/png', data: pixel, detail: 'high' }],
        isError: false,
        provenance: 'host_execution',
      })
    }
    const restored = deserializeOpenAIResponsesProviderTranscript(
      serializeOpenAIResponsesProviderTranscript(transcript),
      { expectedIdentity: identity },
    )
    expect(restored.turns[0]!.toolResults).toHaveLength(10)
    expect(restored.turns[0]!.toolResults.every((result) => result.images?.length === 1)).toBe(true)
  })

  it('does not rescan earlier outputs while rebuilding a persisted turn', () => {
    const calls = Array.from({ length: 4 }, (_, index) => ({
      type: 'function_call', call_id: `call-aggregate-${index}`,
      name: 'file_read', arguments: '{}',
    }))
    let transcript = appendOpenAIResponsesProviderAssistantTurn(
      createOpenAIResponsesProviderTranscript(identity),
      { assistantItems: calls },
    )
    const outputs = calls.map((_, index) => `aggregate-responses-${index}`)
    for (const [index, call] of calls.entries()) {
      transcript = settleOpenAIResponsesProviderToolResult(transcript, {
        turnSequence: 0, callId: call.call_id, output: outputs[index]!,
        isError: false, provenance: 'host_execution',
      })
    }
    const serialized = serializeOpenAIResponsesProviderTranscript(transcript)
    const byteLength = vi.spyOn(Buffer, 'byteLength')
    deserializeOpenAIResponsesProviderTranscript(serialized)
    expect(outputs.map((output) => (
      byteLength.mock.calls.filter(([value]) => value === output).length
    ))).toEqual([1, 1, 1, 1])
    byteLength.mockRestore()
  })

  it('retains custom_tool_call items and projects matching custom_tool_call_output entries', () => {
    const patch = '*** Begin Patch\n*** Delete File: dead.ts\n*** End Patch'
    const customItem = {
      type: 'custom_tool_call',
      id: 'ct-1',
      call_id: 'call-custom-1',
      name: 'apply_patch',
      input: patch,
    }
    let transcript = appendOpenAIResponsesProviderAssistantTurn(
      createOpenAIResponsesProviderTranscript(identity),
      { assistantItems: [customItem] },
    )
    transcript = settleOpenAIResponsesProviderToolResult(transcript, {
      turnSequence: 0,
      callId: 'call-custom-1',
      output: '{"operations":[{"tool":"trash_files","status":"completed"}]}',
      isError: false,
      provenance: 'host_execution',
    })
    const input = projectOpenAIResponsesProviderTranscriptInput(transcript)
    expect(input).toEqual([
      customItem,
      {
        type: 'custom_tool_call_output',
        call_id: 'call-custom-1',
        output: '{"operations":[{"tool":"trash_files","status":"completed"}]}',
      },
    ])
  })
})

describe('OpenAI Responses Provider transcript store', () => {
  const identity: OpenAIResponsesProviderTranscriptIdentity = {
    sessionId: 'session-1',
    provider: 'xai',
    endpointFingerprint: `sha256:${'a'.repeat(64)}`,
    credentialKeyId: `sha256:${'b'.repeat(64)}`,
    model: 'grok-4.5',
    profile: 'openai-responses-default@1',
  }

  function createDeepFutureField(depth = 256): unknown {
    let value: unknown = 'future-host-only'
    for (let index = 0; index < depth; index += 1) value = { nested: value }
    return value
  }

  function createUnsettledTranscript() {
    return appendOpenAIResponsesProviderAssistantTurn(
      createOpenAIResponsesProviderTranscript(identity),
      {
        assistantItems: [{
          type: 'function_call',
          call_id: 'call-1',
          name: 'file_read',
          arguments: '{"path":"README.md"}',
        }],
      },
    )
  }

  it('durably repairs an interrupted trailing call exactly once', () => {
    const adapter = new InMemoryOpenAIResponsesProviderTranscriptStorageAdapter()
    const store = new OpenAIResponsesProviderTranscriptStore(adapter)
    store.commit(createUnsettledTranscript(), 10)

    const repaired = new OpenAIResponsesProviderTranscriptStore(adapter).load(identity)
    expect(repaired).not.toBeNull()
    expect(isOpenAIResponsesProviderTranscriptTurnSettled(repaired!.turns[0]!)).toBe(true)
    expect(repaired!.turns[0]?.assistantItems).toEqual(
      createUnsettledTranscript().turns[0]?.assistantItems,
    )
    expect(JSON.parse(repaired!.turns[0]!.toolResults[0]!.output)).toMatchObject({
      status: 'interrupted',
      reasonCode: 'provider_tool_result_interrupted',
      sideEffectStatus: 'unknown',
      automaticReplayAllowed: false,
    })
    const durableRepair = adapter.load(identity)

    expect(new OpenAIResponsesProviderTranscriptStore(adapter).load(identity)).toEqual(repaired)
    expect(adapter.load(identity)).toEqual(durableRepair)
  })

  it('keeps an exact terminal result unchanged across store restarts', () => {
    const adapter = new InMemoryOpenAIResponsesProviderTranscriptStorageAdapter()
    const pending = createUnsettledTranscript()
    const settled = settleOpenAIResponsesProviderToolResult(pending, {
      turnSequence: 0,
      callId: 'call-1',
      output: '{"ok":true}',
      isError: false,
      provenance: 'host_execution',
    })
    new OpenAIResponsesProviderTranscriptStore(adapter).commit(settled, 10)
    const durable = adapter.load(identity)

    expect(new OpenAIResponsesProviderTranscriptStore(adapter).load(identity)).toEqual(settled)
    expect(new OpenAIResponsesProviderTranscriptStore(adapter).load(identity)).toEqual(settled)
    expect(adapter.load(identity)).toEqual(durable)
  })

  it('isolates cross-identity or corrupt bytes without deleting stored data', () => {
    const wrong = { ...identity, model: 'different-model' }
    const initialRow: OpenAIResponsesProviderTranscriptStoredRow = {
      serialized: serializeOpenAIResponsesProviderTranscript(
        createOpenAIResponsesProviderTranscript(wrong),
      ),
      updatedAt: 1,
    }
    let row: OpenAIResponsesProviderTranscriptStoredRow | null = initialRow
    let deleteCount = 0
    const adapter: OpenAIResponsesProviderTranscriptStorageAdapter = {
      load: () => row,
      upsert: (_identity, serialized, updatedAt) => {
        row = { serialized, updatedAt }
      },
      deleteIdentity: () => {
        deleteCount += 1
        row = null
      },
      deleteSession: () => undefined,
    }

    expect(new OpenAIResponsesProviderTranscriptStore(adapter).load(identity)).toBeNull()
    expect(deleteCount).toBe(0)
    expect(row).toEqual(initialRow)
  })

  it('tolerates additive extension fields on same-version durable transcripts', () => {
    const settled = settleOpenAIResponsesProviderToolResult(createUnsettledTranscript(), {
      turnSequence: 0,
      callId: 'call-1',
      output: '{"ok":true}',
      isError: false,
      provenance: 'host_execution',
    })
    const extendedRaw = JSON.parse(serializeOpenAIResponsesProviderTranscript(settled)) as Record<string, unknown>
    extendedRaw.extensionMeta = { source: 'minor-upgrade' }
    ;(extendedRaw.identity as Record<string, unknown>).extraIdentityHint = 'ignored'
    const firstTurn = (extendedRaw.turns as Array<Record<string, unknown>>)[0]!
    firstTurn.extraTurnField = 42
    ;(firstTurn.toolCalls as Array<Record<string, unknown>>)[0]!.extraCallField = true
    ;(firstTurn.toolResults as Array<Record<string, unknown>>)[0]!.extraResultField = 'ok'

    const adapter = new InMemoryOpenAIResponsesProviderTranscriptStorageAdapter()
    adapter.upsert(identity, JSON.stringify(extendedRaw), 5)
    expect(new OpenAIResponsesProviderTranscriptStore(adapter).load(identity)).toEqual(settled)
  })

  it('preserves a future transcript whose additive field exceeds current depth limits', () => {
    const serialized = JSON.stringify({
      ...createOpenAIResponsesProviderTranscript(identity),
      version: 999,
      futureField: createDeepFutureField(),
    })
    let row: OpenAIResponsesProviderTranscriptStoredRow | null = {
      serialized,
      updatedAt: 1,
    }
    let deleteCount = 0
    const adapter: OpenAIResponsesProviderTranscriptStorageAdapter = {
      load: () => row,
      upsert: (_identity, nextSerialized, updatedAt) => {
        row = { serialized: nextSerialized, updatedAt }
      },
      deleteIdentity: () => {
        deleteCount += 1
        row = null
      },
      deleteSession: () => undefined,
    }

    expect(() => new OpenAIResponsesProviderTranscriptStore(adapter).load(identity))
      .toThrowError(expect.objectContaining<Partial<OpenAIResponsesProviderTranscriptError>>({
        code: 'unsupported_version',
      }))
    expect(deleteCount).toBe(0)
    expect(row).toEqual({ serialized, updatedAt: 1 })
  })

  it('rejects an oversized durable row without deleting its future bytes', () => {
    const serialized = JSON.stringify({
      ...createOpenAIResponsesProviderTranscript(identity),
      version: 999,
      futureField: 'x'.repeat(256),
    })
    let row: OpenAIResponsesProviderTranscriptStoredRow | null = {
      serialized,
      updatedAt: 1,
    }
    let deleteCount = 0
    const adapter: OpenAIResponsesProviderTranscriptStorageAdapter = {
      load: () => row,
      upsert: () => undefined,
      deleteIdentity: () => {
        deleteCount += 1
        row = null
      },
      deleteSession: () => undefined,
    }

    expect(() => new OpenAIResponsesProviderTranscriptStore(
      adapter,
      serialized.length - 1,
    ).load(identity)).toThrowError(expect.objectContaining({ code: 'limit_exceeded' }))
    expect(deleteCount).toBe(0)
    expect(row).toEqual({ serialized, updatedAt: 1 })
  })

  it('loads more than the former item limit without rewriting stored bytes', () => {
    const current = createUnsettledTranscript()
    const serialized = JSON.stringify({
      ...current,
      turns: [{
        ...current.turns[0],
        assistantItems: [
          ...Array.from({ length: 300 }, (_, index) => ({ type: 'message', id: `message-${index}`, role: 'assistant', content: [{ type: 'output_text', text: 'x' }] })),
          ...current.turns[0]!.assistantItems,
        ],
      }],
    })
    let row: OpenAIResponsesProviderTranscriptStoredRow | null = {
      serialized,
      updatedAt: 1,
    }
    let deleteCount = 0
    const adapter: OpenAIResponsesProviderTranscriptStorageAdapter = {
      load: () => row,
      upsert: () => undefined,
      deleteIdentity: () => {
        deleteCount += 1
        row = null
      },
      deleteSession: () => undefined,
    }

    expect(new OpenAIResponsesProviderTranscriptStore(adapter).load(identity)?.turns[0]!.assistantItems).toHaveLength(301)
    expect(deleteCount).toBe(0)
    expect(row).toEqual({ serialized, updatedAt: 1 })
  })

  it('rejects commits through a Host binding with a different identity', () => {
    const binding = createInMemoryOpenAIResponsesProviderTranscriptStoreForTest()
      .binding(identity)
    expect(() => binding.commit(createOpenAIResponsesProviderTranscript({
      ...identity,
      credentialKeyId: `sha256:${'c'.repeat(64)}`,
    }))).toThrow(/identity does not match/i)
  })
})
