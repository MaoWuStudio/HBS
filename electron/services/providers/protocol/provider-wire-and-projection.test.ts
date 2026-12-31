// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { SseLines } from '@hongbaoshu/ai'
import {
  createHarnessCore,
  createModelHarnessCompactor,
  projectModelMessages,
  resolveHarnessConfig,
  snapshotHarnessFinalOutput,
  type HarnessContentPart,
  type HarnessExternalContext,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessReasoningOptions,
  type HarnessSessionSnapshot,
  type HarnessTool,
  type JsonObject,
  type ObjectJsonSchema,
} from '@hongbaoshu/harness-core'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

import { ONE_PIXEL_PNG_BASE64, createTestHarnessModelRequest, textPart } from '../test-support'
import {
  createAnthropicHarnessModelRequest,
  lowerAnthropicFinalOutputJsonSchema,
  projectHarnessModelRequestToAnthropicMessages,
} from '../anthropic/anthropic-harness-model'
import { createGoogleGenerateContentWireRequest } from '../google-generate-content/harness-model'
import {
  createOpenAICompatibleHarnessModelRequest,
  projectHarnessModelRequestToOpenAICompatible,
} from '../openai-compatible/openai-compatible-harness-model'
import { normalizeOpenAICompatibleHarnessCompletionRequest } from '../openai-compatible/openai-compatible-request-transport'
import { createResponsesHarnessModelRequest } from '../openai-responses/harness-model'
import { projectHarnessCoreMessagesForRenderer } from '../../persistence/database/harness-core-message-renderer-projection'
import { projectHarnessTranscriptToHbsDbMessages } from '../../persistence/database/hbs-harness-message-codec'
import { projectRendererHistoryMessage } from '../../persistence/renderer-message-page-read-model'
import { detectedChatReasoningField, projectChatReasoning } from './compatible-wire'
import {
  INSTANCE_SESSION_PREFIX_CACHE_SCOPE,
  isInstanceSessionPrefixExternalContext,
  partitionHarnessExternalContext,
  SHARED_SESSION_PREFIX_CACHE_SCOPE,
} from './external-context-placement'
import {
  assertHarnessRequestEnvelope,
  assertNormalizedHarnessIdentifier,
  buildHarnessUsageEvent,
  createHarnessModelErrorEvent,
  createHarnessSessionAbortScope,
  isHarnessRequestAbort,
  matchHarnessToolResult,
  normalizeAssembledHarnessToolCalls,
  parseHarnessJsonObjectFinalOutput,
  parseHarnessStructuredFinalOutput,
  projectHarnessSystemInstructionText,
  projectHarnessToolCalls,
  projectHarnessToolDefinitions,
  readProviderUpstreamHttpStatus,
  redactProviderConfigSecrets,
  remainingStreamedDelta,
  safeNonNegativeInteger,
  summarizeProviderHostedActivityCounts,
  validateReplayableHarnessToolCall,
} from './harness-model-primitives'
import { lowerOpenAIFinalOutputJsonSchema, normalizeOpenAIFinalOutputValue } from './openai-final-output-schema'
import { projectProviderDataForModel } from './provider-data-projection'
import {
  MIN_PROVIDER_RESPONSE_OUTPUT_RESERVE_TOKENS,
  resolveMainProviderWireOutputBudget,
  resolveProviderMaxOutputTokensForDispatch,
} from './provider-tool-result-budget'
import {
  projectAnthropicWebCitations,
  projectGoogleVisitedSources,
  projectGoogleWebCitations,
  projectResponsesVisitedSources,
  projectResponsesWebCitations,
} from './provider-web-citations'

describe('gateway reasoning messages', () => {
  it.each(['delta', 'message'] as const)('maps only an unambiguous text field on the active %s choice', slot => {
    const raw = Object.freeze({
      choices: [
        { index: 1, [slot]: { reasoning_text: 'other choice', reasoning_content: 'native' } },
        { index: 0, [slot]: { reasoning_text: 'thought', content: 'text' } },
      ],
    })
    const field = detectedChatReasoningField(raw, slot)
    expect(field).toBe('reasoning_text')
    expect(projectChatReasoning(raw, slot, field, 0)).toEqual({
      choices: [raw.choices[0], { index: 0, [slot]: { reasoning_content: 'thought', content: 'text' } }],
    })
    expect(raw.choices[1][slot]).toHaveProperty('reasoning_text')
    for (const value of [
      { thinking: {} }, { thinking: 'a', reasoning_text: 'b' },
      { thinking: { signature: 'opaque' }, reasoning_text: 'ambiguous' },
      { reasoning: 'native', thinking: 'a' }, { reasoning_content: 'native', thinking: 'a' },
    ]) {
      expect(detectedChatReasoningField({ choices: [{ [slot]: value }] }, slot)).toBeUndefined()
    }
  })

  it('keeps custom field mapping for plugins and ignores non-text values', () => {
    const payload = (thought: unknown) => ({ choices: [{ delta: { thought } }] })
    expect(projectChatReasoning(payload('abc'), 'delta', 'thought')).toEqual({ choices: [{ delta: { reasoning_content: 'abc' } }] })
    expect(projectChatReasoning(payload([]), 'delta', 'thought')).toBeUndefined()
  })
})

describe('SSE line framing', () => {
  it('retains SSE line boundaries and UTF-8 text across empty, split and final chunks', () => {
    const wire = Buffer.from(': keepalive\r\ndata: 中文🌳\r\ndata: second\n\n' + 'data: ' + 'x'.repeat(8192) + '\r')
    const expected = [': keepalive', 'data: 中文🌳', 'data: second', '', 'data: ' + 'x'.repeat(8192)]
    for (const chunkSize of [1, 7, 2048, wire.length]) {
      const reader = new SseLines()
      const lines: string[] = []
      for (let offset = 0; offset < wire.length; offset += chunkSize) {
        lines.push(...reader.read(wire.subarray(offset, offset + chunkSize)))
        lines.push(...reader.read(new Uint8Array()))
      }
      lines.push(...reader.read())
      expect(lines).toEqual(expected)
    }
  })

  it('emits CR immediately and consumes an optional LF across transport boundaries', () => {
    const reader = new SseLines()
    const read = (value: string) => [...reader.read(Buffer.from(value))]
    expect(read('data: first\r')).toEqual(['data: first'])
    expect(read('')).toEqual([])
    expect(read('\n\rdata: second\r\r')).toEqual(['', 'data: second', ''])
    expect(read('data: third\ndata: tail')).toEqual(['data: third'])
    expect([...reader.read()]).toEqual(['data: tail'])
  })
})

describe('nested final-output unions', () => {
  const schema: ObjectJsonSchema = {
    type: 'object',
    properties: {
      value: {
        anyOf: [
          { type: 'string' },
          { type: 'object', properties: { count: { type: 'integer' }, note: { type: 'string' } }, required: ['count'], additionalProperties: false },
        ],
      },
      nullable: { anyOf: [{ type: 'null' }, { type: 'string' }] },
    },
    required: ['value'],
    additionalProperties: false,
  }
  const contract = { name: 'union_result', jsonSchema: schema }
  const request = createTestHarnessModelRequest({
    sessionId: 'union', turnId: 'turn', modelId: undefined, messages: [{ role: 'user', content: [textPart('Respond.')] }],
    finalOutput: contract, cacheHint: { key: 'prefix', stablePrefixMessageCount: 0 },
  })

  it.each(['chat', 'responses', 'anthropic'] as const)('preserves both branches in the actual %s request', protocol => {
    const wire = protocol === 'chat'
      ? createOpenAICompatibleHarnessModelRequest({ provider: 'openai', model: 'gpt-5', maxTokens: 512 }, request)
      : protocol === 'responses'
        ? createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-5', maxTokens: 512 }, request)
        : createAnthropicHarnessModelRequest({ provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 512 }, request)
    const encoded = JSON.parse(JSON.stringify(wire))
    const projected = protocol === 'chat' ? encoded.response_format.json_schema.schema
      : protocol === 'responses' ? encoded.text.format.schema : encoded.output_config.format.schema
    expect(projected.properties.value.anyOf).toMatchObject([
      { type: 'string' },
      { type: 'object', properties: { count: { type: 'integer' } }, required: expect.arrayContaining(['count']), additionalProperties: false },
    ])
    expect(projected.properties.value.anyOf[1].properties.note).toEqual(protocol === 'anthropic'
      ? { type: 'string' } : { anyOf: [{ type: 'string' }, { type: 'null' }] })
  })

  it('normalizes nullable placeholders inside the matching branch without losing a legitimate null', () => {
    const value = normalizeOpenAIFinalOutputValue({ value: { count: 2, note: null }, nullable: null }, schema)
    expect(value).toEqual({ value: { count: 2 }, nullable: null })
    expect(snapshotHarnessFinalOutput(contract, value).value).toEqual(value)
    expect(snapshotHarnessFinalOutput(contract, { value: 'text' }).value).toEqual({ value: 'text' })
    const invalid = normalizeOpenAIFinalOutputValue({ value: { count: 'wrong' } }, schema)
    expect(() => snapshotHarnessFinalOutput(contract, invalid)).toThrow(/does not match/)
  })

  it('keeps array unions, descriptions and sibling constraints', () => {
    const input: ObjectJsonSchema = {
      type: 'object',
      properties: { items: { type: 'array', items: { type: 'string', description: 'A or B', anyOf: [{ type: 'string', enum: ['A'] }, { type: 'string', enum: ['B'] }] } } },
      required: ['items'], additionalProperties: false,
    }
    expect(lowerOpenAIFinalOutputJsonSchema(input)).toMatchObject({
      properties: { items: { items: { type: 'string', description: 'A or B', anyOf: [{ enum: ['A'] }, { enum: ['B'] }] } } },
    })
    expect(() => snapshotHarnessFinalOutput({ name: 'array_union', jsonSchema: input }, { items: ['C'] })).toThrow()
  })

  it('allows wide, deep, and large enum schemas while still rejecting unsupported root anyOf and oneOf', () => {
    const wide: ObjectJsonSchema = {
      type: 'object',
      properties: {
        value: { anyOf: [{ type: 'object', properties: Object.fromEntries(Array.from({ length: 5001 }, (_, index) => [`field${index}`, { type: 'string' as const }])), additionalProperties: false }] },
      },
      additionalProperties: false,
    }
    expect(() => lowerOpenAIFinalOutputJsonSchema(wide)).not.toThrow()
    let deepNode: Record<string, unknown> = { type: 'string' }
    for (let depth = 0; depth < 14; depth += 1) deepNode = { type: 'object', properties: { child: deepNode }, additionalProperties: false }
    expect(() => lowerOpenAIFinalOutputJsonSchema({ type: 'object', properties: { deep: deepNode, bigEnum: { type: 'string', enum: ['x'.repeat(20_000)] } }, additionalProperties: false })).not.toThrow()
    expect(() => lowerOpenAIFinalOutputJsonSchema({ ...schema, anyOf: [{ type: 'object', properties: {} }] })).toThrow(/object root without anyOf/)
    expect(() => lowerOpenAIFinalOutputJsonSchema({ ...schema, properties: { value: { oneOf: [{ type: 'string' }] } } })).toThrow(/oneOf/)
  })

  it('preserves Anthropic const and allows 25+ optional fields inside union branches', () => {
    const input: ObjectJsonSchema = {
      type: 'object',
      properties: { value: { anyOf: [{ const: 'left' }, { const: 'right' }] } },
      required: ['value'], additionalProperties: false,
    }
    expect(lowerAnthropicFinalOutputJsonSchema(input)).toEqual(input)
    expect(() => snapshotHarnessFinalOutput({ name: 'constants', jsonSchema: input }, { value: 'wrong' })).toThrow()
    expect(() => lowerAnthropicFinalOutputJsonSchema({
      ...input,
      properties: { value: { anyOf: [{ type: 'object', properties: Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`field${index}`, { type: 'string' as const }])) }] } },
    })).not.toThrow()
    expect(() => lowerAnthropicFinalOutputJsonSchema({ ...input, properties: { value: { oneOf: [{ type: 'string' }] } } })).toThrow(/oneOf/)
  })
})

describe('provider data projection', () => {
  it('removes nested authority material and cycles without clipping ordinary evidence', () => {
    const input: Record<string, unknown> = { authorization: 'Bearer secret', retained: 'yes', items: Array.from({ length: 300 }, (_, index) => index) }
    let cursor = input
    for (let level = 0; level < 14; level += 1) {
      const next: Record<string, unknown> = { level, apiKey: `secret-${level}` }
      cursor.next = next; cursor = next
    }
    input.self = input
    const projected = projectProviderDataForModel(input) as Record<string, unknown>
    const serialized = JSON.stringify(projected)
    expect(projected.retained).toBe('yes')
    expect(projected.items).toHaveLength(300)
    expect(serialized).not.toContain('secret')
    expect(serialized).not.toContain('authorization')
    expect(serialized).not.toContain('"self"')
    expect(serialized).toContain('"level":10')
    expect(serialized).toContain('"level":13')
  })

  it('preserves complete text and distinct long keys', () => {
    const first = '中'.repeat(2 * 1024 * 1024 + 16) + '😀'
    const prefix = 'k'.repeat(512)
    const projected = projectProviderDataForModel({ first, second: 'tail', [prefix + 'one']: 1, [prefix + 'two']: 2 }) as Record<string, unknown>
    expect(projected.first).toBe(first)
    expect(projected.second).toBe('tail')
    expect(projected[prefix + 'one']).toBe(1)
    expect(projected[prefix + 'two']).toBe(2)
  })

  it('preserves wide objects without invoking getters', () => {
    let getterCalls = 0
    const input: Record<string, unknown> = {}
    Object.defineProperty(input, 'computed', { enumerable: true, get() { getterCalls += 1; return 'must-not-run' } })
    for (let index = 0; index < 10_000; index += 1) input[`key-${index}`] = index
    const entriesSpy = vi.spyOn(Object, 'entries')
    const projected = projectProviderDataForModel(input) as Record<string, unknown>
    const entriesCalls = entriesSpy.mock.calls.length
    entriesSpy.mockRestore()
    expect(entriesCalls).toBe(0)
    expect(getterCalls).toBe(0)
    expect(projected.computed).toBeUndefined()
    expect(Object.keys(projected)).toHaveLength(10_000)
    expect(projected['key-254']).toBe(254)
    expect(projected['key-9999']).toBe(9999)
  })

  it('walks deeply nested evidence without recursive calls and preserves repeated references', () => {
    const shared = { value: 'retained', password: 'hidden' }
    let input: Record<string, unknown> = { first: shared, second: shared }
    for (let depth = 0; depth < 5_000; depth++) input = { next: input }
    let output = projectProviderDataForModel(input) as Record<string, unknown>
    for (let depth = 0; depth < 5_000; depth++) output = output.next as Record<string, unknown>
    expect(output).toEqual({ first: { value: 'retained' }, second: { value: 'retained' } })
  })
})

describe('Provider wire output token budgets', () => {
  it('leaves the wire limit unset when neither source provides a positive safe integer', () => {
    expect(resolveProviderMaxOutputTokensForDispatch({})).toBeUndefined()
    expect(resolveProviderMaxOutputTokensForDispatch({ hostMaxOutputTokens: 0, configuredMaxTokens: -1 })).toBeUndefined()
    expect(resolveProviderMaxOutputTokensForDispatch({ configuredMaxTokens: Number.MAX_SAFE_INTEGER + 1 })).toBeUndefined()
  })

  it('prefers an explicit Host limit and preserves the configured value otherwise', () => {
    expect(resolveProviderMaxOutputTokensForDispatch({ hostMaxOutputTokens: 4_096, configuredMaxTokens: 2_048 })).toBe(4_096)
    expect(resolveProviderMaxOutputTokensForDispatch({ hostMaxOutputTokens: 1.5, configuredMaxTokens: 384_000 })).toBe(384_000)
  })

  it('keeps planning reserves advisory and leaves maxOutputTokens undefined when unconfigured', () => {
    expect(resolveMainProviderWireOutputBudget({
      configuredMaxOutputTokens: undefined, outputReserveTokens: 4_096, reasoningReserveTokens: 8_192,
    })).toEqual({ maxOutputTokens: undefined, outputReserveTokens: 4_096, reasoningReserveTokens: 8_192 })
  })

  it('keeps the configured output ceiling authoritative when reasoning fits inside the ceiling', () => {
    expect(resolveMainProviderWireOutputBudget({
      configuredMaxOutputTokens: 64_000, outputReserveTokens: 0, reasoningReserveTokens: 8_000,
    })).toEqual({ maxOutputTokens: 64_000, outputReserveTokens: 56_000, reasoningReserveTokens: 8_000 })
  })

  it('preserves the response-item floor inside a configured 4K unified wire ceiling', () => {
    expect(resolveMainProviderWireOutputBudget({
      configuredMaxOutputTokens: 4_096, outputReserveTokens: 0, reasoningReserveTokens: 4_096,
    })).toEqual({
      maxOutputTokens: 4_096,
      outputReserveTokens: MIN_PROVIDER_RESPONSE_OUTPUT_RESERVE_TOKENS,
      reasoningReserveTokens: 4_096 - MIN_PROVIDER_RESPONSE_OUTPUT_RESERVE_TOKENS,
    })
  })

  it('gives a tiny configured wire budget entirely to the response-item reserve', () => {
    expect(resolveMainProviderWireOutputBudget({
      configuredMaxOutputTokens: 3, outputReserveTokens: 1_000, reasoningReserveTokens: 4_096,
    })).toEqual({ maxOutputTokens: 3, outputReserveTokens: 3, reasoningReserveTokens: 0 })
  })
})

describe('native Provider web citation producer and durable projection', () => {
  it('retains zero-length annotations as consulted sources without fabricating answer anchors', () => {
    const text = 'Kimi Code 已克隆完成。'
    const unanchored = Array.from({ length: 46 }, (_, index) => ({ type: 'url_citation', start_index: 0, end_index: 0, url: `https://source${index}.example/page` }))
    const output = [{ type: 'message', content: [{ type: 'output_text', text, annotations: [...unanchored, { type: 'url_citation', start_index: 0, end_index: text.length, url: 'https://cited.example/actual' }] }] }]
    expect(projectResponsesWebCitations(output, text).citations).toMatchObject([{ offset: text.length, source: { url: 'https://cited.example/actual' } }])
    expect(projectResponsesVisitedSources(output)).toHaveLength(47)
  })

  it('keeps consulted sources separate from text anchors and converts xAI code-point offsets with emoji', () => {
    const output = [
      { type: 'web_search_call', action: { type: 'search', sources: [{ url: 'https://read.example', title: 'Consulted', favicon: 'https://tracker.example/favicon.ico' }] } },
      { type: 'message', content: [
        { type: 'output_text', text: '中文😀。', annotations: [
          { type: 'url_citation', start_index: 0, end_index: 4, url: 'https://cite.example', title: 'Cited' },
          { type: 'url_citation', url: 'https://read.example', title: 'Consulted' },
          { type: 'url_citation', start_index: 9, end_index: 10, url: 'https://bad-offset.example' },
        ] },
        { type: 'output_text', text: '下一段。', annotations: [{ type: 'url_citation', start_index: 0, end_index: 4, url: 'https://cite.example' }] },
      ] },
    ]
    const citations = projectResponsesWebCitations(output, '中文😀。下一段。', 'unicode_code_points')
    expect(citations.citations.map((entry) => entry.offset)).toEqual([5, 9])
    expect(projectResponsesVisitedSources([{ type: 'web_search_call', page: { url: 'https://page.example', title: 'Page' } }]))
      .toMatchObject([{ url: 'https://page.example/', title: 'Page' }])
    const sources = projectResponsesVisitedSources(output, ['https://other.example', 'https://read.example'])
    expect(sources.map((source) => source.url)).toEqual(['https://other.example/', 'https://read.example/', 'https://cite.example/', 'https://bad-offset.example/'])
    expect(sources.every((source) => source.favicon === undefined)).toBe(true)
    expect(citations.citations.every((citation) => citation.source.url === 'https://cite.example/')).toBe(true)
  })

  it('preserves actual Anthropic text-block sources and anchors through Core history', () => {
    const content = 'First claim. Second claim.'
    const citations = projectAnthropicWebCitations([
      { type: 'text', text: 'First claim. ', citations: [{ type: 'web_search_result_location', url: 'https://example.com/read?id=42#section', title: 'First source', cited_text: 'Actual cited excerpt', encrypted_index: 'opaque' }] },
      { type: 'text', text: 'Second claim.', citations: [{ type: 'search_result_location', source: 'https://docs.example.org/page', title: 'Second source', cited_text: 'Second excerpt', search_result_index: 0, start_block_index: 0, end_block_index: 1 }] },
    ], content)
    expect(citations.citations.map((entry) => entry.offset)).toEqual([13, 26])
    expect(citations.citations[0].source).toMatchObject({ url: 'https://example.com/read?id=42#section', snippet: 'Actual cited excerpt', openable: true })
    const rows = projectHarnessTranscriptToHbsDbMessages('citations', [{ id: 'answer', role: 'assistant', createdAt: 1, content: [textPart(content)], modelMetadata: [{ provider: 'anthropic', providerWebCitations: citations as unknown as JsonObject }] }])
    const visible = projectRendererHistoryMessage('citations', projectHarnessCoreMessagesForRenderer(rows)[0])
    expect(visible.meta?.providerWebCitations).toEqual(citations)
    expect(normalizeProviderMessageMetadata({ providerWebCitations: citations })?.providerWebCitations).toEqual(citations)
    const changed = projectHarnessCoreMessagesForRenderer([{ ...rows[0], content: 'Different text' }])[0]
    expect(changed.metadata ?? '').not.toContain('providerWebCitations')
  })

  it('uses only actual Responses URL annotations, preserves offsets across content blocks and refuses stale text', () => {
    const output = [{ type: 'message', content: [
      { type: 'output_text', text: 'First. ', annotations: [{ type: 'url_citation', start_index: 0, end_index: 6, title: 'First', url: 'https://example.com/?q=reading#part' }] },
      { type: 'output_text', text: 'Second.', annotations: [
        { type: 'url_citation', start_index: 0, end_index: 7, title: 'Secret address', url: 'https://example.org/?token=private' },
        { type: 'url_citation', start_index: -1, end_index: 900, title: 'Invalid span', url: 'https://invalid.example/' },
        { type: 'file_citation', file_id: 'file-1', index: 1 },
      ] },
    ] }]
    const citations = projectResponsesWebCitations(output, 'First. Second.')
    expect(citations.citations.map((entry) => entry.offset)).toEqual([6, 14])
    expect(citations.citations[1].source).toMatchObject({ url: 'https://example.org/?[redacted]', openable: false })
    expect(projectResponsesWebCitations(output, 'Unrelated answer').citations).toEqual([])
    expect(projectResponsesWebCitations([{ type: 'message', content: [{ type: 'output_text', text: 'https://prose.example', annotations: [] }] }], 'https://prose.example').citations).toEqual([])
  })

  it('converts Gemini UTF-8 byte Segment offsets to UTF-16 anchors and extracts visited sources', () => {
    const answer = '你好😀世界'
    const grounding = {
      groundingChunks: [
        { web: { uri: 'https://gemini.example/a', title: 'Source A' } },
        { retrievedContext: { uri: 'https://gemini.example/b', title: 'Context B', text: 'Excerpt B' } },
      ],
      groundingSupports: [{ segment: { partIndex: 1, startIndex: 0, endIndex: Buffer.byteLength('你好😀', 'utf8') }, groundingChunkIndices: [0, 1] }],
    }
    const citations = projectGoogleWebCitations(grounding, [{ thought: true, text: '思考过程' }, { text: answer }], answer)
    expect(citations.citations).toHaveLength(2)
    expect(citations.citations.map((entry) => entry.offset)).toEqual([4, 4])
    expect(projectGoogleVisitedSources(grounding).map((source) => source.url)).toEqual(['https://gemini.example/a', 'https://gemini.example/b'])

    const sseZeroIndexedGrounding = {
      groundingChunks: [{ web: { uri: 'https://gemini.example/sse', title: 'SSE Source' } }],
      groundingSupports: [{ segment: { partIndex: 0, startIndex: 0, endIndex: Buffer.byteLength('你好😀', 'utf8') }, groundingChunkIndices: [0] }],
    }
    const sseCitations = projectGoogleWebCitations(
      sseZeroIndexedGrounding,
      [{ thought: true, text: '思考过程' }, { toolCall: { id: 'srv-1', toolType: 'GOOGLE_SEARCH_WEB' } }, { toolResponse: { id: 'srv-1', toolType: 'GOOGLE_SEARCH_WEB' } }, { text: answer }],
      answer,
    )
    expect(sseCitations.citations).toMatchObject([{ offset: 4, source: { url: 'https://gemini.example/sse' } }])
  })
})

describe('external-context-placement', () => {
  it('preserves the parent wire prefix and each ancestor identity at its own cut in a nested fork', () => {
    const fork = (label: string, index: number, effort: string): HarnessExternalContext => ({
      id: label, content: [textPart(label)],
      metadata: { placement: 'fork_prefix', forkMessageIndex: index, parentReasoningBaseline: { enabled: true, effort, summary: 'auto' } },
    })
    const profile: HarnessExternalContext = { id: 'agent-identity:fresh', content: [textPart('FRESH_ANCESTOR')], metadata: { placement: 'session_prefix' } }
    const parent = createTestHarnessModelRequest({
      sessionId: 'parent', turnId: 'parent-turn', modelId: undefined, systemPrompt: 'Policy',
      cacheHint: { key: 'shared-family', stablePrefixMessageCount: 0 },
      messages: [
        { role: 'user', content: [textPart('ROOT_INPUT')] }, { role: 'assistant', content: [textPart('ROOT_ANSWER')] },
        { role: 'user', content: [textPart('PARENT_INPUT')] }, { role: 'assistant', content: [textPart('PARENT_ANSWER')] },
      ],
      context: [profile, fork('PARENT_ID', 2, 'low'), fork('PARENT_ROLE', 2, 'low')],
      reasoning: { enabled: true, effort: 'high', summary: 'auto' },
    })
    const child: HarnessModelRequest = {
      ...parent, sessionId: 'child', turnId: 'child-turn',
      messages: [...parent.messages, { role: 'user', content: [textPart('CHILD_INPUT')] }],
      context: [...parent.context, fork('CHILD_ID', 4, 'high')],
      reasoning: { enabled: true, effort: 'medium', summary: 'auto' },
    }
    const responses = (r: HarnessModelRequest) => createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-6.2-sol' }, r)
    const protocols: Record<string, (r: HarnessModelRequest) => readonly unknown[]> = {
      responses: r => responses(r).input,
      compatible: r => projectHarnessModelRequestToOpenAICompatible(r, { provider: 'deepseek', model: 'deepseek-chat' }).messages,
      anthropic: r => projectHarnessModelRequestToAnthropicMessages(r),
      google: r => createGoogleGenerateContentWireRequest({ provider: 'google', model: 'gemini-2.5-pro' }, r).contents,
    }
    for (const [protocol, project] of Object.entries(protocols)) {
      const before = project(parent), after = project(child)
      expect(after.slice(0, before.length), protocol).toEqual(before)
      const wire = JSON.stringify(after)
      const labels = ['FRESH_ANCESTOR', 'ROOT_INPUT', 'ROOT_ANSWER', 'PARENT_ID', 'PARENT_ROLE', 'PARENT_INPUT', 'PARENT_ANSWER', 'CHILD_ID', 'CHILD_INPUT']
      let previous = -1
      for (const label of labels) {
        const index = wire.indexOf(label)
        expect(index, protocol + ' ' + label).toBeGreaterThan(previous)
        previous = index
      }
    }
    const replay = responses(child)
    expect(replay.reasoning?.effort).toBe('low')
    const wire = JSON.stringify(replay.input)
    expect(wire.indexOf('"effort":"high"')).toBeGreaterThan(wire.indexOf('PARENT_ROLE'))
    expect(wire.indexOf('"effort":"high"')).toBeLessThan(wire.indexOf('PARENT_INPUT'))
    expect(wire.indexOf('"effort":"medium"')).toBeGreaterThan(wire.indexOf('CHILD_ID'))
    expect(wire.indexOf('"effort":"medium"')).toBeLessThan(wire.indexOf('CHILD_INPUT'))
    const unseeded = JSON.stringify(responses({
      ...child,
      context: [...parent.context, { content: [textPart('CHILD_ID')], metadata: { placement: 'fork_prefix', forkMessageIndex: 4 } }],
    }).input)
    expect(unseeded.indexOf('"effort":"medium"')).toBeGreaterThan(unseeded.indexOf('CHILD_ID'))
  })

  it('positions plugin runtime state before the current input and turn-tail state after it on each wire protocol', () => {
    const sample = createTestHarnessModelRequest({
      sessionId: 'scene', turnId: 'second', modelId: undefined, systemPrompt: 'Stable role',
      messages: [{ role: 'user', content: [textPart('Old question')] }, { role: 'assistant', content: [textPart('Old answer')] }, { role: 'user', content: [textPart('Current input')] }],
      turnStartMessageIndex: 3, cacheHint: { key: 'prefix', stablePrefixMessageCount: 2 },
      context: ['runtime-context', 'user-turn-tail'].map((placement, i) => ({ content: [textPart(i ? 'Current tail' : 'Current state')], metadata: { pluginContext: { id: String(i) }, placement } })),
    })
    const wires = [
      projectHarnessModelRequestToOpenAICompatible(sample, { provider: 'office', model: 'gpt-5' }).messages,
      projectHarnessModelRequestToAnthropicMessages(sample),
      createGoogleGenerateContentWireRequest({ provider: 'google', model: 'gemini-2.5-pro' }, sample).contents,
      createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-5' }, sample).input,
    ]
    for (const wire of wires) {
      const json = JSON.stringify(wire)
      const positions = ['Old question', 'Old answer', 'Current state', 'Current input', 'Current tail'].map(token => json.indexOf(token))
      expect(positions.every(i => i >= 0)).toBe(true)
      expect(positions).toEqual([...positions].sort((a, b) => a - b))
    }
  })

  it('partitions shared session prefixes ahead of per-task agent-identity entries', () => {
    const contexts: readonly HarnessExternalContext[] = [
      { id: 'workspace-agents-instructions', label: 'Workspace AGENTS.md — repository conventions', metadata: { source: 'workspace-agents-instructions', placement: 'session_prefix' }, content: [textPart('Shared AGENTS.md rules.')] },
      { id: 'agent-identity:task-1', metadata: { placement: 'session_prefix', cacheScope: INSTANCE_SESSION_PREFIX_CACHE_SCOPE }, content: [textPart('Identity for task-1.')] },
      { id: 'plugin-role:pkg:auditor', metadata: { placement: 'session_prefix', cacheScope: SHARED_SESSION_PREFIX_CACHE_SCOPE }, content: [textPart('Plugin role instructions.')] },
      { id: 'turn-note', content: [textPart('Turn-scoped context.')] },
    ]
    expect(isInstanceSessionPrefixExternalContext(contexts[0]!)).toBe(false)
    expect(isInstanceSessionPrefixExternalContext(contexts[1]!)).toBe(true)
    expect(isInstanceSessionPrefixExternalContext(contexts[2]!)).toBe(false)
    expect(isInstanceSessionPrefixExternalContext(contexts[3]!)).toBe(false)

    const partitioned = partitionHarnessExternalContext(contexts)
    expect(partitioned.sharedSessionPrefix.map(entry => entry.id)).toEqual(['workspace-agents-instructions', 'plugin-role:pkg:auditor'])
    expect(partitioned.instanceSessionPrefix.map(entry => entry.id)).toEqual(['agent-identity:task-1'])
    expect(partitioned.sessionPrefix.map(entry => entry.id)).toEqual(['workspace-agents-instructions', 'plugin-role:pkg:auditor', 'agent-identity:task-1'])
    expect(partitioned.turnScoped.map(entry => entry.id)).toEqual(['turn-note'])
  })

  it('splits shared session prefix and per-task identity into separate OpenAI-compatible user messages on turn 1', () => {
    const buildRequest = (taskId: string, prompt: string) => createTestHarnessModelRequest({
      sessionId: `child-${taskId}`, turnId: `turn-${taskId}`, systemPrompt: 'Shared system prompt.',
      messages: [{ role: 'user', content: [textPart(prompt)] }],
      context: [
        { id: 'workspace-agents-instructions', label: 'Workspace AGENTS.md — repository conventions', metadata: { source: 'workspace-agents-instructions', placement: 'session_prefix' }, content: [textPart('Shared repository AGENTS.md body.')] },
        { id: `agent-identity:${taskId}`, metadata: { placement: 'session_prefix', cacheScope: INSTANCE_SESSION_PREFIX_CACHE_SCOPE }, content: [textPart(`{"taskId":${JSON.stringify(taskId)}}`)] },
        { id: 'plugin-role:pkg:executor', metadata: { placement: 'session_prefix', cacheScope: SHARED_SESSION_PREFIX_CACHE_SCOPE }, content: [textPart('Shared plugin role instructions.')] },
      ],
      cacheHint: { key: 'root:subagent:master', stablePrefixMessageCount: 0 },
    })
    const config = { provider: 'deepseek', model: 'deepseek-chat' }
    const taskA = projectHarnessModelRequestToOpenAICompatible(buildRequest('task-a', 'Inspect module A.'), config)
    const taskB = projectHarnessModelRequestToOpenAICompatible(buildRequest('task-b', 'Inspect module B.'), config)

    expect(taskA.messages).toHaveLength(4)
    expect(taskB.messages).toHaveLength(4)
    expect(taskA.messages.slice(0, 2)).toEqual(taskB.messages.slice(0, 2))
    expect(String(taskA.messages[1]?.content)).toContain('Shared repository AGENTS.md body.')
    expect(String(taskA.messages[1]?.content)).toContain('Shared plugin role instructions.')
    expect(String(taskA.messages[1]?.content)).not.toContain('task-a')
    expect(String(taskA.messages[2]?.content)).toContain('task-a')
    expect(String(taskB.messages[2]?.content)).toContain('task-b')
  })
})

describe('harness-model-primitives', () => {
  const fail = (fieldPath: string, message: string): never => { throw new TypeError(`Projection error at ${fieldPath}: ${message}`) }

  it('relays request signal aborts and unregisters on dispose', () => {
    const outer = new AbortController(), unregister = vi.fn(), register = vi.fn(() => unregister)
    const scope = createHarnessSessionAbortScope({ sessionId: 'session-1', signal: outer.signal }, register)
    expect(register).toHaveBeenCalledWith('session-1', scope.controller)
    expect(scope.signal.aborted).toBe(false)
    outer.abort('user-stop')
    expect(scope.signal.aborted).toBe(true)
    expect(scope.signal.reason).toBe('user-stop')
    expect(isHarnessRequestAbort(new Error('other'), scope.signal)).toBe(true)
    scope.dispose(); scope.dispose()
    expect(unregister).toHaveBeenCalledTimes(1)
  })

  it('removes the abort relay if the host fails to register a request', () => {
    const outer = new AbortController(), remove = vi.spyOn(outer.signal, 'removeEventListener')
    let signal: AbortSignal | undefined
    expect(() => createHarnessSessionAbortScope({ sessionId: 's', signal: outer.signal }, (_, controller) => {
      signal = controller.signal; throw new Error('registration failed')
    })).toThrow('registration failed')
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(signal?.aborted).toBe(true)
  })

  it('uses the original field path for repeated declarations, calls and mismatched results', () => {
    const tool = { name: 'read', inputSchema: { type: 'object' as const } }
    expect(() => projectHarnessToolDefinitions([tool, tool], fail)).toThrow('tools[1].name')
    const call = { id: 'a', name: 'read', argumentsJson: '{}', arguments: {} }
    expect(() => projectHarnessToolCalls([call, call], 'messages[1]', item => item, fail)).toThrow('messages[1].toolCalls[1].id')
    const reference = { callId: 'a', toolName: 'read', status: 'indeterminate' as const, isError: true }
    const message = { role: 'tool' as const, toolResult: reference, content: [] }
    expect(matchHarnessToolResult(message, 'result', () => call, fail)).toEqual({ reference, call })
    expect(() => matchHarnessToolResult(message, 'result', () => undefined, fail)).toThrow('result.toolResult.callId')
    expect(() => matchHarnessToolResult({ ...message, toolResult: { ...reference, isError: false } }, 'result', () => call, fail)).toThrow('result.toolResult.isError')
  })

  it('validates normalized identifiers, request envelopes, and leading system instructions', () => {
    expect(assertNormalizedHarnessIdentifier('turn-1', 'turnId', fail)).toBe('turn-1')
    expect(() => assertNormalizedHarnessIdentifier(' turn-1 ', 'turnId', fail)).toThrow(/turnId/u)
    const req = createTestHarnessModelRequest({
      sessionId: 's1', turnId: 't1', systemPrompt: '  Base system  ', cacheHint: { key: 'k1', stablePrefixMessageCount: 1 },
      messages: [{ role: 'system', content: [textPart(' Extra rule ')] }, { role: 'user', content: [textPart('Hi')] }],
    })
    expect(() => assertHarnessRequestEnvelope(req, fail)).not.toThrow()
    expect(projectHarnessSystemInstructionText(req, parts => parts.map(part => (part.type === 'text' ? part.text : '')).join(''), fail)).toBe('Base system\n\nExtra rule')
  })

  it('validates replayable tool calls and normalizes assembled batches', () => {
    const normalized = normalizeAssembledHarnessToolCalls(
      [{ id: 'call-1', name: 'read_file', argumentsJson: '{"b":1,"a":2}', parsedArguments: { b: 1, a: 2 }, status: 'ready', issues: [] }],
      (call, fieldPath) => { validateReplayableHarnessToolCall(call, fieldPath, fail) },
      () => ({ async: true }),
    )
    expect(normalized).toEqual([{ id: 'call-1', name: 'read_file', async: true, arguments: { b: 1, a: 2 }, argumentsJson: '{"a":2,"b":1}' }])
  })

  it('parses structured final outputs, usage counters, activity counts, and secret redaction', () => {
    expect(remainingStreamedDelta('hel', 'hello')).toBe('lo')
    expect(remainingStreamedDelta('bye', 'hello')).toBeNull()
    expect(parseHarnessJsonObjectFinalOutput('{"ok":true}')).toEqual({ ok: true })
    expect(parseHarnessStructuredFinalOutput('custom_schema', '[1,2]')).toBeNull()
    expect(safeNonNegativeInteger(42)).toBe(42)
    expect(safeNonNegativeInteger(-1)).toBeUndefined()
    expect(buildHarnessUsageEvent({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 4 }, { final: true, billingScope: true })).toEqual({
      type: 'usage', final: true, usage: { inputTokensScope: 'billing', inputTokens: 10, outputTokens: 5, cachedInputTokens: 4, totalTokens: 15 },
    })
    expect(summarizeProviderHostedActivityCounts([{ status: 'completed' }, { status: 'failed' }, { status: 'running' }])).toEqual({ observed: 3, completed: 1, failed: 1, unfinished: 1 })
    expect(readProviderUpstreamHttpStatus({ status: 429 })).toBe(429)
    expect(readProviderUpstreamHttpStatus([429])).toBeUndefined()
    expect(redactProviderConfigSecrets('key=my-secret-token failed', { apiKey: 'my-secret-token' })).toBe('key=[REDACTED] failed')
    expect(createHarnessModelErrorEvent('err_code', 'boom', true)).toEqual({ type: 'error', code: 'err_code', message: 'boom', retryable: true })
  })
})

describe('Ark model requests', () => {
  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)('projects Flash %s and keeps paid caching specific to Ark', effort => {
    const config = { provider: 'volcengine', model: 'kimi-k3-2-flash-261221', temperature: 0.3, topP: 0.4,
      kimiChatPromptCacheTtl: '1h', kimiPromptCacheTtl: '5m' } as const
    const request = createTestHarnessModelRequest({
      modelId: config.model, messages: [{ role: 'user', content: [textPart('Hello')] }], reasoning: { enabled: true, effort },
    })
    const chatFor = (provider: string, model: string, baseUrl?: string) => {
      const route = { ...config, provider, model, baseUrl }
      return normalizeOpenAICompatibleHarnessCompletionRequest(
        createOpenAICompatibleHarnessModelRequest(route, { ...request, modelId: model }), { providerConfig: route, sessionId: request.sessionId },
      )
    }
    const chat = chatFor('volcengine', config.model)
    const responses = createResponsesHarnessModelRequest(config, request)
    const hub = chatFor('tencent_hunyuan', 'kimi-k3.2-flash')
    expect(chat).toMatchObject({ reasoning_effort: effort, prompt_cache_options: { mode: 'implicit', ttl: '1h' } })
    expect(responses).toMatchObject({ reasoning: { effort }, prompt_cache_options: { mode: 'implicit', ttl: '5m' } })
    expect(hub).toMatchObject({ model: 'kimi-k3.2-flash', reasoning_effort: effort })
    for (const wire of [chat, responses, hub]) {
      expect(wire).not.toHaveProperty('thinking')
      expect(wire).not.toHaveProperty('temperature')
      expect(wire).not.toHaveProperty('top_p')
    }
    expect(hub).not.toHaveProperty('prompt_cache_options')
    expect(chatFor('volcengine', config.model, 'https://relay.example/v1')).not.toHaveProperty('prompt_cache_options')
  })

  it.each([
    ['none', 'low'], ['medium', 'low'], ['high', 'high'], ['xhigh', 'max'],
  ] as const)('uses fixed Kimi sampling and maps %s on both OpenAI protocols', (effort, expected) => {
    const config = {
      provider: 'volcengine', model: 'kimi-k3-1-pro-261024', temperature: 0.3, topP: 0.4,
      kimiChatPromptCacheTtl: '1h', kimiPromptCacheTtl: '1h',
    } as const
    const request = createTestHarnessModelRequest({
      modelId: config.model, messages: [{ role: 'user', content: [textPart('Hello')] }],
      reasoning: { enabled: effort !== 'none', effort },
    })
    const chat = normalizeOpenAICompatibleHarnessCompletionRequest(
      createOpenAICompatibleHarnessModelRequest(config, request), { providerConfig: config, sessionId: request.sessionId },
    )
    const responses = createResponsesHarnessModelRequest(config, request)
    expect(chat.reasoning_effort).toBe(expected)
    expect(responses.reasoning?.effort).toBe(expected)
    expect(chat.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/u)
    expect(responses.prompt_cache_key).toBe(chat.prompt_cache_key)
    for (const wire of [chat, responses]) {
      expect(wire).not.toHaveProperty('thinking')
      expect(wire).not.toHaveProperty('temperature')
      expect(wire).not.toHaveProperty('top_p')
      expect(wire).not.toHaveProperty('prompt_cache_options')
    }
  })

  // https://ark.volcengine.com/region:cn-beijing/docs/continuation-mode
  // Messages ignores assistant prefill for these DeepSeek and GLM deployments.
  // Core appends a user instruction within the same turn on all three protocols.
  it.each(['kimi-k3-1-pro-261024', 'deepseek-v4-1-flash-261214', 'glm-5-3-flash-260828'])(
    'keeps a max_tokens recovery for %s distinct from assistant prefill', async model => {
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        config: { toolLoop: { maxTruncatedToolCallRecoveries: 1 } },
        model: {
          async *stream(request) {
            requests.push(request)
            if (requests.length === 1) {
              yield { type: 'text_delta', delta: 'First fragment' }
              yield { type: 'done', finishReason: 'length', nextAction: 'incomplete',
                outcome: { status: 'incomplete', reason: 'max_tokens', message: 'cutoff', retryable: true } }
            } else {
              yield { type: 'text_delta', delta: ' and the rest.' }
              yield { type: 'done', finishReason: 'stop' }
            }
          },
        },
      })
      for await (const _event of core.runTurn({ sessionId: 'cutoff', modelId: model, message: [textPart('Write.')] })) { /* drain */ }
      expect(requests).toHaveLength(2)
      const retry = requests[1]!
      expect(retry.trailingUserInstruction).toEqual(expect.any(String))
      const config = { provider: 'volcengine', model }
      const chat = createOpenAICompatibleHarnessModelRequest(config, retry)
      const responses = createResponsesHarnessModelRequest(config, retry)
      const messages = projectHarnessModelRequestToAnthropicMessages(retry)
      for (const history of [chat.messages, responses.input, messages]) {
        if (!Array.isArray(history)) throw new Error('Expected a message array for cutoff recovery.')
        expect(history.at(-1)).toMatchObject({ role: 'user' })
        expect(JSON.stringify(history.at(-1))).toContain(retry.trailingUserInstruction)
        expect(history.at(-2)).toMatchObject({ role: 'assistant' })
        expect(history.at(-2)).not.toHaveProperty('prefix')
        expect(history.at(-2)).not.toHaveProperty('partial')
        expect(JSON.stringify(history).match(/First fragment/gu)).toHaveLength(1)
      }
    },
  )
})

describe('checkpoint continuation projection', () => {
  const SYSTEM = 'Use the current runtime permissions and actual tool results.'
  const CORRECTION = 'Correction: do not publish. First inspect the still-running task-7.'
  const SUMMARY = 'Prepared the report. Earlier publication plan is pending; task-7 has no final result.'

  function checkpointRequest(summary: readonly HarnessContentPart[]): HarnessModelRequest {
    const snapshot: HarnessSessionSnapshot = {
      schemaVersion: 1, id: 'checkpoint-projection', revision: 1, createdAt: 1, updatedAt: 3, systemPrompt: SYSTEM,
      messages: [
        { id: 'u1', role: 'user', content: [textPart('Prepare the report.')], createdAt: 1 },
        { id: 'a1', role: 'assistant', content: [textPart('Prepared.')], createdAt: 2 },
        { id: 'u2', role: 'user', content: [textPart(CORRECTION)], createdAt: 3 },
      ],
      turns: [],
      contextCheckpoints: [{ id: 'checkpoint-1', createdAt: 2, sourceMessageCount: 2, sourceMessageIds: ['u1', 'a1'], summary, estimatedTokensBefore: 100, estimatedTokensAfter: 50 }],
    }
    return createTestHarnessModelRequest({
      sessionId: snapshot.id, turnId: 'turn-after-checkpoint', modelId: undefined, systemPrompt: snapshot.systemPrompt,
      messages: projectModelMessages(snapshot, resolveHarnessConfig()),
      cacheHint: { key: 'session-checkpoint-cache', stablePrefixMessageCount: 1 },
    })
  }

  interface ProviderProjection { readonly instructions: unknown; readonly messages: readonly unknown[] }
  const adapters: readonly Readonly<{ name: string; project: (request: HarnessModelRequest) => ProviderProjection }>[] = [
    {
      name: 'OpenAI-compatible',
      project(request) {
        const projection = projectHarnessModelRequestToOpenAICompatible(request, { provider: 'openai', model: 'gpt-5.5' })
        return { instructions: projection.messages.filter(m => m.role === 'system').map(m => m.content).join('\n'), messages: projection.messages.filter(m => m.role !== 'system') }
      },
    },
    {
      name: 'OpenAI Codex',
      project(request) { const wire = createResponsesHarnessModelRequest({ provider: 'openai-codex', model: 'gpt-5.5' }, request); return { instructions: wire.instructions, messages: wire.input } },
    },
    {
      name: 'Anthropic',
      project(request) {
        const wire = createAnthropicHarnessModelRequest({ provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 4_096 }, request)
        return { instructions: Array.isArray(wire.system) ? wire.system.map(b => b.text).join('') : wire.system, messages: wire.messages }
      },
    },
    {
      name: 'xAI Responses',
      project(request) { const wire = createResponsesHarnessModelRequest({ provider: 'xai', model: 'grok-4.5' }, request); return { instructions: wire.instructions, messages: wire.input as readonly unknown[] } },
    },
    {
      name: 'OpenAI Responses',
      project(request) {
        const wire = createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-6-astra' }, request)
        const developer = wire.input.filter(item => 'role' in item && item.role === 'developer')
        return {
          instructions: wire.instructions ?? developer.flatMap(item => 'content' in item && Array.isArray(item.content) ? item.content.flatMap(part => 'text' in part ? [part.text] : []) : []).join(''),
          messages: wire.input.filter(item => !('role' in item) || item.role !== 'developer'),
        }
      },
    },
  ]

  describe.each(adapters)('$name checkpoint continuation projection', ({ project }) => {
    it('keeps external context and images fixed across tool continuations and reanchors a new user turn', async () => {
      const requests: ProviderProjection[] = []
      const image = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 }, detail: 'auto' as const }
      const core = createHarnessCore({
        compactor: null,
        model: {
          async *stream(request) {
            requests.push(project(request))
            if (requests.length <= 2) { yield { type: 'tool_call', call: { id: `read-${requests.length}`, name: 'read', arguments: {}, argumentsJson: '{}' } }; yield { type: 'done', finishReason: 'tool_calls' } }
            else { yield { type: 'text_delta', delta: 'Done.' }; yield { type: 'done' } }
          },
        },
        tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [textPart('Observed.'), image] }) }],
      })
      const events = []
      for await (const event of core.runTurn({
        sessionId: 'context-prefix', message: [textPart('Inspect twice.')], systemPrompt: SYSTEM,
        context: [{ id: 'project', content: [textPart('Current project context.'), image] }, { id: 'selection', content: [textPart('Selected reference.')] }],
      })) events.push(event)
      expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'turn_completed' })
      expect(requests).toHaveLength(3)
      for (let index = 1; index < requests.length; index++) {
        expect(requests[index]!.messages.slice(0, requests[index - 1]!.messages.length)).toEqual(requests[index - 1]!.messages)
        expect(requests[index]!.instructions).toEqual(requests[0]!.instructions)
      }
      for await (const event of core.runTurn({ sessionId: 'context-prefix', message: [textPart('Next task.')], context: [{ id: 'project', content: [textPart('Updated context.')] }] })) events.push(event)
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      expect(JSON.stringify(requests[3])).not.toContain('Current project context.')
      expect(JSON.stringify(requests[3]!.messages.at(-1))).toContain('Updated context.')
    })

    it('keeps summaries outside system instructions and later corrections after the quoted history', () => {
      const first = project(checkpointRequest([textPart(SUMMARY)]))
      const updated = project(checkpointRequest([textPart('A newer summary of the same work.')]))
      expect(first.instructions).toBe(SYSTEM)
      expect(updated.instructions).toBe(first.instructions)
      expect(first.messages).toHaveLength(2)
      expect(first.messages[0]).toMatchObject({ role: 'user' })
      expect(first.messages[1]).toMatchObject({ role: 'user' })
      const continuation = JSON.stringify(first.messages[0])
      expect(continuation).toContain('先前对话的模型摘要，供继续任务时参考')
      expect(continuation).toContain(SUMMARY)
      expect(continuation).not.toContain(CORRECTION)
      expect(JSON.stringify(first.messages[1])).toContain(CORRECTION)
    })

    it('preserves supported checkpoint images in conversation content', () => {
      const projection = project(checkpointRequest([
        textPart(SUMMARY),
        { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 }, detail: 'auto', width: 1, height: 1 },
      ]))
      expect(projection.instructions).toBe(SYSTEM)
      expect(projection.messages[0]).toMatchObject({ role: 'user' })
      expect(JSON.stringify(projection.messages[0])).toContain(ONE_PIXEL_PNG_BASE64)
    })
  })

  it.each([
    { enabled: true, effort: 'high', summary: 'auto' },
    { enabled: false, effort: 'none', summary: 'none' },
  ] satisfies HarnessReasoningOptions[])(
    'keeps DeepSeek wire request configuration and append-only history across manual checkpoints with reasoning enabled=$enabled',
    async (reasoning) => {
      const config = { provider: 'deepseek', model: 'deepseek-v4-flash', baseUrl: 'https://api.deepseek.com' }
      const captured: { request: HarnessModelRequest; wire: Record<string, unknown>; messages: unknown[] }[] = []
      let answers = 0, summaries = 0
      const model: HarnessModel = {
        async *stream(request) {
          const wire = normalizeOpenAICompatibleHarnessCompletionRequest(
            createOpenAICompatibleHarnessModelRequest(config, request),
            { providerConfig: config, sessionId: request.cacheHint.key },
          )
          if (!Array.isArray(wire.messages)) throw new Error('Expected wire messages.')
          captured.push({ request, wire, messages: wire.messages })
          yield {
            type: 'text_delta',
            delta: request.trailingUserInstruction === undefined
              ? `Answer ${++answers}.`
              : `Continuation summary ${++summaries}: retain task-7 and the publication restriction.`,
          }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
      const execute = vi.fn(async () => ({ status: 'completed' as const, content: [textPart('not requested')] }))
      const read: HarnessTool = {
        name: 'read', description: 'Read a file without modifying it.',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        execute,
      }
      const core = createHarnessCore({ model, tools: [read], compactor: createModelHarnessCompactor(model) })
      const sessionId = `deepseek-prefix-${reasoning.enabled}`
      const runTurn = async (message: string) => {
        const events = []
        for await (const event of core.runTurn({ sessionId, message: [textPart(message)], systemPrompt: SYSTEM, reasoning, automaticTokenCompaction: false })) events.push(event)
        expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      }

      await runTurn('Prepare the report without publishing it.')
      const firstCheckpoint = await core.compactSession({ sessionId, reasoning })
      expect(firstCheckpoint.status).toBe('compacted')
      await runTurn(CORRECTION)
      await runTurn('Continue checking task-7.')
      expect((await core.getSession(sessionId))?.contextCheckpoints).toEqual([firstCheckpoint.checkpoint])
      expect((await core.compactSession({ sessionId, reasoning })).status).toBe('compacted')

      expect(captured).toHaveLength(5)
      const [before, compact, continued, nextTurn, compactAgain] = captured
      const { messages: _firstMessages, ...configuration } = before!.wire
      expect(configuration.tools).toHaveLength(1)
      expect(configuration.thinking).toEqual({ type: reasoning.enabled ? 'enabled' : 'disabled' })
      expect(configuration.reasoning_effort).toBe(reasoning.enabled ? 'high' : undefined)
      for (const sample of captured) {
        const { messages: _messages, ...settings } = sample.wire
        expect(settings).toEqual(configuration)
        expect(sample.messages[0]).toEqual({ role: 'system', content: SYSTEM })
        expect(sample.request.cacheHint.key).toBe(before!.request.cacheHint.key)
      }
      expect(compact!.messages.slice(0, before!.messages.length)).toEqual(before!.messages)
      expect(nextTurn!.messages.slice(0, continued!.messages.length)).toEqual(continued!.messages)
      expect(compactAgain!.messages.slice(0, nextTurn!.messages.length)).toEqual(nextTurn!.messages)
      for (const sample of [compact!, compactAgain!]) {
        expect(sample.request.trailingUserInstruction).toEqual(expect.any(String))
        expect(sample.messages.at(-1)).toEqual({ role: 'user', content: sample.request.trailingUserInstruction })
      }
      for (const sample of [before!, continued!, nextTurn!]) {
        expect(sample.request.trailingUserInstruction).toBeUndefined()
        expect(JSON.stringify(sample.messages)).not.toContain(compact!.request.trailingUserInstruction)
      }
      expect(continued!.messages[1]).toEqual(nextTurn!.messages[1])
      expect(JSON.stringify(continued!.messages[1])).toContain('Continuation summary 1:')
      expect(JSON.stringify(compactAgain!.messages)).not.toContain('Prepare the report without publishing it.')
      expect(execute).not.toHaveBeenCalled()
    },
  )
})
