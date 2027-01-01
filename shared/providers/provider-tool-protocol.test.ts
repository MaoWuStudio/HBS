// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import {
  assertProviderToolTransactions,
  ProviderToolTransactionError,
} from './provider-tool-transaction-preflight'
import {
  resolveProviderHostedToolCandidate,
  resolveProviderHostedToolProtocol,
} from './providerHostedTools'
import {
  createProviderToolCallReference,
  normalizeProviderToolCallReference,
  providerToolCallIdentityKey,
  validateProviderToolCallReference,
} from './providerToolCallReference'
import { projectProviderVisibleToolMetadata } from './providerToolExposurePolicy'
import {
  createPrecommittedProviderAssistantMessageID,
  createProviderToolInvocationSource,
} from './providerToolInvocationSource'
import {
  canonicalizeExternalProviderToolInputSchema,
  defineProviderTool,
  isProviderToolWireName,
  PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH,
} from './providerToolProtocol'

describe('Provider-neutral tool protocol', () => {
  it('preserves deep, wide and long schemas without fixed complexity budgets', () => {
    let nested: Record<string, unknown> = { type: 'string' }
    for (let index = 0; index < 5_000; index++) nested = { type: 'object', properties: { child: nested } }
    let cloned = defineProviderTool({ name: 'deep', inputSchema: nested }).inputSchema
    for (let index = 0; index < 5_000; index++) {
      expect(Object.isFrozen(cloned)).toBe(true)
      cloned = (cloned.properties as Record<string, Record<string, unknown>>).child!
    }
    expect(cloned).toEqual({ type: 'string' })

    const description = '完整说明'.repeat(600_000)
    const properties = Object.fromEntries(Array.from({ length: 17_000 }, (_, index) => [`p${index}`, { type: 'string' }]))
    const wide = defineProviderTool({ name: 'wide', inputSchema: { type: 'object', description, properties } })
    expect(wide.inputSchema.description).toBe(description)
    expect(Object.keys(wide.inputSchema.properties as object)).toHaveLength(17_000)
  })

  it('reuses completed schema nodes while detaching and deeply freezing them', () => {
    const leaf = { type: 'string' }
    const definition = defineProviderTool({ name: 'shared', inputSchema: { type: 'object', properties: { a: leaf, b: leaf } } })
    const properties = definition.inputSchema.properties as Record<string, Record<string, unknown>>
    expect(properties.a).toBe(properties.b)
    expect(properties.a).not.toBe(leaf)
    expect(Object.isFrozen(definition.inputSchema)).toBe(true)
    expect(Object.isFrozen(properties)).toBe(true)
    expect(Object.isFrozen(properties.a)).toBe(true)
    leaf.type = 'number'
    expect(properties.a!.type).toBe('string')
  })

  it('validates wire names, object schemas, and rejects wire fields or invalid metadata before reading schema', () => {
    const inputSchema = {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    }
    expect(defineProviderTool({ name: 'file_read', description: 'Read a workspace file.', inputSchema }))
      .toEqual({ name: 'file_read', description: 'Read a workspace file.', inputSchema })

    expect(() => defineProviderTool({ name: '  ', inputSchema: {} })).toThrow('non-empty name')
    expect(() => defineProviderTool({ name: 'file_read', inputSchema: [] as unknown as Record<string, unknown> })).toThrow('object input schema')
    expect(() => defineProviderTool({ name: 'file_read', inputSchema: {} })).toThrow('top-level object input schema')
    expect(() => defineProviderTool({ name: ' file_read ', inputSchema: { type: 'object' } })).toThrow('surrounding whitespace')

    for (const name of ['a', 'A0_-', 'x'.repeat(PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH)]) {
      expect(isProviderToolWireName(name)).toBe(true)
      expect(defineProviderTool({ name, inputSchema: { type: 'object' } }).name).toBe(name)
    }
    for (const name of ['file.read', 'file read', 'file/read', '工具', 'line\nbreak', 'x'.repeat(PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH + 1)]) {
      expect(isProviderToolWireName(name)).toBe(false)
      expect(() => defineProviderTool({ name, inputSchema: { type: 'object' } })).toThrow()
    }

    let schemaRead = false
    const definition = { name: 'unsafe.name' } as Record<string, unknown>
    Object.defineProperty(definition, 'inputSchema', {
      enumerable: true,
      get() {
        schemaRead = true
        return { type: 'object' }
      },
    })
    expect(() => defineProviderTool(definition as unknown as Parameters<typeof defineProviderTool>[0])).toThrow('ASCII letters')
    expect(schemaRead).toBe(false)

    expect(() => defineProviderTool({
      name: 'file_read',
      inputSchema: { type: 'object' },
      function: { parameters: { type: 'object' } },
    } as unknown as Parameters<typeof defineProviderTool>[0])).toThrow('unsupported field "function"')
    expect(() => defineProviderTool({
      name: 'file_read',
      description: 17,
      inputSchema: { type: 'object' },
    } as unknown as Parameters<typeof defineProviderTool>[0])).toThrow('description must be a string')
  })

  it('canonicalizes external schema keys recursively while keeping authored property order for builtins', () => {
    const first = canonicalizeExternalProviderToolInputSchema({
      type: 'object',
      required: ['zeta', 'alpha'],
      properties: {
        zeta: { description: 'Last key', type: 'string' },
        alpha: { type: 'number', description: 'First key' },
      },
    })
    const second = canonicalizeExternalProviderToolInputSchema({
      properties: {
        alpha: { description: 'First key', type: 'number' },
        zeta: { type: 'string', description: 'Last key' },
      },
      required: ['zeta', 'alpha'],
      type: 'object',
    })
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    expect(first.required).toEqual(['zeta', 'alpha'])

    const builtin = defineProviderTool({
      name: 'ordered_schema',
      inputSchema: {
        type: 'object',
        properties: { zeta: { type: 'string' }, alpha: { type: 'number' } },
      },
    })
    expect(Object.keys(builtin.inputSchema.properties as Record<string, unknown>)).toEqual(['zeta', 'alpha'])
  })

  it('rejects cyclic, accessor, and non-JSON schema values while keeping __proto__ as safe null-proto data', () => {
    const cyclic: Record<string, unknown> = { type: 'object' }
    cyclic.self = cyclic
    expect(() => defineProviderTool({ name: 'cyclic', inputSchema: cyclic })).toThrow('cycles')
    expect(() => defineProviderTool({ name: 'bigint', inputSchema: { type: 'object', invalid: 1n } })).toThrow('JSON-safe')

    let getterCalled = false
    const accessorSchema = Object.create(null) as Record<string, unknown>
    Object.defineProperty(accessorSchema, 'type', {
      enumerable: true,
      get() {
        getterCalled = true
        return 'object'
      },
    })
    expect(() => defineProviderTool({ name: 'accessor', inputSchema: accessorSchema })).toThrow('accessor')
    expect(getterCalled).toBe(false)

    const protoSchema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}') as Record<string, unknown>
    const properties = defineProviderTool({ name: 'safe_proto', inputSchema: protoSchema }).inputSchema.properties as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(properties, '__proto__')).toBe(true)
    expect(properties.__proto__).toEqual({ type: 'string' })
    expect(Object.getPrototypeOf(properties)).toBeNull()
  })
})

describe('provider hosted tool candidates', () => {
  it('prefers Ark model evidence over static support only on the official route', () => {
    const input = {
      provider: 'volcengine',
      model: 'new-seed',
      protocol: 'openai-responses',
      capability: 'web.search',
      arkWebSearch: true,
    } as const
    expect(resolveProviderHostedToolCandidate(input)?.evidence.support).toBe('supported')
    expect(resolveProviderHostedToolCandidate({ ...input, model: 'doubao-seed-evolving', arkWebSearch: false })
      ?.evidence.support).toBe('unsupported')
    for (const change of [{ endpoint: 'https://proxy.example/v1' }, { protocolAdapterId: 'custom' }, { oauth: true }]) {
      expect(resolveProviderHostedToolCandidate({ ...input, ...change })).toBeUndefined()
      expect(resolveProviderHostedToolCandidate({ ...input, ...change, provider: 'xai', model: 'grok-4.20-multi-agent' })
        ?.evidence.support).not.toBe('supported')
    }
  })

  it.each(['qwen4-35b-a3b', 'qwen3.8-27b', 'qwen3.8-omni-flash', 'qwen3.7-plus', 'qwen3.7-max-2026-05-20',
    'qwen3.6-flash', 'qwen3.5-397b-a17b'])('limits Responses search to native Qwen routes for %s', model => {
    const input = {
      protocol: 'openai-responses',
      provider: 'qwen',
      capability: 'web.search',
      model,
      endpoint: 'https://space.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    } as const
    expect(resolveProviderHostedToolCandidate(input)?.evidence.support).toBe('supported')
    for (const change of [
      { model: 'vendor/' + model },
      { model: 'qwen3.7-max-2099-01-01' },
      { model: 'qwen3.5-omni-flash' },
      { endpoint: 'https://proxy.example/v1' },
      { protocolAdapterId: 'custom' },
    ]) {
      expect(resolveProviderHostedToolCandidate({ ...input, ...change })?.evidence.support).not.toBe('supported')
    }
  })

  it.each([
    ['grok-4.6', 'supported'],
    ['GROK-4.6 ', 'supported'],
    ['grok-4.7', 'supported'],
    ['grok-5-beta', 'supported'],
    ['grok-4.7-latest', 'supported'],
    ['grok-4.6-latest', 'supported'],
    ['grok-4.5', 'unknown'],
    ['grok-4.7-preview', 'unknown'],
    [undefined, 'unknown'],
  ] as const)('resolves official xAI Responses search support for %s as %s', (model, support) => {
    const candidate = resolveProviderHostedToolCandidate({
      protocol: 'openai-responses',
      provider: 'xai',
      endpoint: 'https://api.x.ai/v1/',
      model,
      capability: 'web.search',
    })
    expect(candidate?.profile).toMatchObject({ profileId: 'xai-responses:web_search', wireName: 'web_search', replacesLogicalTools: ['web_search'] })
    expect(candidate?.evidence.support).toBe(support)
    expect(candidate?.evidence.source).toBeTruthy()
  })

  it('keeps custom endpoints unknown and maps DeepSeek/xAI/OpenAI Responses profiles accurately', () => {
    expect(resolveProviderHostedToolCandidate({
      protocol: 'openai-responses',
      provider: 'xai',
      endpoint: 'https://proxy.example/v1',
      model: 'grok-4.6',
      capability: 'web.search',
    })?.evidence.support).toBe('unknown')
    expect(resolveProviderHostedToolCandidate({
      protocol: undefined,
      provider: 'xai',
      model: 'grok-4.6',
      capability: 'web.search',
    })).toBeUndefined()
    expect(resolveProviderHostedToolCandidate({
      protocol: 'openai-responses',
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      capability: 'web.search',
    })).toMatchObject({ profile: { wireName: 'deepseek_web_search' }, evidence: { support: 'supported' } })
    expect(resolveProviderHostedToolCandidate({
      protocol: 'openai-responses',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      capability: 'web.search',
    })?.evidence.support).toBe('supported')

    expect(resolveProviderHostedToolProtocol('xai-responses')).toBe('openai-responses')
    expect(resolveProviderHostedToolProtocol('openai-responses')).toBe('openai-responses')
    expect(resolveProviderHostedToolProtocol('openai-compatible-deepseek')).toBe('openai-compatible-chat-completions')
    expect(resolveProviderHostedToolProtocol('anthropic-messages')).toBe('anthropic-messages')
    expect(resolveProviderHostedToolProtocol('google-generate-content')).toBe('google-generate-content')
    expect(resolveProviderHostedToolProtocol(undefined)).toBeUndefined()
    const profile = (provider: string, model?: string) => resolveProviderHostedToolCandidate({
      protocol: 'openai-responses',
      capability: 'web.search',
      provider,
      model,
    })?.profile
    expect(profile('xai')?.profileId).toBe('xai-responses:web_search')
    expect(profile('OpenAI')?.profileId).toBe('openai-responses:web_search')
    expect(profile('deepseek')).toMatchObject({ profileId: 'deepseek-responses:web_search', wireName: 'web_search' })
    expect(profile('deepseek', 'deepseek-flash')).toMatchObject({
      profileId: 'deepseek-responses:deepseek_web_search',
      wireName: 'deepseek_web_search',
    })
  })

  it.each([
    ['gpt-6-astra', 'supported'],
    ['GPT-6-ASTRA', 'supported'],
    ['gpt-6', 'unknown'],
    ['gpt-6.2-sol', 'supported'],
    ['gpt-6.2-astra', 'supported'],
    ['gpt-6.3-astra', 'supported'],
    ['gpt-6.1-terra', 'supported'],
    ['gpt-6-luna', 'supported'],
    ['gpt-5.6', 'supported'],
    ['gpt-5.6-fast', 'unknown'],
    ['vendor/gpt-5.6', 'unknown'],
    ['gpt-5.6-sol', 'supported'],
    ['gpt-5.5', 'supported'],
    ['gpt-6.2-sol-2099-01-01', 'unknown'],
    ['gpt-6-unknown', 'unknown'],
  ] as const)('reads the OpenAI guide evidence for %s as %s', (model, support) => {
    const candidate = resolveProviderHostedToolCandidate({
      protocol: 'openai-responses',
      provider: 'openai',
      model,
      capability: 'web.search',
    })
    expect(candidate?.profile.profileId).toBe('openai-responses:web_search')
    expect(candidate?.evidence.support).toBe(support)
    if (support === 'supported') expect(candidate?.evidence.source).toContain('developers.openai.com/api/docs/models/')
    if (model === 'gpt-5.6') expect(candidate?.evidence.source).toMatch(/\/gpt-5\.6-sol$/u)
  })

  it('keeps listed OpenAI models unknown on custom endpoints and resolves Anthropic/Vertex search candidates', () => {
    for (const model of ['gpt-6-astra', 'gpt-5.6']) expect(resolveProviderHostedToolCandidate({
      protocol: 'openai-responses',
      provider: 'openai',
      endpoint: 'https://relay.example/v1',
      model,
      capability: 'web.search',
    })?.evidence.support).toBe('unknown')

    const evidence = (model: string, anthropicWebSearch: boolean, endpoint?: string) => resolveProviderHostedToolCandidate({
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      model,
      anthropicWebSearch,
      endpoint,
      capability: 'web.search',
    })?.evidence.support
    expect(evidence('claude-future', true)).toBe('supported')
    expect(evidence('claude-opus-5-5', false)).toBe('unsupported')
    expect(evidence('claude-opus-5-5', true, 'https://gateway.example')).toBe('unknown')

    const candidate = (model: string, endpoint?: string) => resolveProviderHostedToolCandidate({
      protocol: 'anthropic-messages',
      provider: 'anthropic',
      model,
      endpoint,
      capability: 'web.search',
    })
    for (const model of ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-mythos-5-2', 'claude-sonnet-4-6']) {
      expect(candidate(model)).toMatchObject({
        profile: { profileId: 'anthropic-messages:web_search_20250305', replacesLogicalTools: ['web_search'] },
        evidence: { support: 'supported' },
      })
    }
    expect(candidate('claude-opus-future')?.evidence.support).toBe('unknown')
    expect(candidate('claude-opus-5', 'https://proxy.example')?.evidence.support).toBe('unknown')
    expect(resolveProviderHostedToolCandidate({
      protocol: 'anthropic-messages',
      provider: 'google-vertex',
      endpoint: 'https://us-east5-aiplatform.googleapis.com/v1/projects/p/locations/us-east5/endpoints/openapi',
      model: 'anthropic/claude-opus-5-5@default',
      capability: 'web.search',
    })).toMatchObject({
      profile: { profileId: 'anthropic-messages:web_search_20250305', provider: 'google-vertex', replacesLogicalTools: ['web_search'] },
      evidence: { support: 'supported' },
    })
    expect(resolveProviderHostedToolCandidate({
      protocol: 'anthropic-messages',
      provider: 'deepseek',
      model: 'deepseek-v4',
      capability: 'web.search',
    })).toBeUndefined()
  })

  it('resolves Gemini google_search and DeepSeek deepseek_web_search candidates across official and relay routes', () => {
    expect(resolveProviderHostedToolCandidate({
      protocol: 'google-generate-content',
      provider: 'google',
      model: 'gemini-4-hydrogen',
      capability: 'web.search',
    })).toMatchObject({
      profile: { profileId: 'google-generate-content:google_search', wireName: 'google_search', replacesLogicalTools: ['web_search'] },
      evidence: { support: 'supported' },
    })
    for (const supportedModel of ['gemini-4-argon', 'gemini-4-neon', 'models/gemini-4-carbon', 'gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview']) {
      expect(resolveProviderHostedToolCandidate({
        protocol: 'google-generate-content',
        provider: 'google',
        model: supportedModel,
        capability: 'web.search',
      })?.evidence.support).toBe('supported')
    }
    expect(resolveProviderHostedToolCandidate({
      protocol: 'google-generate-content',
      provider: 'google-vertex',
      endpoint: 'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/openapi',
      model: 'google/gemini-4-carbon',
      capability: 'web.search',
    })).toMatchObject({
      profile: { profileId: 'google-vertex-generate-content:google_search', wireName: 'google_search' },
      evidence: { support: 'supported' },
    })
    expect(resolveProviderHostedToolCandidate({
      protocol: 'google-generate-content',
      provider: 'google',
      endpoint: 'https://relay.example/v1beta',
      model: 'gemini-4-hydrogen',
      capability: 'web.search',
    })?.evidence.support).toBe('unknown')
    for (const id of ['3.8-flash', '3.7-flash', '3.6-flash', '3.5-flash', '3.5-flash-lite', '3.1-pro-preview', '3.1-flash-lite']) {
      expect(resolveProviderHostedToolCandidate({
        protocol: 'google-generate-content',
        provider: 'google-vertex',
        model: 'google/gemini-' + id,
        endpoint: 'https://aiplatform.eu.rep.googleapis.com/v1/projects/p/locations/eu/endpoints/openapi',
        capability: 'web.search',
      })?.evidence.support).toBe('supported')
    }
    for (const unknownModel of ['gemini-1.5-pro', 'gemini-2.5-pro', 'gemini-3.7-flash']) {
      expect(resolveProviderHostedToolCandidate({
        protocol: 'google-generate-content',
        provider: 'google',
        model: unknownModel,
        capability: 'web.search',
      })?.evidence.support).toBe('unknown')
    }
    for (const unsupportedModel of ['gemini-3.8-flash-tts', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-lite-image', 'gemma-4-31b-it', 'imagen-3.0-generate-002']) {
      expect(resolveProviderHostedToolCandidate({
        protocol: 'google-generate-content',
        provider: 'google',
        model: unsupportedModel,
        capability: 'web.search',
      })?.evidence.support).toBe('unsupported')
    }

    for (const model of ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4.1-flash']) {
      expect(resolveProviderHostedToolCandidate({
        protocol: 'openai-compatible-chat-completions',
        provider: 'deepseek',
        endpoint: 'https://api.deepseek.com',
        model,
        capability: 'web.search',
      })).toMatchObject({
        profile: {
          profileId: 'deepseek-chat-completions:deepseek_web_search',
          wireName: 'deepseek_web_search',
          replacesLogicalTools: ['web_search'],
        },
        evidence: { support: 'supported' },
      })
    }
    for (const unsupported of ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v3.2']) {
      expect(resolveProviderHostedToolCandidate({
        protocol: 'openai-compatible-chat-completions',
        provider: 'deepseek',
        endpoint: 'https://api.deepseek.com/v1',
        model: unsupported,
        capability: 'web.search',
      })?.evidence.support).toBe('unsupported')
    }
    expect(resolveProviderHostedToolCandidate({
      protocol: 'openai-compatible-chat-completions',
      provider: 'deepseek',
      endpoint: 'https://relay.example/v1',
      model: 'deepseek-flash',
      capability: 'web.search',
    })?.evidence.support).toBe('unknown')
  })
})

describe('Provider tool-call references, transactions, invocation sources, and exposure policy', () => {
  const transcriptKey = `sha256:${'a'.repeat(64)}`
  const toolCall = (id: string) => ({
    id,
    type: 'function',
    function: { name: 'read_file', arguments: '{}' },
  })

  it('creates, normalizes, and scopes tool-call references across protocols and turns', () => {
    expect(createProviderToolCallReference({
      transcriptKey,
      turnSequence: 3,
      toolCallId: 'call-1',
    })).toMatchObject({
      schemaVersion: 1,
      authority: 'host-provider-transcript',
      protocol: 'openai-compatible',
    })

    for (const protocol of ['anthropic-messages', 'google-generate-content'] as const) {
      const reference = createProviderToolCallReference({
        protocol,
        transcriptKey,
        turnSequence: 4,
        toolCallId: 'toolu-1',
      })
      expect(normalizeProviderToolCallReference(reference)).toEqual(reference)
      expect(reference.protocol).toBe(protocol)
    }

    expect(normalizeProviderToolCallReference({
      schemaVersion: 1,
      authority: 'host-provider-transcript',
      protocol: 'unknown-provider',
      transcriptKey,
      turnSequence: 0,
      toolCallId: 'call-1',
    })).toBeUndefined()

    const first = createProviderToolCallReference({ protocol: 'anthropic-messages', transcriptKey, turnSequence: 1, toolCallId: 'reused-call' })
    const second = createProviderToolCallReference({ protocol: 'anthropic-messages', transcriptKey, turnSequence: 2, toolCallId: 'reused-call' })
    expect(providerToolCallIdentityKey('reused-call', first)).not.toBe(providerToolCallIdentityKey('reused-call', second))
    expect(providerToolCallIdentityKey('different-outer-id', first)).not.toBe(providerToolCallIdentityKey('different-outer-id'))
    expect(providerToolCallIdentityKey('different-outer-id', first)).not.toBe(providerToolCallIdentityKey('reused-call', first))

    expect(validateProviderToolCallReference(undefined, { fieldPresent: false })).toEqual({ status: 'absent' })
    expect(validateProviderToolCallReference(undefined, { fieldPresent: true })).toEqual({ status: 'invalid', reason: 'malformed' })
    expect(providerToolCallIdentityKey('call-1', { malformed: true }, true)).not.toBe(providerToolCallIdentityKey('call-1'))

    expect(validateProviderToolCallReference(first, { toolCallId: 'call-2' })).toEqual({ status: 'invalid', reason: 'tool_call_id_mismatch' })
    expect(validateProviderToolCallReference(first, { protocol: 'openai-compatible' })).toEqual({ status: 'invalid', reason: 'protocol_mismatch' })
    expect(validateProviderToolCallReference(first, { transcriptKey: `sha256:${'b'.repeat(64)}` })).toEqual({ status: 'invalid', reason: 'transcript_key_mismatch' })
  })

  it('validates provider tool transaction pairing, reuse across turns, and rejection of orphans or duplicates', () => {
    expect(() => assertProviderToolTransactions([
      { role: 'assistant', tool_calls: [toolCall('call-1')] },
      { role: 'tool', tool_call_id: 'call-1', content: 'ok' },
      { role: 'assistant', content: 'done' },
    ])).not.toThrow()

    expect(() => assertProviderToolTransactions([
      { role: 'assistant', tool_calls: [toolCall('call-repeat')] },
      { role: 'tool', tool_call_id: 'call-repeat', content: 'first' },
      { role: 'assistant', tool_calls: [toolCall('call-repeat')] },
      { role: 'tool', tool_call_id: 'call-repeat', content: 'second' },
    ])).not.toThrow()

    expect(() => assertProviderToolTransactions([
      { role: 'assistant', tool_calls: [toolCall('call-1')] },
      { role: 'assistant', content: 'continued without a result' },
    ])).toThrowError(expect.objectContaining<Partial<ProviderToolTransactionError>>({
      code: 'missing_tool_result',
      toolCallId: 'call-1',
    }))

    expect(() => assertProviderToolTransactions([
      { role: 'assistant', tool_calls: [toolCall('call-1'), toolCall('call-1')] },
    ])).toThrowError(expect.objectContaining<Partial<ProviderToolTransactionError>>({
      code: 'duplicate_tool_call_id',
      toolCallId: 'call-1',
    }))

    expect(() => assertProviderToolTransactions([
      { role: 'tool', tool_call_id: 'call-1', content: 'ok' },
    ])).toThrowError(expect.objectContaining<Partial<ProviderToolTransactionError>>({
      code: 'orphan_tool_result',
      toolCallId: 'call-1',
    }))
  })

  it('builds precommitted invocation sources and rejects malformed boundary identities', () => {
    const messageID = createPrecommittedProviderAssistantMessageID({
      protocol: 'anthropic-messages',
      transcriptKey: 'transcript-fingerprint',
      turnSequence: 7,
    })
    expect(messageID).toBe('hbs-provider-turn-v1:anthropic-messages:7:transcript-fingerprint')
    expect(createProviderToolInvocationSource({ turn: { messageID }, callID: 'toolu_123' })).toEqual({
      type: 'tool',
      messageID,
      callID: 'toolu_123',
    })

    expect(() => createPrecommittedProviderAssistantMessageID({
      protocol: 'openai-compatible',
      transcriptKey: 'bad\nkey',
      turnSequence: 1,
    })).toThrow('transcript key is invalid')
    expect(() => createPrecommittedProviderAssistantMessageID({
      protocol: 'openai-compatible',
      transcriptKey: 'valid',
      turnSequence: -1,
    })).toThrow('turn sequence is invalid')
    const validId = createPrecommittedProviderAssistantMessageID({
      protocol: 'openai-compatible',
      transcriptKey: 'valid',
      turnSequence: 0,
    })
    expect(() => createProviderToolInvocationSource({ turn: { messageID: validId }, callID: ' ' })).toThrow('call ID is invalid')
  })

  it('preserves unchanged identities and copies only branches with hidden tool metadata removed', () => {
    const unchanged = { status: 'ok', nested: [{ path: 'chapter.md', count: 2 }] }
    expect(projectProviderVisibleToolMetadata(unchanged)).toBe(unchanged)

    const retained = { path: 'chapter.md' }
    const value = {
      retained,
      tools: [
        { name: 'shell_command', detail: 'visible' },
        { name: 'plan.read', detail: 'hidden' },
      ],
    }
    const projected = projectProviderVisibleToolMetadata(value) as {
      retained: typeof retained
      tools: Array<{ name: string; detail: string }>
    }
    expect(projected).not.toBe(value)
    expect(projected.retained).toBe(retained)
    expect(projected.tools).toEqual([{ name: 'shell_command', detail: 'visible' }])
  })
})
