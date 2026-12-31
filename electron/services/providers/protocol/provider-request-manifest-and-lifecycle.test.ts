// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import type { HarnessModelEvent } from '@hongbaoshu/harness-core'
import { describe, expect, it, vi } from 'vitest'
import { ProviderStreamIdleTimeoutError } from '@shared/providers/provider-stream-idle-timeout'

import { classifyProviderHostedSearchUnsupported } from './provider-hosted-search-error'
import {
  isRetryableTransportConnectionError,
  readProviderRequestFailure,
  withProviderRequestFailure,
} from './provider-request-failure'
import { createProviderRequestLifecycle } from './provider-request-lifecycle'
import {
  buildProviderRequestManifest,
  createIncrementalProviderManifest,
  readProviderToolDeclaration,
  withWireImageDimensions,
} from './provider-request-manifest'
import {
  observeProjectedProviderRequestManifests,
  ProviderReceiveTiming,
  observeProviderFetch,
  observeProviderRequestManifests,
  providerTransportProgress,
  publishProviderRequestManifest,
} from './provider-request-manifest-observer'
import { createProviderStreamAttempt } from './provider-stream-attempt'
import { providerWireJsonSize } from './provider-wire-json'

describe('Provider request prompt estimate manifest', () => {
  it('records only one positive wire limit without recovering unrelated or ambiguous options', () => {
    const read = (wireRequest: object) => buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'fixture', messages: [], wireRequest,
    }).maxTokensSent
    for (const wire of [{ max_tokens: 10 }, { max_completion_tokens: 10 }, { max_output_tokens: 10 },
      { generation_config: { max_output_tokens: 10 } }, { generationConfig: { maxOutputTokens: 10 } }]) {
      expect(read(wire)).toBe(10)
    }
    for (const wire of [{ max_tokens: 0 }, { max_tokens: '10' }, { max_tokens: 10, max_output_tokens: 12 },
      { content: { max_tokens: 10 } }, { arbitrary_vendor_field: 10 }, { max_tokens: 1.5 }]) {
      expect(read(wire)).toBeUndefined()
    }
  })

  it('keeps final tool identity separate from the persisted manifest, request data and schemas', () => {
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-responses', operation: 'responses.create', messages: [],
      tools: [
        { type: 'function', name: 'media_read', parameters: { secret: 'omitted' } },
        { type: 'video_read', execution: 'client' },
        { type: 'custom', name: 'apply_patch' },
        { type: 'clock' },
      ],
    })
    expect(readProviderToolDeclaration(manifest)).toEqual({
      protocol: 'openai-responses',
      tools: [
        { name: 'media_read', type: 'function' },
        { name: 'video_read', type: 'video_read', logicalName: 'media_read' },
        { name: 'apply_patch', type: 'custom' },
        { name: 'clock', type: 'clock' },
      ],
    })
    expect(JSON.stringify(manifest)).not.toContain('media_read')
    const google = buildProviderRequestManifest({
      protocol: 'google-generate-content', operation: 'generateContent', messages: [],
      tools: [{ functionDeclarations: [{ name: 'read' }] }, { googleSearch: {} }],
    })
    expect(readProviderToolDeclaration(google)?.tools).toEqual([
      { name: 'read', type: 'function', logicalName: 'file_read' },
      { name: 'google_search', type: 'google_search', logicalName: 'web_search' },
    ])
  })

  it('counts Gemini text, compact tool schemas and server-retained input independently of the transmitted delta', () => {
    const first = { type: 'user_input', content: [{ type: 'text', text: '汉'.repeat(40) }] }
    const last = { type: 'user_input', content: [{ type: 'text', text: 'abcd' }] }
    const tools = [{ type: 'function', description: '正文'.repeat(40) }]
    const request = buildProviderRequestManifest({
      protocol: 'google-interactions', operation: 'interactions.create',
      model: 'google/gemini-4-hydrogen', system: '汉'.repeat(4), tools, messages: [last], continuationHistory: [first, last],
    })
    expect(request.promptTokenEstimate).toMatchObject({
      source: 'gemini_local_estimate', systemTokens: 1,
      messageTokens: 61, toolsTokens: Math.floor(JSON.stringify(tools[0]).length / 4),
    })
    expect(request.messageCount).toBe(1)
    expect(request.continuationHistory?.messageSignatures).toHaveLength(2)
  })

  it('counts Claude text on Vertex and excludes transport options and inline PDF base64', () => {
    const estimate = (size: number) => buildProviderRequestManifest({
      protocol: 'anthropic-messages', operation: 'messages.create',
      model: 'anthropic/claude-sonnet-4-6', wireRequest: { stream: true, max_tokens: size },
      messages: [{ role: 'user', content: [{ type: 'text', text: '中文😀' }, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(size) } }] }],
    }).promptTokenEstimate
    expect(estimate(4)).toMatchObject({ source: 'claude_local_estimate', messageTokens: 2001, promptTokens: 2001 })
    expect(estimate(400_000)).toEqual(estimate(4))
  })

  it('follows the Gemini CLI large text estimate and leaves opaque media outside complete coverage', () => {
    const manifest = buildProviderRequestManifest({
      protocol: 'google-interactions', operation: 'interactions.create',
      model: 'gemini-4-hydrogen', wireRequest: {},
      messages: [{ type: 'user_input', content: [{ type: 'text', text: '汉'.repeat(100_004) }, { type: 'audio', mime_type: 'audio/wav', data: 'A'.repeat(100_000) }] }],
    })
    expect(manifest.promptTokenEstimate).toMatchObject({ promptTokens: 25_001, coverage: 'provider_visible_components_only' })
  })

  it('resumes an identical verified image prefix while hashing changed placement and suffixes exactly', async () => {
    const image = Object.freeze({ mimeType: 'image/png', data: 'QUJD'.repeat(100_000) })
    const manifest = createIncrementalProviderManifest(node => node === image ? 'verified fixture' : undefined)
    for (const parts of [[image, null], [image, null], [null, image]]) {
      const input = {
        protocol: 'google-generate-content' as const, operation: 'test',
        messages: [{ role: 'user', parts }, { role: 'model', parts: [{ text: '中文' }] }],
      }
      expect(await manifest(input, new AbortController().signal)).toEqual(buildProviderRequestManifest(input))
    }
  })

  it('measures the exact wire bytes across escaped keys, control characters and unpaired surrogates', () => {
    const value = { '控制"\\\t': [null, undefined, 1e20, true, '\u0000\b\t\n\r\f\u001f', '😀\ud800漢\udc00', 'A'.repeat(20_000)], omit: undefined }
    expect(providerWireJsonSize(value, 'utf8')).toBe(Buffer.byteLength(JSON.stringify(value)))
    expect(providerWireJsonSize(value, 'utf16')).toBe(JSON.stringify(value).length)
  })

  it('streams the original JSON hashes and UTF-16 lengths for a multi-image wire array larger than one V8 string', () => {
    const image = 'A'.repeat(4 * 1024 * 1024)
    const message = { role: 'user', content: [{ type: 'text', text: '读图 😀\n"\\' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }] }
    const item = JSON.stringify(message)
    const messages = Array.from({ length: 138 }, () => message)
    const aggregate = createHash('sha256').update('[')
    messages.forEach((_, index) => { if (index) aggregate.update(','); aggregate.update(item) })
    const manifest = buildProviderRequestManifest({ protocol: 'openai-compatible', operation: 'test', messages })
    expect(manifest.messagesHash).toBe(`sha256:${aggregate.update(']').digest('hex')}`)
    expect(manifest.serializedMessageChars).toBe((item.length + 1) * messages.length + 1)
    const expected = `sha256:${createHash('sha256').update(item).digest('hex')}`
    expect(manifest.messageSignatures.every(({ hash }) => hash === expected)).toBe(true)
  })

  it('excludes Chat Completions messages from the wire options hash', () => {
    const body = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'PRIVATE CONTEXT' }], tools: [], thinking: { type: 'enabled' }, stream: true }
    const manifestFor = (wireRequest: typeof body) => buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'chat.completions.create', messages: wireRequest.messages, wireRequest,
    })
    const first = manifestFor(body)
    const appended = manifestFor({ ...body, messages: [...body.messages, { role: 'assistant', content: 'PRIVATE REPLY' }] })
    expect(appended.messagesHash).not.toBe(first.messagesHash)
    expect(appended.wireOptionsHash).toBe(first.wireOptionsHash)
    expect(manifestFor({ ...body, stream: false }).wireOptionsHash).not.toBe(first.wireOptionsHash)
    expect(JSON.stringify(first)).not.toContain('PRIVATE')
  })

  it('hashes the actual wire cache key and remaining options without retaining their values', () => {
    const body = {
      model: 'fixture-model', input: [{ role: 'user', content: 'PRIVATE INPUT' }],
      instructions: 'PRIVATE INSTRUCTIONS', tools: [{ name: 'private_tool' }],
      prompt_cache_key: 'PRIVATE CACHE KEY', store: false, stream: true,
      reasoning: { effort: 'high' }, metadata: { private_option: 'PRIVATE OPTION' },
    }
    const manifestFor = (wireRequest: unknown) => buildProviderRequestManifest({
      protocol: 'openai-responses', operation: 'responses.create', messages: body.input,
      system: body.instructions, tools: body.tools, wireRequest,
    })
    const first = manifestFor(body)
    const changedContent = manifestFor({ ...body, input: [], instructions: 'changed', tools: [] })
    const changedKey = manifestFor({ ...body, prompt_cache_key: 'OTHER PRIVATE CACHE KEY' })
    const changedOptions = manifestFor({ ...body, reasoning: { effort: 'low' } })

    expect(first.systemHash).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(first.toolsHash).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(first.promptCacheKeyHash).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(first.wireOptionsHash).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(changedContent.promptCacheKeyHash).toBe(first.promptCacheKeyHash)
    expect(changedContent.wireOptionsHash).toBe(first.wireOptionsHash)
    expect(changedKey.promptCacheKeyHash).not.toBe(first.promptCacheKeyHash)
    expect(changedKey.wireOptionsHash).toBe(first.wireOptionsHash)
    expect(changedOptions.promptCacheKeyHash).toBe(first.promptCacheKeyHash)
    expect(changedOptions.wireOptionsHash).not.toBe(first.wireOptionsHash)
    const longLived = manifestFor({ ...body, prompt_cache_options: { ttl: '12h' } })
    expect(longLived.wireOptionsHash).not.toBe(first.wireOptionsHash)
    const comparison = { comparison_response_id: 'resp_private' }
    const compared = manifestFor({ ...body, prompt_cache_options: comparison })
    expect(compared.wireOptionsHash).toBe(first.wireOptionsHash)
    expect(compared.wireOptionHashes).toEqual(first.wireOptionHashes)
    expect(manifestFor({ ...body, prompt_cache_options: { ttl: '12h', ...comparison } }).wireOptionsHash)
      .toBe(longLived.wireOptionsHash)
    expect(comparison.comparison_response_id).toBe('resp_private')
    expect(longLived.messagesHash).toBe(first.messagesHash)
    expect(JSON.stringify(first)).not.toContain('PRIVATE')
    expect(JSON.stringify(first)).not.toContain('private_option')
    expect(body.prompt_cache_key).toBe('PRIVATE CACHE KEY')
    expect(body.input).toHaveLength(1)
  })

  it('distinguishes an observed absent cache key from an unobserved wire request', () => {
    const manifestFor = (wireRequest?: unknown) => buildProviderRequestManifest({
      protocol: 'openai-responses', operation: 'responses.create', messages: [], wireRequest,
    })
    const unobserved = manifestFor()
    const absent = manifestFor({ model: 'fixture-model' })
    const omittedByJson = manifestFor({ model: 'fixture-model', prompt_cache_key: undefined })
    const present = manifestFor({ model: 'fixture-model', prompt_cache_key: 'undefined' })
    expect(unobserved).not.toHaveProperty('promptCacheKeyHash')
    expect(unobserved).not.toHaveProperty('wireOptionsHash')
    expect(absent.promptCacheKeyHash).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(omittedByJson.promptCacheKeyHash).toBe(absent.promptCacheKeyHash)
    expect(present.promptCacheKeyHash).not.toBe(absent.promptCacheKeyHash)
    expect(present.wireOptionsHash).toBe(absent.wireOptionsHash)
  })

  it('separates hosted definitions and native history from historical Host function calls', () => {
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-responses', operation: 'responses.create',
      messages: [
        { type: 'web_search_call', id: 'web-1', status: 'completed' },
        { type: 'function_call', call_id: 'read-1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'read-1', output: '{}' },
      ],
      tools: [{ type: 'web_search', search_context_size: 'high' }, { type: 'function', name: 'read' }],
    })
    expect(manifest).toMatchObject({ toolCallCount: 1, hostedItemCount: 1, declaredHostedToolCount: 1 })
    const other = buildProviderRequestManifest({
      protocol: 'openai-responses', operation: 'responses.create', messages: [],
      tools: [{ type: 'web_search', search_context_size: 'low' }, { type: 'function', name: 'read' }],
    })
    expect(manifest.toolsHash).not.toBe(other.toolsHash)
    expect(manifest.promptTokenEstimate.toolsTokens).toBeGreaterThan(0)
  })

  it('counts compatible hosted search independently and recognizes mixed-case image data URLs', () => {
    const imageTokenEstimator = vi.fn(() => ({ tokens: 100, source: 'provider_client_estimate' as const, confidence: 'heuristic' as const }))
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'chat.completions.create', imageTokenEstimator,
      messages: [
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'DATA:IMAGE/PNG;BASE64,AAAA' } }] },
        { role: 'assistant', server_tool_calls: [{ calls: [{}, {}] }] },
      ],
      tools: [{ type: 'deepseek_web_search' }],
    })
    expect(manifest).toMatchObject({ hostedItemCount: 2, declaredHostedToolCount: 1 })
    expect(imageTokenEstimator).toHaveBeenCalled()
  })

  it('uses the Codex UTF-8 bytes/4 fallback for exact wire components', () => {
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'test',
      messages: [{ role: 'user', content: '汉'.repeat(4_000) }],
    })
    expect(manifest.promptTokenEstimate).toMatchObject({
      kind: 'estimate', source: 'utf8_approximation', provenance: 'utf8_bytes_per_token_v1_images',
      coverage: 'provider_visible_components_only',
      providerManagedOverheadTokens: { kind: 'unavailable', reason: 'provider_internal_serialization_and_wrapping_not_observable' },
      systemTokens: 0, toolsTokens: 0,
    })
    expect(manifest.promptTokenEstimate.messageTokens).toBeGreaterThanOrEqual(3_000)
    expect(manifest.promptTokenEstimate.messageTokens).toBeLessThan(4_000)
  })

  it('accounts for system, messages, and tools exactly once', () => {
    const userMessage = { role: 'user', content: 'Inspect the repository.' }
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'test',
      messages: [{ role: 'system', content: '系统指令'.repeat(100) }, userMessage],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    })
    const userOnly = buildProviderRequestManifest({ protocol: 'openai-compatible', operation: 'test', messages: [userMessage] })
    const estimate = manifest.promptTokenEstimate
    expect(estimate.systemTokens).toBeGreaterThan(0)
    expect(estimate.messageTokens).toBe(userOnly.promptTokenEstimate.messageTokens)
    expect(estimate.toolsTokens).toBeGreaterThan(0)
    expect(estimate.promptTokens).toBe(estimate.systemTokens + estimate.messageTokens + estimate.toolsTokens)
  })

  it('counts protocol-level instructions separately from conversation messages', () => {
    const manifest = buildProviderRequestManifest({
      protocol: 'anthropic-messages', operation: 'test',
      system: '你是一个审计助手。', messages: [{ role: 'user', content: '检查。' }],
      tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
    })
    expect(manifest.promptTokenEstimate.systemTokens).toBeGreaterThan(0)
    expect(manifest.promptTokenEstimate.messageTokens).toBeGreaterThan(0)
    expect(manifest.promptTokenEstimate.toolsTokens).toBeGreaterThan(0)
  })

  it('attributes embedded developer changes to the system prefix without retaining instructions', () => {
    const manifestFor = (instructions: string, question: string) => buildProviderRequestManifest({
      protocol: 'openai-responses', operation: 'responses.create',
      messages: [
        { role: 'developer', content: [{ type: 'input_text', text: instructions, prompt_cache_breakpoint: { mode: 'explicit' } }] },
        { role: 'user', content: question },
      ],
    })
    const first = manifestFor('Preserve the original files.', 'Inspect the code.')
    const nextSession = manifestFor('Preserve the original files.', 'Inspect the document.')
    const changedInstructions = manifestFor('Use the updated workspace policy.', 'Inspect the code.')

    expect(nextSession.systemHash).toBe(first.systemHash)
    expect(nextSession.messagesHash).not.toBe(first.messagesHash)
    expect(changedInstructions.systemHash).not.toBe(first.systemHash)
    expect(first.promptTokenEstimate.systemTokens).toBeGreaterThan(0)
    expect(JSON.stringify(first)).not.toContain('Preserve the original files.')
  })

  it('prefers full-request count overrides (Codex or Provider preflight) while retaining local component diagnostics', () => {
    const codex = buildProviderRequestManifest({
      protocol: 'openai-responses', operation: 'responses.create', messages: [{ role: 'user', content: 'hello' }],
      promptTokenCount: { source: 'utf8_approximation', promptTokens: 123, provenance: 'utf8_bytes_per_token_v1_images' },
    })
    expect(codex.promptTokenEstimate).toMatchObject({
      source: 'utf8_approximation', promptTokens: 123, provenance: 'utf8_bytes_per_token_v1_images', coverage: 'full_provider_visible_request',
    })
    expect(codex.promptTokenEstimate.messageTokens).toBeGreaterThan(0)

    const preflight = buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'chat.completions.create', messages: [{ role: 'user', content: 'hello' }],
      promptTokenCount: { source: 'provider_count_api', promptTokens: 456, provenance: 'gemini_count_tokens_v1' },
    })
    expect(preflight.promptTokenEstimate).toMatchObject({
      source: 'provider_count_api', promptTokens: 456, provenance: 'gemini_count_tokens_v1', coverage: 'full_provider_visible_request',
    })
    expect(preflight.promptTokenEstimate.messageTokens).toBeGreaterThan(0)
  })

  it('accounts for native audio duration without counting embedded WAV as text', () => {
    const manifest = (data: string) => buildProviderRequestManifest({
      model: 'gpt-6.3-astra', protocol: 'openai-responses', operation: 'responses.create', audioSeconds: 10,
      messages: [
        { role: 'user', content: [{ type: 'input_audio', audio_url: 'data:audio/wav;base64,' + data }] },
        { type: 'video_read_call_output', output: { audio: { audio_url: 'data:audio/wav;base64,' + data } } },
      ],
    })
    const tokens = manifest('AA==').promptTokenEstimate.messageTokens
    expect(tokens).toBeGreaterThanOrEqual(100)
    expect(manifest('A'.repeat(400_000)).promptTokenEstimate.messageTokens).toBe(tokens)
  })

  it('prices image inputs as visual tokens instead of base64 text while hashing exact bytes', () => {
    const manifestFor = (data: string) => buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'test',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } }] }],
    })
    const small = manifestFor('AAAA')
    const large = manifestFor('A'.repeat(400_000))

    expect(large.serializedMessageChars).toBeGreaterThan(400_000)
    expect(large.promptTokenEstimate.messageTokens).toBe(small.promptTokenEstimate.messageTokens)
    expect(large.promptTokenEstimate.messageTokens).toBeLessThan(2_000)
    expect(large.promptTokenEstimate).toMatchObject({
      provenance: 'utf8_bytes_per_token_v1_generic_image_fallback',
      imageTokenEvidence: [{ source: 'generic_fallback', confidence: 'heuristic' }],
    })
    expect(large.messagesHash).not.toBe(small.messagesHash)
  })

  it('delegates image pricing to a Provider/model-aware policy without counting base64', () => {
    const imageTokenEstimator = vi.fn(() => ({ tokens: 384, source: 'provider_documented_rule' as const, confidence: 'upper_bound' as const }))
    const manifestFor = (data: string) => buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'test', imageTokenEstimator,
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${data}`, detail: 'low' } }] }],
    })
    const small = manifestFor('AAAA')
    const large = manifestFor('A'.repeat(400_000))

    expect(imageTokenEstimator).toHaveBeenCalledWith({ detail: 'low' })
    expect(large.promptTokenEstimate.messageTokens).toBe(small.promptTokenEstimate.messageTokens)
    expect(large.promptTokenEstimate.provenance).toBe('utf8_bytes_per_token_v1_provider_documented_image_rule')
    expect(large.promptTokenEstimate.imageTokenEvidence).toEqual([{ source: 'provider_documented_rule', confidence: 'upper_bound' }])
    expect(large.promptTokenEstimate.messageTokens).toBeLessThan(600)
  })

  it('recovers missing dimensions from cloned image blocks without passing through the payload', () => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const image_url = 'data:image/png;base64,' + data
    const prepared = withWireImageDimensions({ type: 'input_image', image_url, detail: 'original' }, { width: 1600, height: 896 })
    const imageTokenEstimator = vi.fn(() => ({ tokens: 2, source: 'provider_documented_rule' as const, confidence: 'upper_bound' as const }))
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-responses', operation: 'responses.create', imageTokenEstimator,
      messages: [{ role: 'user', content: [prepared, { ...prepared }] }],
    })
    expect(imageTokenEstimator).toHaveBeenNthCalledWith(1, { detail: 'original', width: 1600, height: 896 })
    expect(imageTokenEstimator).toHaveBeenNthCalledWith(2, { detail: 'original', width: 1, height: 1 })
    expect(JSON.stringify(manifest)).not.toContain(data)
    expect(prepared).toEqual({ type: 'input_image', image_url, detail: 'original' })
  })

  it('preserves Responses input_image detail for Provider/model-aware pricing', () => {
    const imageTokenEstimator = vi.fn(() => ({ tokens: 308, source: 'provider_documented_rule' as const, confidence: 'upper_bound' as const }))
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-responses', operation: 'responses.create', imageTokenEstimator,
      messages: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'low' }] }],
    })
    expect(imageTokenEstimator).toHaveBeenCalledWith({ detail: 'low' })
    expect(manifest.promptTokenEstimate.messageTokens).toBeGreaterThan(308)
    expect(manifest.promptTokenEstimate.messageTokens).toBeLessThan(400)
  })

  it('prices a remote image_url as image input while retaining its URL text', () => {
    const imageTokenEstimator = vi.fn(() => ({ tokens: 1_120, source: 'provider_documented_rule' as const, confidence: 'approximate' as const }))
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'test', imageTokenEstimator,
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://images.example.test/photo.png', detail: 'high' } }] }],
    })
    expect(imageTokenEstimator).toHaveBeenCalledWith({ detail: 'high' })
    expect(manifest.promptTokenEstimate.messageTokens).toBeGreaterThan(1_120)
    expect(manifest.promptTokenEstimate.messageTokens).toBeLessThan(1_200)
  })

  it('tracks google-generate-content functionCalls, googleSearch tools, and redacts inlineData images', () => {
    const manifest = buildProviderRequestManifest({
      protocol: 'google-generate-content', operation: 'models.streamGenerateContent',
      system: { parts: [{ text: 'System prompt.' }] },
      messages: [
        { role: 'user', parts: [{ text: 'Inspect' }, { inlineData: { mimeType: 'image/png', data: 'SECRET_BASE64_DATA' } }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.ts' } }, thoughtSignature: 'sig' }] },
      ],
      tools: [{ functionDeclarations: [{ name: 'read_file', parametersJsonSchema: { type: 'object' } }] }, { googleSearch: {} }],
      wireRequest: { contents: [], generationConfig: { temperature: 1 } },
    })
    expect(manifest.protocol).toBe('google-generate-content')
    expect(manifest.toolCallCount).toBe(1)
    expect(manifest.declaredHostedToolCount).toBe(1)
    expect(JSON.stringify(manifest)).not.toContain('SECRET_BASE64_DATA')
  })
})

describe('Provider request manifest observer', () => {
  it('isolates a late connection across credentials even with unchanged prefix ownership', () => {
    const hint = {}
    const progress = vi.fn()
    const stop = observeProviderRequestManifests(hint, () => {}, progress)
    const releaseA = observeProjectedProviderRequestManifests(hint, hint)
    const first = providerTransportProgress(hint)!
    first('sent')
    releaseA?.()
    const releaseB = observeProjectedProviderRequestManifests(hint, hint)
    const second = providerTransportProgress(hint)!
    second('sent')
    first('connected')
    second('connected')
    releaseB?.()
    stop()
    second('connected')
    expect(progress.mock.calls.flat()).toEqual(['sent', 'sent', 'connected'])
    expect(providerTransportProgress(hint)).toBeUndefined()
  })

  it('ignores superseded or aborted fetch acknowledgements', async () => {
    const progress = vi.fn()
    const send = observeProviderFetch(async () => new Response(), progress)
    const first = send('https://fixture.invalid/')
    const cancel = new AbortController()
    const second = send(new Request('https://fixture.invalid/', { signal: cancel.signal }))
    cancel.abort()
    await Promise.all([first, second])
    expect(progress.mock.calls.flat()).toEqual(['sent', 'sent'])
  })

  it('passes downstream cancellation through to the original response body', async () => {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }))
    const send = observeProviderFetch(async () => response, vi.fn())
    const observed = await send('https://fixture.invalid/')
    await observed.body!.cancel('stop')
    expect(cancel).toHaveBeenCalledWith('stop')
  })

  it('is identity-scoped, disposable, and fail-open', () => {
    const key = Object.freeze({ key: 'turn' })
    const otherKey = Object.freeze({ key: 'other' })
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-compatible', operation: 'test', messages: [{ role: 'user', content: 'hello' }],
    })
    const observe = vi.fn()
    const dispose = observeProviderRequestManifests(key, observe)

    expect(publishProviderRequestManifest(otherKey, manifest)).toBe(false)
    expect(publishProviderRequestManifest(key, manifest)).toBe(true)
    expect(observe).toHaveBeenCalledWith(manifest)
    dispose()
    expect(publishProviderRequestManifest(key, manifest)).toBe(false)

    observeProviderRequestManifests(key, () => { throw new Error('diagnostic observer failed') })
    expect(publishProviderRequestManifest(key, manifest)).toBe(false)
  })
})

describe('sampling request progress', () => {
  const owner = { requestId: 't:request:3:2', modelTurn: 3, attempt: 2 }
  function setup() {
    const controller = new AbortController()
    const emit = vi.fn()
    const lifecycle = createProviderRequestLifecycle({ requestId: owner.requestId, signal: controller.signal }, owner, emit)!
    return { controller, lifecycle, emit }
  }

  it('times nonempty body chunks per send, independently of headers, output and local cleanup', async () => {
    const timing = vi.fn()
    const emit = vi.fn()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    const lifecycle = createProviderRequestLifecycle({ requestId: owner.requestId, signal: new AbortController().signal }, owner, emit, timing)!
    try {
      lifecycle.manifest('google-interactions')
      const input = new TransformStream<Uint8Array, Uint8Array>()
      const send = observeProviderFetch(async () => new Response(input.readable, { headers: { 'x-test': 'yes' } }), lifecycle.transport)
      const response = await send('https://fixture.invalid/')
      expect(response.headers.get('x-test')).toBe('yes')
      const reader = response.body!.getReader()
      const writer = input.writable.getWriter()
      for (const [at, bytes] of [[110, []], [155, [1, 2]], [200, [3]]] as const) {
        clock.mockReturnValue(at)
        const next = reader.read()
        await writer.write(Uint8Array.from(bytes))
        expect((await next).value).toEqual(Uint8Array.from(bytes))
      }
      await writer.close()
      expect((await reader.read()).done).toBe(true)
      clock.mockReturnValue(300)
      lifecycle.manifest('openai-responses')
      lifecycle.transport('sent')
      clock.mockReturnValue(318)
      const socket = new ProviderReceiveTiming('websocket')
      socket.receive()
      lifecycle.transport('connected', socket)
      socket.socket = { steerBytes: 5137, steerState: 'accepted', closeCode: 1006 }
      clock.mockReturnValue(500)
      lifecycle.transport('sent')
      lifecycle.close()
      expect(timing.mock.calls.flat()).toEqual([
        { modelTurn: 3, attempt: 2, wire: 1, protocol: 'google-interactions', transport: 'http', firstChunkMs: 55, streamMs: 45,
          requestToSendMs: 0, localPrepMs: 0, afterStreamMs: 100 },
        { modelTurn: 3, attempt: 2, wire: 2, protocol: 'openai-responses', transport: 'websocket', firstChunkMs: 18, streamMs: 0,
          afterStreamMs: 182, steerBytes: 5137, steerState: 'accepted', closeCode: 1006 },
      ])
      expect(emit.mock.calls.map(([step]) => step.status)).toEqual(['sent', 'connected', 'sent', 'connected', 'sent', 'cancelled'])
    } finally { clock.mockRestore() }
  })

  it('tracks sends per transport and settles only on clean exhaustion after done', () => {
    const { lifecycle, emit } = setup()
    lifecycle.transport('connected')
    lifecycle.transport('sent')
    lifecycle.transport('sent')
    lifecycle.transport('connected')
    lifecycle.transport('connected')
    lifecycle.observe({ type: 'metadata', metadata: {}, replaySafe: true })
    lifecycle.observe({ type: 'text_delta', delta: '' })
    lifecycle.observe({ type: 'text_delta', delta: 'hello' })
    lifecycle.observe({ type: 'text_delta', delta: ' world' })
    lifecycle.transport('connected')
    lifecycle.observe({ type: 'done', finishReason: 'stop' })
    expect(emit).toHaveBeenCalledTimes(4)
    lifecycle.ended()
    lifecycle.close()
    lifecycle.transport('sent')
    expect(emit.mock.calls.map(([step]) => [step.status, step.wire])).toEqual([
      ['sent', 1], ['sent', 2], ['connected', 2], ['responding', 2], ['completed', 2],
    ])
  })

  it('closes once on cancellation, with no late connection or success', () => {
    const { lifecycle, controller, emit } = setup()
    lifecycle.transport('sent')
    controller.abort()
    lifecycle.transport('connected')
    lifecycle.failed(controller.signal.reason)
    lifecycle.ended()
    lifecycle.close()
    expect(emit.mock.calls.map(([step]) => step.status)).toEqual(['sent', 'cancelled'])
  })

  it('rejects stale owners, isolates a failing observer and never treats a missing terminal as success', () => {
    const { lifecycle, controller, emit } = setup()
    expect(createProviderRequestLifecycle({ requestId: 'old', signal: controller.signal }, owner, emit)).toBeUndefined()
    emit.mockImplementationOnce(() => { throw new Error('renderer gone') })
    lifecycle.transport('sent')
    lifecycle.ended()
    lifecycle.close()
    expect(emit.mock.calls.map(([step]) => step.status)).toEqual(['sent', 'failed'])
  })
})

describe('shared streaming lifecycle', () => {
  function pending(timeoutMs?: number) {
    const parent = new AbortController()
    const unregister = vi.fn(), close = vi.fn(async () => ({ done: true as const, value: undefined }))
    const attempt = createProviderStreamAttempt({ sessionId: 'local', signal: parent.signal }, () => unregister, timeoutMs)
    const stream = attempt.watch({ [Symbol.asyncIterator]() {
      return { next: () => new Promise<IteratorResult<string>>(() => {}), return: close }
    } })
    return { attempt, parent, stream, unregister, close }
  }

  it('retains the 429 and Retry-After after remote activity without modifying the source', () => {
    const { attempt } = pending()
    try {
      const source = withProviderRequestFailure({ type: 'error', message: 'busy', retryable: true }, { status: 429, headers: { 'retry-after': '12' } })
      const facts = { status: 429, kind: 'rate_limit', retryAfterMs: 12_000 }
      expect(source).toMatchObject({ type: 'error', retryable: true })
      const event = attempt.failure(source, true)
      expect(event).toEqual({ ...source, retryable: false, retryAfterMs: 12_000 })
      expect(readProviderRequestFailure(event)).toEqual({ ...facts, activityObserved: true })
      expect(readProviderRequestFailure(source)).toEqual(facts)
    } finally { attempt.dispose() }
  })

  it('cancels a blocked reader even when the provider ignores its signal', async () => {
    const { attempt, parent, stream, unregister, close } = pending()
    const next = stream.next()
    parent.abort(new Error('cancelled'))
    await expect(next).rejects.toThrow('cancelled')
    expect(attempt.cancelled(parent.signal.reason)).toBe(true)
    expect(attempt.timedOut).toBe(false)
    attempt.dispose()
    attempt.dispose()
    expect(unregister).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('distinguishes idle expiry from cancellation and protects prior remote activity', async () => {
    const { attempt, stream, close } = pending(5)
    try {
      await expect(stream.next()).rejects.toBeInstanceOf(ProviderStreamIdleTimeoutError)
      expect(attempt.timedOut).toBe(true)
      expect(attempt.cancelled(new ProviderStreamIdleTimeoutError())).toBe(false)
      expect(close).toHaveBeenCalledTimes(1)
      const failure = { type: 'error', code: 'connection', retryable: true, message: 'lost' } as const
      expect(attempt.failure(failure, false)).toBe(failure)
      expect(attempt.failure(failure, true)).toEqual({ ...failure, retryable: false })
    } finally { attempt.dispose() }
  })
})

describe('provider-request-failure Anthropic SDK unwrapping & headers', () => {
  function errorEvent(retryable = true): Extract<HarnessModelEvent, { type: 'error' }> {
    return { type: 'error', code: 'anthropic_request_failed', message: 'Upstream failed.', retryable }
  }

  it('classifies Anthropic billing_error (HTTP 400 and 402) as non-retryable billing', () => {
    for (const status of [400, 402] as const) {
      const err = Anthropic.APIError.generate(
        status,
        { type: 'error', error: { type: 'billing_error', message: 'Your credit balance is too low to access the Anthropic API.' }, request_id: 'req_billing' },
        undefined, new Headers(),
      )
      const decorated = withProviderRequestFailure(errorEvent(true), err)
      expect(decorated.retryable).toBe(false)
      expect(readProviderRequestFailure(decorated)).toMatchObject({ status, kind: 'billing' })
    }
  })

  it.each([
    { status: 429, errorType: 'rate_limit_error', errorCode: 'enforced_spend_limit_reached' },
    { status: 429, errorType: 'rate_limit_error', errorCode: 'contract_spend_limit_reached' },
    { status: 402, errorType: 'billing_error', errorCode: 'linked_organization_spend_limit_reached' },
  ] as const)('classifies spend-limit $errorCode as non-retryable billing', ({ status, errorType, errorCode }) => {
    const err = Anthropic.APIError.generate(
      status,
      { type: 'error', error: { type: errorType, message: 'Spend limit reached.', details: { error_code: errorCode } }, request_id: 'req_spend' },
      undefined, new Headers(),
    )
    const decorated = withProviderRequestFailure(errorEvent(true), err)
    expect(decorated.retryable).toBe(false)
    expect(readProviderRequestFailure(decorated)).toMatchObject({ status, kind: 'billing' })
  })

  it('extracts structured imageLimits from Anthropic ImageDimensionsTooLargeError', () => {
    const err = Anthropic.APIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: 'One or more images exceed maximum dimensions.', details: { error_code: 'image_dimensions_too_large', max_side_length_pixels: 2000, paths: ['messages.0.content.0'] } }, request_id: 'req_img_dims' },
      undefined, new Headers(),
    )
    const decorated = withProviderRequestFailure(errorEvent(false), err)
    expect(readProviderRequestFailure(decorated)).toMatchObject({ status: 400, kind: 'request', imageLimits: { maxWidth: 2000, maxHeight: 2000 } })
  })

  it('unwraps double-nested error.error.message for image byte and request-body limits', () => {
    const imageByteErr = Anthropic.APIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: 'messages.0.content.0.image.source.base64: image exceeds 5 MiB maximum' }, request_id: 'req_img_bytes' },
      undefined, new Headers(),
    )
    expect(readProviderRequestFailure(withProviderRequestFailure(errorEvent(false), imageByteErr))).toMatchObject({ status: 400, imageLimits: { maxBase64Bytes: 5 * 1024 * 1024 } })

    const payloadErr = Anthropic.APIError.generate(
      413,
      { type: 'error', error: { type: 'request_too_large', message: 'Request body exceeds 32 MB maximum' }, request_id: 'req_payload' },
      undefined, new Headers(),
    )
    expect(readProviderRequestFailure(withProviderRequestFailure(errorEvent(false), payloadErr))).toMatchObject({ status: 413, requestMaxBytes: 32_000_000 })
  })

  it('keeps a statusless disconnect non-retryable once the remote action started', () => {
    const failure = withProviderRequestFailure(errorEvent(), { activityObserved: true, code: 'ECONNRESET' })
    expect(failure).toEqual(errorEvent(false))
    expect(readProviderRequestFailure(failure)).toBeUndefined()
  })

  it('honors retry-after-ms and frame advice over retry-after and falls back when retry-after-ms is invalid', () => {
    const withMs = withProviderRequestFailure(
      errorEvent(true),
      Anthropic.APIError.generate(429, { type: 'error', error: { type: 'rate_limit_error', message: 'Slow down.' }, request_id: 'req_rl_1' }, undefined, new Headers({ 'retry-after-ms': '1750', 'retry-after': '10' })),
    )
    expect(withMs.retryAfterMs).toBe(1750)
    expect(readProviderRequestFailure(withMs)?.retryAfterMs).toBe(1750)

    const negativeMs = withProviderRequestFailure(errorEvent(), { status: 429, headers: { 'Retry-After-Ms': '-1', 'Retry-After': '12' } })
    expect(negativeMs.retryAfterMs).toBe(12_000)

    const invalidMs = withProviderRequestFailure(errorEvent(true), { status: 429, headers: { 'retry-after-ms': 'not-a-number', 'retry-after': '3' } })
    expect(invalidMs.retryAfterMs).toBe(3000)
    expect(readProviderRequestFailure(invalidMs)?.retryAfterMs).toBe(3000)

    const frame = withProviderRequestFailure(errorEvent(), { status: 429, error: { retry_after_ms: 2500 } })
    expect(frame.retryAfterMs).toBe(2500)
    expect(readProviderRequestFailure(frame)?.retryAfterMs).toBe(2500)
  })

  it('classifies HTTP 400 credit balance exhaustion as non-retryable billing', () => {
    const err = Anthropic.APIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.' }, request_id: 'req_credit_400' },
      undefined, new Headers(),
    )
    const decorated = withProviderRequestFailure(errorEvent(true), err)
    expect(decorated.retryable).toBe(false)
    expect(readProviderRequestFailure(decorated)).toMatchObject({ status: 400, kind: 'billing' })
  })

  it('recognizes Chromium net.fetch offline, DNS, and transient transport errors', () => {
    for (const message of ['net::ERR_INTERNET_DISCONNECTED', 'net::ERR_NAME_NOT_RESOLVED', 'net::ERR_ADDRESS_UNREACHABLE']) {
      const err = new TypeError(message)
      expect(withProviderRequestFailure(errorEvent(false), err)).toMatchObject({ type: 'error', retryable: true, failure: { kind: 'network_unreachable' } })
      expect(isRetryableTransportConnectionError(err)).toBe(true)
    }
    for (const message of ['net::ERR_EMPTY_RESPONSE', 'net::ERR_PROXY_CONNECTION_FAILED', 'net::ERR_TUNNEL_CONNECTION_FAILED', 'net::ERR_HTTP2_SERVER_REFUSED_STREAM']) {
      expect(isRetryableTransportConnectionError(new TypeError(message))).toBe(true)
    }
  })
})

describe('hosted search pre-execution capability rejection', () => {
  it.each([
    { status: 400, error: { code: 'unsupported_tool', message: 'Tool web_search is not supported with this model.' } },
    { status: 422, body: { error: { message: 'This model does not support web_search_20250305' } } },
    { status: 400, message: 'Web search is not available for this model' },
    { status: 400, error: { code: 'web_search_not_supported' } },
    { status: 400, error: { message: 'Google Search tool is not supported with this model.' } },
    { status: 422, body: { error: { message: 'This model does not support search_grounding' } } },
    { status: 400, error: { message: 'Tool use with function calling is unsupported' } },
    { status: 400, error: { message: 'Built-in tools ({google_search}) and Function Calling cannot be combined.' } },
    { status: 400, error: { message: 'Invalid JSON payload received. Unknown name "includeServerSideToolInvocations" at \'tool_config\': Cannot find field.' } },
    { status: 400, error: { type: 'error', error: { type: 'invalid_request_error', code: 'web_search_not_supported', message: 'Not available.' } } },
    Anthropic.APIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: 'Tool web_search_20250305 is not supported with this model.' }, request_id: 'req_ws' },
      undefined, new Headers(),
    ),
  ])('recognizes explicit capability evidence %j', (error) => {
    expect(classifyProviderHostedSearchUnsupported(error)).toBe(true)
  })

  it.each([
    { status: 401, message: 'web_search is not supported' },
    { status: 403, message: 'web_search is not supported for your organization' },
    { status: 429, message: 'web_search is not supported' },
    { status: 500, message: 'web_search is not supported' },
    { status: 400, message: 'Invalid API key for web_search' },
    { status: 400, message: 'web_search is disabled for your organization' },
    { status: 400, message: 'web_search tool is currently unavailable' },
    { status: 400, message: 'web_search is supported, but temperature is unsupported' },
    { status: 400, message: 'web_search is supported. Temperature is unsupported.' },
    { status: 400, message: 'web_search is supported but temperature is unsupported' },
    { status: 400, message: 'The web_search request has an unsupported parameter temperature' },
    { status: 400, error: { code: 'unsupported_value', param: 'temperature', message: 'Temperature is not supported.' } },
    { status: 400, error: { type: 'error', error: { code: 'unsupported_value', param: 'temperature', message: 'Tool web_search is not supported.' } } },
    { error: { code: 'web_search_not_supported' } },
    new Error('web_search unsupported'),
    null,
  ])('does not reinterpret auth, transient, other parameter or unknown failures %j', (error) => {
    expect(classifyProviderHostedSearchUnsupported(error)).toBe(false)
  })
})
