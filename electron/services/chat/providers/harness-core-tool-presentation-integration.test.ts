// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import {
  createHarnessCore,
  type HarnessModelEvent,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import { projectSerializedPayloadForRenderer } from '@shared/runtime/rendererStructuredPayloadProjection'
import {
  TOOL_CALL_DISPLAY_METADATA_KEY,
  buildToolCallDisplayJson,
  readToolCallSourceIcons,
} from '@shared/runtime/readback/toolCallDisplay'
import type { ChatChunk } from '../../ai/types'
import {
  createHbsHarnessToolResolver,
  type HbsHarnessToolHostOutcome,
} from '../../harness/chat/hbs-harness-tool-resolver'
import {
  createHarnessCoreToolCallReferenceScope,
  streamBoundHarnessCoreTurn,
} from '../../harness/chat/provider-manager-harness-model-adapter'
import {
  ProviderToolChunkReferenceScope,
  projectProviderToolChunkReference,
} from './provider-tool-chunk-reference'
import {
  __providerToolResultBridgePayloadLimits,
  projectProviderToolResultBridgePayload,
} from './provider-tool-result-bridge-payload'

import type { BrowserWindow } from 'electron'
import type { ProviderUsageMetadata } from '@shared/providers/messageMetadata'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import {
  estimateRuntimePromptTokens,
  type RuntimePromptMessage,
} from '@shared/runtime/context/runtimePromptTokenEstimate'
import { resolveChatDispatchContextBudget } from '../dispatch/chat-dispatch-context-budget'
import { buildProviderRequestManifest } from '../../providers/protocol/provider-request-manifest'
import {
  createChatProviderAttemptAttributionController,
  projectHarnessCoreAnswerAttribution,
} from './chat-provider-attempt-attribution-controller'
import { createChatProviderProjectionControllers } from './chat-provider-response-projection-controller'
import { createNativeProviderStreamStartEmitter } from './chat-provider-stream-start'

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const storageRoot = vi.hoisted(() => ({ value: '' }))

vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storageRoot.value,
}))

import {
  closeDatabase,
  createSession,
  getDb,
} from '../../persistence/database/app-database'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { readHbsHarnessCoreSessionHistory, readHbsHarnessCoreSessionMessagePageInDatabase } from '../../persistence/database/hbs-harness-core-session-history-read'
import { readRendererToolResultTextInDatabase } from '../../persistence/renderer-tool-result-readback'
import { projectRendererMessagePage } from '../../persistence/renderer-message-page-read-model'

const testArtifactsRoot = path.resolve('.tmp/test-artifacts')
const sessionId = 'tool-presentation-session'
const turnId = 'tool-presentation-turn'

async function runToolTurn(outcomes: readonly HbsHarnessToolHostOutcome[], wireName = 'web_search', identity?: string) {
  const requests: HarnessModelRequest[] = []
  const execute = vi.fn(({ modelTurn }: { modelTurn: number }) => outcomes[modelTurn - 1]!)
  const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
  const runtime = createHarnessCore({
    storage,
    resolveTools: createHbsHarnessToolResolver({
      sessionId,
      turnId,
      registrations: [{
        capabilityId: wireName,
        definition: {
          name: wireName,
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
            additionalProperties: false,
          },
        },
      }],
      executionPort: { execute },
    }),
    model: {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
        requests.push(request)
        if (requests.length <= outcomes.length) {
          if (identity) yield { type: 'tool_call_delta', callId: 'reused-call-id', name: wireName, argumentsDelta: '{' }
          const args = { query: `lookup-${requests.length}` }
          yield {
            type: 'tool_call',
            call: {
              id: 'reused-call-id',
              name: wireName,
              arguments: args,
              argumentsJson: JSON.stringify(args),
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'Lookup finished.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    },
  })
  const chunks: ChatChunk[] = []
  for await (const chunk of streamBoundHarnessCoreTurn({
    mcpDisplayByWireName: identity ? new Map([[wireName, identity]]) : undefined,
    binding: {
      runtime,
      takeToolReceipt: storage.takeToolReceipt.bind(storage),
      turnInput: {
        sessionId,
        turnId,
        inputMessageId: 'user-lookup',
        assistantMessageId: 'assistant-lookup',
        message: [{ type: 'text', text: 'Look up the requested information.' }],
      },
    },
    toolCallReferenceScope: createHarnessCoreToolCallReferenceScope({
      protocol: 'anthropic-messages',
      ownerIdentity: 'presentation-test-owner',
      sessionId,
      turnId,
    }),
  })) {
    if (chunk.type === 'tool_result') {
      const { resultReadback } = projectProviderToolResultBridgePayload({ ...chunk })
      if (resultReadback) {
        expect(readRendererToolResultTextInDatabase(getDb(), { ...resultReadback, offset: 0 }).text).toBeTruthy()
      }
    }
    chunks.push(chunk)
  }

  expect(chunks.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
  expect(chunks.filter((chunk) => chunk.type === 'error')).toEqual([])
  expect(execute).toHaveBeenCalledTimes(outcomes.length)
  const callChunks = chunks.filter((chunk) => chunk.type === 'tool_call')
  const liveResults = chunks
    .filter((chunk) => chunk.type === 'tool_result')
    .map(projectProviderToolResultBridgePayload)
    // Both bridge fields carry the Renderer result; compare the displayed value.
    .map((payload) => ({
      ...payload,
      result: payload.resultJson
        ?? (typeof payload.result === 'string' ? payload.result : JSON.stringify(payload.result)),
    }))
  expect(callChunks).toHaveLength(outcomes.length)
  expect(liveResults).toHaveLength(outcomes.length)
  expect(chunks.some((chunk) => chunk.type === 'runtime_capability_execution')).toBe(false)
  expect(callChunks.map((chunk) => chunk.providerToolCallRef))
    .toEqual(liveResults.map((result) => result.providerToolCallRef))

  const durableRows = getDb().prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY history_sequence')
    .all(sessionId)
  const readPage = () => liveResults.some(call => call.resultReadback)
    ? getDb().transaction(() => projectRendererMessagePage(sessionId,
        readHbsHarnessCoreSessionMessagePageInDatabase(getDb(), { sessionId, deferLargeToolResults: true }), true))()
    : projectRendererMessagePage(sessionId, readHbsHarnessCoreSessionHistory({ sessionId }).messagePage)
  const beforeClose = readPage()
  await closeDatabase()
  const reopened = readPage()
  expect(reopened).toEqual(beforeClose)
  expect(reopened.messages.map((message) => message.role)).not.toContain('tool')
  expect(getDb().prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY history_sequence')
    .all(sessionId)).toEqual(durableRows)
  const restoredCalls = reopened.messages.flatMap((message) => message.toolCalls ?? [])
  expect(restoredCalls).toHaveLength(outcomes.length)
  expect(restoredCalls.map(call => call.resultReadback)).toEqual(liveResults.map(call => call.resultReadback))
  expect(restoredCalls.map((call) => ({
    callId: call.id,
    result: call.result,
    success: call.status === 'completed',
    displayJson: call.displayJson,
  }))).toEqual(liveResults.map(({ callId, result, success, displayJson }) => ({
    callId, result, success, displayJson,
  })))
  expect(JSON.stringify(reopened)).not.toContain('harnessCoreMessageV1')
  expect(JSON.stringify(reopened)).not.toContain(TOOL_CALL_DISPLAY_METADATA_KEY)
  return { chunks, requests, liveResults, restoredCalls, snapshot: await storage.load(sessionId) }
}

describe('Harness Core tool presentation across live IPC and reopened history', () => {
  beforeEach(() => {
    fs.mkdirSync(testArtifactsRoot, { recursive: true })
    storageRoot.value = fs.mkdtempSync(path.join(testArtifactsRoot, 'tool-presentation-'))
    createSession({
      id: sessionId,
      title: 'Tool presentation',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
  })

  afterEach(async () => {
    await closeDatabase()
    const relative = path.relative(testArtifactsRoot, storageRoot.value)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Unexpected test artifact directory.')
    }
    fs.rmSync(storageRoot.value, { recursive: true, force: true })
    storageRoot.value = ''
  })

  it('emits compact committed readbacks during a running turn even when subsequent calls reuse an ID', async () => {
    const outputs = ['first', 'second'].map(label => label.repeat(4000))
    const content = outputs.map(output => [{ type: 'text' as const, text: JSON.stringify({ output, exit_code: 0 }) }])
    const result = await runToolTurn(content.map(parts => ({ status: 'completed', content: parts })), 'run_command')
    const delivered = result.requests.flatMap(request => request.messages.filter(row => row.role === 'tool').map(row => row.content))
    for (const parts of content) expect(delivered).toContainEqual(parts)
    expect(result.snapshot?.messages.filter(row => row.role === 'tool').map(row => row.content)).toEqual(content)
    expect(result.liveResults[0]!.resultReadback?.messageId).not.toBe(result.liveResults[1]!.resultReadback?.messageId)
    for (const [index, call] of result.liveResults.entries()) {
      expect(JSON.parse(call.result!)).toMatchObject({ exit_code: 0 })
      expect(call.result!.length).toBeLessThan(1024)
      expect(readRendererToolResultTextInDatabase(getDb(), { ...call.resultReadback, offset: 0 }).text).toBe(outputs[index])
    }
  })

  it('retains the same MCP identity from the first fragment to SQLite reopening, outside model content', async () => {
    const wire = 'mcp_' + 'b'.repeat(32)
    const mcp = { serverId: 'index', serverName: 'Codegraph', toolName: 'codegraph_explore' }
    const displayJson = buildToolCallDisplayJson(undefined, { mcp })!
    const content = [{ type: 'text' as const, text: 'visible result' }]
    const result = await runToolTurn([{ status: 'completed', content, displayJson },
      { status: 'failed', retryable: false, content, displayJson }], wire, displayJson)
    for (const event of result.chunks.filter(event => event.type === 'tool_call_delta' || event.type === 'tool_call')) {
      expect(event).toMatchObject({ toolName: wire, displayJson })
    }
    for (const call of result.restoredCalls) expect(call).toMatchObject({ name: wire, displayJson, result: 'visible result' })
    const request = result.requests.at(-1)!
    expect(request.messages.filter(row => row.role === 'tool').map(row => row.content)).toEqual([content, content])
    expect(JSON.stringify(request)).not.toContain('Codegraph')
    expect(request.tools.map(tool => tool.name)).toContain(wire)
  })

  it('retains source icons and keeps reused call IDs paired through failures and reload', async () => {
    const sourceId = 'web-search-source:aaaa1111'
    const icon = `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`
    const source = { sourceId, title: 'Search result', url: 'https://example.com/result' }
    const displayJson = buildToolCallDisplayJson({
      toolName: 'web_search', data: { results: [{ ...source, favicon: icon }] },
    })!
    const modelText = JSON.stringify({ ok: true, status: 'completed', data: { results: [source] } })
    const completedContent = [
      { type: 'text' as const, text: modelText },
      { type: 'text' as const, text: '\n' },
    ]
    const failedContent = [
      { type: 'text' as const, text: 'Lookup unavailable.\n' },
      { type: 'text' as const, text: 'The upstream service timed out.' },
    ]
    const result = await runToolTurn([
      {
        status: 'completed',
        content: completedContent,
        displayJson,
        reasonCode: 'host_private_diagnostic',
      },
      { status: 'failed', retryable: false, content: failedContent },
    ])

    expect(result.liveResults).toEqual([
      expect.objectContaining({ result: modelText, displayJson, success: true }),
      expect.objectContaining({
        result: 'Lookup unavailable.\nThe upstream service timed out.',
        error: 'Lookup unavailable.\nThe upstream service timed out.',
        success: false,
      }),
    ])
    expect(result.liveResults[0]?.providerToolCallRef)
      .not.toEqual(result.liveResults[1]?.providerToolCallRef)
    expect(result.restoredCalls.map((call) => call.arguments)).toEqual([
      { query: 'lookup-1' },
      { query: 'lookup-2' },
    ])
    const modelTools = result.requests.at(-1)?.messages.filter((message) => message.role === 'tool')
    expect(modelTools?.map((message) => message.content)).toEqual([completedContent, failedContent])
    const modelRequests = JSON.stringify(result.requests.map((request) => request.messages))
    expect(modelRequests).not.toContain(ONE_PIXEL_PNG_BASE64)
    expect(modelRequests).not.toContain(TOOL_CALL_DISPLAY_METADATA_KEY)
    expect(modelRequests).not.toContain('host_private_diagnostic')
    expect(JSON.stringify(result.liveResults)).not.toContain('host_private_diagnostic')
    expect(JSON.stringify(result.restoredCalls)).not.toContain('host_private_diagnostic')
    expect(readToolCallSourceIcons(result.restoredCalls[0]?.displayJson).get(sourceId)).toBe(icon)
    expect(result.restoredCalls[0]?.result).not.toContain('base64')
    expect(result.snapshot?.messages.find((message) => message.role === 'tool')).toMatchObject({
      content: completedContent,
      metadata: {
        [TOOL_CALL_DISPLAY_METADATA_KEY]: displayJson,
        reasonCode: 'host_private_diagnostic',
      },
    })
  })

  it('preserves larger structured results across live IPC and reopening without rewriting durable content', async () => {
    const sources = Array.from({ length: 8 }, (_, index) => ({
      sourceId: `web-search-source:aaaa111${index}`,
      title: `Page ${index}`,
      url: `https://example.com/page-${index}`,
      snippet: 'x'.repeat(5000),
    }))
    const modelResult = { ok: true, status: 'completed', data: { results: sources } }
    const content = [{ type: 'text' as const, text: JSON.stringify(modelResult) }]
    const result = await runToolTurn([{ status: 'completed', content }])

    expect(JSON.parse(result.liveResults[0]!.result!)).toEqual(modelResult)
    expect(JSON.parse(result.restoredCalls[0]!.result!)).toEqual(modelResult)
    expect(result.snapshot?.messages.find((message) => message.role === 'tool')?.content)
      .toEqual(content)
  })

  it.each([
    { name: 'long ordinary text', text: 'A detailed tool result.\n'.repeat(10_000), structured: false },
    {
      name: 'oversized structured JSON',
      text: JSON.stringify({ results: Array.from({ length: 600 }, (_, index) => ({ index, text: 'detail'.repeat(100) })) }),
      structured: true,
    },
  ])('keeps $name display consistent without shortening model or durable content', async ({ text, structured }) => {
    const content = [{ type: 'text' as const, text }]
    const result = await runToolTurn([{ status: 'completed', content }])

    expect(result.liveResults[0]!.result!.length).toBeLessThan(text.length)
    if (structured) expect(() => JSON.parse(result.liveResults[0]!.result!)).not.toThrow()
    expect(result.requests.at(-1)?.messages.find((message) => message.role === 'tool')?.content)
      .toEqual(content)
    expect(result.snapshot?.messages.find((message) => message.role === 'tool')?.content)
      .toEqual(content)
  })

  it.each([
    { name: 'image-only', text: undefined, expected: 'Tool result: completed' },
    {
      name: 'text and image, as returned by browser screenshots',
      text: JSON.stringify({ ok: true, data: { action: 'screenshot', imageAvailable: true } }),
      expected: JSON.stringify({ ok: true, data: { action: 'screenshot', imageAvailable: true } }),
    },
  ])('keeps $name content in model history and media bytes out of tool cards', async ({ text, expected }) => {
    const content = [
      ...(text === undefined ? [] : [{ type: 'text' as const, text }]),
      {
        type: 'image' as const,
        source: { type: 'base64' as const, mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 },
      },
    ]
    const result = await runToolTurn([{ status: 'completed', content }])

    expect(result.liveResults[0]).toMatchObject({ result: expected, success: true })
    expect(result.requests.at(-1)?.messages.find((message) => message.role === 'tool')?.content)
      .toEqual(content)
    expect(result.snapshot?.messages.find((message) => message.role === 'tool')?.content)
      .toEqual(content)
    expect(JSON.stringify(result.liveResults)).not.toContain(ONE_PIXEL_PNG_BASE64)
    expect(JSON.stringify(result.restoredCalls)).not.toContain(ONE_PIXEL_PNG_BASE64)
  })
})

describe('Provider tool chunk reference boundary', () => {
  const transcriptKey = `sha256:${'c'.repeat(64)}`

  it('accepts a truly absent legacy field but rejects malformed-present values', () => {
    expect(projectProviderToolChunkReference({ callId: 'call-1' })).toEqual({ accepted: true })
    expect(projectProviderToolChunkReference({ callId: 'call-1', providerToolCallRef: undefined }))
      .toEqual({ accepted: false, reason: 'malformed' })
    expect(projectProviderToolChunkReference({ callId: 'call-1', providerToolCallRef: { schemaVersion: 1 } }))
      .toEqual({ accepted: false, reason: 'malformed' })
  })

  it('rejects outer call id, provider protocol, and transcript conflicts', () => {
    const reference = createProviderToolCallReference({
      protocol: 'anthropic-messages',
      transcriptKey,
      turnSequence: 7,
      toolCallId: 'call-1',
    })

    expect(projectProviderToolChunkReference({ callId: 'call-2', providerToolCallRef: reference }))
      .toEqual({ accepted: false, reason: 'tool_call_id_mismatch' })
    expect(projectProviderToolChunkReference({ callId: 'call-1', providerToolCallRef: reference }, { protocol: 'openai-compatible' }))
      .toEqual({ accepted: false, reason: 'protocol_mismatch' })
    expect(projectProviderToolChunkReference({ callId: 'call-1', providerToolCallRef: reference }, { transcriptKey: `sha256:${'d'.repeat(64)}` }))
      .toEqual({ accepted: false, reason: 'transcript_key_mismatch' })
  })

  it('pins protocol and transcript authority for the complete Provider dispatch', () => {
    const scope = new ProviderToolChunkReferenceScope()
    const first = createProviderToolCallReference({
      protocol: 'anthropic-messages',
      transcriptKey,
      turnSequence: 1,
      toolCallId: 'call-1',
    })
    expect(scope.projectChunk({ type: 'tool_call', callId: 'call-1', providerToolCallRef: first }).accepted).toBe(true)

    const protocolConflict = createProviderToolCallReference({
      protocol: 'openai-compatible',
      transcriptKey,
      turnSequence: 2,
      toolCallId: 'call-2',
    })
    expect(scope.projectChunk({ type: 'tool_call', callId: 'call-2', providerToolCallRef: protocolConflict }))
      .toEqual({ accepted: false, reason: 'protocol_mismatch' })

    const transcriptConflict = createProviderToolCallReference({
      protocol: 'anthropic-messages',
      transcriptKey: `sha256:${'e'.repeat(64)}`,
      turnSequence: 2,
      toolCallId: 'call-2',
    })
    expect(scope.projectChunk({ type: 'tool_call', callId: 'call-2', providerToolCallRef: transcriptConflict }))
      .toEqual({ accepted: false, reason: 'transcript_key_mismatch' })
  })

  it('pairs tool results with the exact scoped call identity and legacy unscoped calls', () => {
    const scope = new ProviderToolChunkReferenceScope()
    const current = createProviderToolCallReference({
      protocol: 'anthropic-messages',
      transcriptKey,
      turnSequence: 4,
      toolCallId: 'reused',
    })
    const stale = createProviderToolCallReference({
      protocol: 'anthropic-messages',
      transcriptKey,
      turnSequence: 3,
      toolCallId: 'reused',
    })
    expect(scope.projectChunk({ type: 'tool_call', callId: 'reused', providerToolCallRef: current }).accepted).toBe(true)
    expect(scope.projectChunk({ type: 'tool_result', callId: 'reused', providerToolCallRef: stale }))
      .toEqual({ accepted: false, reason: 'tool_result_reference_mismatch' })
    expect(scope.projectChunk({ type: 'tool_result', callId: 'reused' }))
      .toEqual({ accepted: false, reason: 'tool_result_reference_missing' })
    expect(scope.projectChunk({ type: 'tool_result', callId: 'reused', providerToolCallRef: current }).accepted).toBe(true)

    const legacyScope = new ProviderToolChunkReferenceScope()
    expect(legacyScope.projectChunk({ type: 'tool_result', callId: 'legacy' }))
      .toEqual({ accepted: false, reason: 'tool_result_reference_mismatch' })
    expect(legacyScope.projectChunk({ type: 'tool_call', callId: 'legacy' }).accepted).toBe(true)
    expect(legacyScope.projectChunk({ type: 'tool_result', callId: 'legacy' }).accepted).toBe(true)
  })
})

describe('provider tool-result bridge payload', () => {
  it('keeps a serialized display result identical to the history projection', () => {
    const output = JSON.stringify(Array.from({ length: 300 }, (_, index) => ({
      index,
      text: `entry-${index}-${'x'.repeat(110)}`,
    })))
    const historyResult = projectSerializedPayloadForRenderer(output)
    const payload = projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-display',
      success: true,
      result: historyResult,
    })

    const rendererResult = payload.resultJson ?? payload.result
    expect(rendererResult).toBe(historyResult)
    expect(JSON.parse(rendererResult as string)).toHaveLength(300)
  })

  it('prefers canonical JSON, serializes structured results once, and falls back when JSON is unusable', () => {
    const structuredResult = {
      content: [{ type: 'text', text: 'large result' }],
      structuredContent: { rows: Array.from({ length: 100 }, (_, index) => index) },
    }
    const resultJson = JSON.stringify(structuredResult)
    expect(projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-1',
      success: true,
      result: structuredResult,
      resultJson,
    })).toEqual({ callId: 'call-1', success: true, resultJson })

    const serializedOnce = projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-2',
      success: true,
      result: { ok: true },
    })
    expect(serializedOnce).toEqual({ callId: 'call-2', success: true, resultJson: JSON.stringify({ ok: true }) })
    expect(serializedOnce).not.toHaveProperty('result')

    expect(projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-3',
      success: false,
      result: { ok: false },
      resultJson: '["not-an-object"]',
      error: 'failed',
    })).toEqual({
      callId: 'call-3',
      success: false,
      resultJson: JSON.stringify({ ok: false }),
      error: 'failed',
    })
  })

  it('omits inline MCP media bodies, sanitizes embedded data URLs, and bounds large text before Electron IPC', () => {
    const imageBody = `image-secret-${'A'.repeat(256 * 1024)}`
    const textBody = `text-start-${'B'.repeat(256 * 1024)}-text-end`
    const payload = projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-media',
      success: true,
      result: {
        content: [
          { type: 'image', mimeType: 'image/png', data: imageBody },
          { type: 'image_url', image_url: `data:image/png;base64,${imageBody}` },
          { type: 'text', text: textBody },
        ],
      },
    })

    expect(payload).not.toHaveProperty('result')
    expect(Buffer.byteLength(payload.resultJson ?? '', 'utf8')).toBeLessThanOrEqual(
      __providerToolResultBridgePayloadLimits.maxSerializedBytes,
    )
    expect(payload.resultJson).not.toContain('image-secret-')
    expect(payload.resultJson).toContain('mediaBodyOmitted')
    expect(payload.resultJson).toContain('text-start-')
    expect(payload.resultJson).toContain('renderer projection truncated')

    const sanitized = projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-json-media',
      success: true,
      resultJson: JSON.stringify({
        content: [{ type: 'image', data: 'canonical-image-secret' }],
        screenshotDataUrl: 'data:image/png;base64,canonical-url-secret',
      }),
    })
    expect(sanitized.resultJson).not.toContain('canonical-image-secret')
    expect(sanitized.resultJson).not.toContain('canonical-url-secret')
    expect(sanitized.resultJson).toContain('mediaBodyOmitted')
  })

  it('bounds cycles, large collections, errors, and multibyte UTF-8 text', () => {
    const cycle: Record<string, unknown> = { label: 'cycle' }
    cycle.self = cycle
    const payload = projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-cycle',
      success: false,
      result: {
        cycle,
        rows: Array.from({ length: 1_000 }, (_, index) => ({ index, text: `row-${index}` })),
      },
      error: 'E'.repeat(32 * 1024),
    })

    expect(payload).not.toHaveProperty('result')
    expect(Buffer.byteLength(payload.resultJson ?? '', 'utf8')).toBeLessThanOrEqual(
      __providerToolResultBridgePayloadLimits.maxSerializedBytes,
    )
    expect(payload.resultJson).toContain('rendererProjectionOmitted')
    expect(payload.error?.length).toBe(4_096)

    const multibyte = projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-multibyte',
      success: true,
      result: { content: [{ type: 'text', text: '汉'.repeat(100_000) }] },
    })
    expect(Buffer.byteLength(multibyte.resultJson ?? '', 'utf8')).toBeLessThanOrEqual(
      __providerToolResultBridgePayloadLimits.maxSerializedBytes,
    )
    expect(multibyte.resultJson).toContain('renderer projection truncated')
  })

  it('forwards valid displayJson on live tool results and drops malformed payloads', () => {
    const icon = 'data:image/png;base64,AAAA'
    const displayJson = JSON.stringify({ sourceIcons: { 'web-search-source:aaaa1111': icon } })

    expect(projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-1',
      success: true,
      resultJson: JSON.stringify({ ok: true }),
      displayJson,
    }).displayJson).toBe(displayJson)

    expect(projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-1',
      success: true,
      resultJson: JSON.stringify({ ok: true }),
      displayJson: 'not json',
    }).displayJson).toBeUndefined()

    expect(projectProviderToolResultBridgePayload({
      type: 'tool_result',
      content: '',
      callId: 'call-1',
      success: true,
      resultJson: JSON.stringify({ ok: true }),
    }).displayJson).toBeUndefined()
  })
})


describe('chat Provider attempt attribution and projection controllers', () => {
  const CONTEXT_WINDOW: ContextWindowCapability = {
    status: 'known',
    tokens: 4_096,
    source: 'user_override',
  }

  it('attributes exactly one manifest/accounting record to the actual compacted answer projection', () => {
    const messages = [{ role: 'user' as const, content: 'current question' }]
    const systemPrompt = 'base prompt\n\nEarlier turns were summarized.'
    const resolveDispatchContextBudget = (
      historyMessages: readonly RuntimePromptMessage[],
      _accountingMessages?: undefined,
      projectedSystemPrompt = 'base prompt',
    ) => resolveChatDispatchContextBudget({
      historyMessages,
      systemPrompt: projectedSystemPrompt,
      systemPromptTokenEstimate: estimateRuntimePromptTokens(projectedSystemPrompt),
      liveToolsSchemaTokenEstimate: 0,
      contextWindowCapability: CONTEXT_WINDOW,
      params: { model: 'model-1', apiProvider: 'deepseek', backendType: 'native_agent' },
      configuredMaxOutputTokens: 512,
    })
    const projection = projectHarnessCoreAnswerAttribution({
      messages,
      systemPrompt,
      checkpoint: {
        id: 'checkpoint-1',
        createdAt: 1,
        sourceMessageCount: 4,
        sourceMessageIds: ['m1', 'm2', 'm3', 'm4'],
        summary: [{ type: 'text', text: 'Earlier turns were summarized.' }],
        estimatedTokensBefore: 1_000,
        estimatedTokensAfter: 100,
      },
      resolveDispatchContextBudget,
    })
    const baseBudget = resolveDispatchContextBudget(messages, undefined, 'base prompt')
    expect(projection.runtimeMessages.map((message) => message.content)).toEqual(['current question'])
    expect(projection.systemPrompt).toContain('Earlier turns were summarized.')
    expect(projection.dispatchContextBudget.budget.systemPromptTokenEstimate)
      .toBeGreaterThan(baseBudget.budget.systemPromptTokenEstimate)

    const emit = vi.fn()
    const controller = createChatProviderAttemptAttributionController({
      params: {
        sessionId: 'attribution-session',
        requestId: 'request-1',
        content: 'current question',
        model: 'model-1',
        apiProvider: 'deepseek',
        backendType: 'native_agent',
        providerHistorySource: 'persisted-merged',
      },
      sourceMessageCount: 5,
      providerHistoryOwnership: 'host_full',
      contextWindowCapability: CONTEXT_WINDOW,
      providerOptions: {
        model: 'model-1',
        apiProvider: 'deepseek',
        backendType: 'native_agent',
        turnIntent: 'generic_chat',
      },
      initialAttempt: projection.attribution,
      emit,
    })
    controller.beginCoreAnswerAttempt(projection.attribution)
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-compatible',
      operation: 'chat.completions',
      messages: projection.runtimeMessages,
      system: projection.systemPrompt,
      tools: [],
    })
    controller.replaceManifest(manifest)
    controller.flush()
    controller.flush()

    expect(emit).toHaveBeenCalledTimes(1)
    const metadata = emit.mock.calls[0]?.[0]
    expect(metadata?.providerDispatchRecord).toMatchObject({
      compacted: true,
      historyMessageCount: 1,
      retainedMessageCount: 1,
      systemPromptTokens: manifest.promptTokenEstimate.systemTokens,
      estimatedPromptTokens: manifest.promptTokenEstimate.promptTokens,
    })
    expect(metadata?.contextAccounting).toMatchObject({
      compacted: true,
      historyMessageCount: 1,
      retainedMessageCount: 1,
      systemPromptTokens: manifest.promptTokenEstimate.systemTokens,
      estimatedPromptTokens: manifest.promptTokenEstimate.promptTokens,
    })
    expect(metadata?.runtimeContextBudget?.systemPromptTokenEstimate)
      .toBe(projection.dispatchContextBudget.budget.systemPromptTokenEstimate)
    expect(controller.providerWireCacheEvidence()?.promptCacheKeyHash).toBeUndefined()

    const wireManifest = (key: string) => buildProviderRequestManifest({
      protocol: 'openai-responses',
      operation: 'responses.create',
      messages,
      wireRequest: { model: 'model-1', input: messages, prompt_cache_key: key, store: false },
    })
    const accepted = wireManifest('accepted-key')
    const websocket = {
      connectionId: '12345678-1234-4000-9000-123456789abc',
      mode: 'delta' as const,
      reason: 'matched' as const,
      fullInputItems: 7,
      sentInputItems: 1,
      firstResponseEventMs: 12,
    }
    controller.beginCoreAnswerAttempt(projection.attribution)
    controller.replaceManifest(accepted, () => websocket)
    expect(controller.providerWireCacheEvidence()).toBeUndefined()
    controller.flush()
    expect(controller.providerWireCacheEvidence()).toEqual({
      promptCacheKeyHash: accepted.promptCacheKeyHash,
      wireOptionsHash: accepted.wireOptionsHash,
      websocket,
      previousWireRequestObserved: false,
    })
    const usage = (requestSequence: number, startedAt: number, inputTokens: number, cacheReadInputTokens: number): ProviderUsageMetadata => ({
      scope: 'request',
      source: 'test',
      rawInputTokenSemantics: 'provider_defined',
      rawOutputTokenSemantics: 'provider_defined',
      totalTokenSemantics: 'provider_reported',
      requestSequence,
      requests: [{ requestSequence, startedAt, inputTokens, cacheReadInputTokens }],
    })
    controller.providerWireCacheEvidence(usage(1, 100, 1000, 0))

    controller.beginCoreAnswerAttempt(projection.attribution)
    controller.replaceManifest(wireManifest('rejected-overflow-attempt'))
    expect(controller.providerWireCacheEvidence()).toBeUndefined()
    controller.beginCoreAnswerAttempt(projection.attribution)
    const retry = wireManifest('accepted-retry')
    controller.replaceManifest(retry)
    controller.flush()
    controller.flush()
    expect(controller.providerWireCacheEvidence(usage(3, 430, 1300, 950))).toEqual({
      promptCacheKeyHash: retry.promptCacheKeyHash,
      wireOptionsHash: retry.wireOptionsHash,
      previousWireRequestObserved: true,
      changedWireOptionKeys: [],
      wireOptionsChanged: false,
      promptCacheKeyChanged: true,
      previousRouteRequestIntervalMs: 330,
      previousRouteInputTokens: 1000,
      unreusedPreviousInputTokens: 50,
    })
    expect(controller.providerWireCacheEvidence()?.promptCacheKeyHash).not.toBe(accepted.promptCacheKeyHash)

    controller.beginCoreAnswerAttempt(projection.attribution)
    controller.replaceManifest(manifest)
    controller.flush()
    expect(controller.providerWireCacheEvidence()?.promptCacheKeyHash).toBeUndefined()
    expect(controller.providerWireCacheEvidence()?.wireOptionsHash).toBeUndefined()
    expect(JSON.stringify(emit.mock.calls)).not.toContain('accepted-key')
    expect(JSON.stringify(emit.mock.calls)).not.toContain('rejected-overflow-attempt')
  })

  it('keeps response batching and thinking diagnostics behind one Backend projection owner', () => {
    const send = vi.fn()
    const controllers = createChatProviderProjectionControllers({
      win: { webContents: { send } } as never,
      sessionId: 'session-1',
      responseRoutingMeta: { requestId: 'request-1' },
      emitResponses: true,
      backendType: 'native_agent',
      directProvider: 'anthropic',
    })

    const stream = controllers.responseProjectionCoalescer!
    stream.enqueue('thinking', 'reason')
    expect(send.mock.calls.map(([, event]) => event.thinking ?? event.content)).toEqual(['reason'])
    stream.enqueue('thinking', 'ing')
    stream.enqueue('text', '')
    expect(send).toHaveBeenCalledTimes(1)
    stream.enqueue('text', '\n')
    expect(send.mock.calls.map(([, event]) => event.thinking ?? event.content)).toEqual(['reason', 'ing'])
    stream.enqueue('text', 'hello')
    expect(send.mock.calls.map(([, event]) => event.thinking ?? event.content)).toEqual(['reason', 'ing', '\nhello'])
    stream.enqueue('text', ' again')
    stream.enqueue('text', '!')
    expect(send).toHaveBeenCalledTimes(3)
    controllers.responseProjectionCoalescer?.flush()
    expect(send.mock.calls[3]?.[1].content).toBe(' again!')
    controllers.providerThinkingProjectionDiagnostic.observe('private reasoning', false)
    controllers.providerThinkingProjectionDiagnostic.emit()

    expect(send).toHaveBeenCalledWith('chat:response', {
      type: 'response',
      content: '\nhello',
      isComplete: false,
      sessionId: 'session-1',
      requestId: 'request-1',
    })
    expect(send).toHaveBeenCalledWith('bridge:message', expect.objectContaining({
      type: 'message_metadata',
      sessionId: 'session-1',
      requestId: 'request-1',
      meta: {
        providerReasoningDiagnostic: expect.objectContaining({
          projectionReceived: true,
          projectionForwarded: false,
        }),
      },
    }))
  })

  it('emits native Provider stream_start at most once and suppresses it for continuations', () => {
    const send = vi.fn()
    const emit = createNativeProviderStreamStartEmitter({
      win: { webContents: { send } } as unknown as BrowserWindow,
      params: { sessionId: 'session-1', content: 'hello', backendType: 'native_agent', apiProvider: 'xai' },
      responseRoutingMeta: { messageId: 'assistant-1' },
    })

    expect(emit()).toBe(true)
    expect(emit()).toBe(false)
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith('bridge:message', expect.objectContaining({
      type: 'stream_start',
      sessionId: 'session-1',
      messageId: 'assistant-1',
    }))

    const continuationSend = vi.fn()
    const continuationEmit = createNativeProviderStreamStartEmitter({
      win: { webContents: { send: continuationSend } } as unknown as BrowserWindow,
      params: { sessionId: 'session-1', content: 'continue', backendType: 'native_agent', continuation: { messageId: 'assistant-1' } },
      responseRoutingMeta: { continuationMessageId: 'assistant-1' },
    })
    expect(continuationEmit()).toBe(false)
    expect(continuationSend).not.toHaveBeenCalled()
  })
})
