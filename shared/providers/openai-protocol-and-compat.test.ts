// SPDX-License-Identifier: MPL-2.0
import OpenAI from 'openai'
import { describe, expect, it, vi } from 'vitest'

import { DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE } from './openai-compatible/openai-compatible-deepseek'
import {
  normalizeOpenAICompatibleErrorBody,
  withOpenAICompatibleErrorBodyNormalization,
} from './openai-compatible/openai-compatible-error-body'
import { createChatCompletionStreamNormalizer } from './openai-compatible/openai-compatible-google-stream'
import type { OpenAICompatibleProviderProfile } from './openai-compatible/openai-compatible-provider-profile'
import {
  OpenAICompatibleToolProjectionError,
  projectOpenAICompatibleToolResultImageContent,
  projectOpenAICompatibleTools,
} from './openai-compatible/openai-compatible-tool-protocol'
import {
  allowedChannelProtocolPreferences,
  allowedExplicitModelProtocols,
  allowedProtocolAdapterBaseProtocols,
  inferNativeModelWireProtocol,
  isOfficialDeepSeekOpenAIEndpoint,
  isKnownEncryptedReasoningGatewayEndpoint,
  normalizeModelProtocolOverrides,
  officialDualProtocolEndpoints,
  resolveAutoChannelProtocolMode,
  resolveEffectiveChannelProtocolPreference,
  resolveModelProtocolOverride,
  resolvesToOpenAIResponses,
  selectedProtocolBaseUrl,
  supportsByModelProtocolSelection,
  supportsGoogleGenerateContentSelection,
  validateModelProtocolOverridesUpdate,
} from './openaiProtocol'
import type { ProviderToolDefinition } from './providerToolProtocol'

describe('OpenAI protocol selection and gateway routing', () => {
  it('routes Meta Model API to Responses without changing saved Chat choices or unrelated hosts', () => {
    const route = { provider: 'meta_muse', model: 'muse-wonder-1.0' }
    expect(resolveEffectiveChannelProtocolPreference(route)).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, baseUrl: 'https://API.Meta.ai:443/v1/' })).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, openaiProtocol: 'chat_completions' })).toBe('chat_completions')
    for (const baseUrl of [
      'https://relay.example/v1',
      'http://api.meta.ai/v1',
      'https://api.meta.ai/v1/proxy',
      'https://api.meta.ai/V1',
      'https://user@api.meta.ai/v1',
      'https://api.meta.ai:8443/v1',
      'https://api.meta.ai/v1?other',
    ]) {
      expect(resolveEffectiveChannelProtocolPreference({ ...route, baseUrl })).toBe('chat_completions')
    }
  })

  it.each(['hunyuan', 'xiaomi', 'meta'])('retains existing user-created %s gateway settings', provider => {
    expect(allowedChannelProtocolPreferences(provider)).toContain('by_model')
    expect(allowedProtocolAdapterBaseProtocols(provider)).toContain('anthropic-messages')
    const overrides = { 'custom-id': 'anthropic_messages' }
    expect(normalizeModelProtocolOverrides(overrides, provider)).toEqual(overrides)
  })

  it.each([
    ['deepseek', undefined, 'https://api.deepseek.com/anthropic'],
    ['moonshotai', undefined, 'https://api.moonshot.cn/anthropic'],
    ['moonshotai', 'https://api.moonshot.ai/v1', 'https://api.moonshot.ai/anthropic'],
    ['deepseek', 'https://relay.example/v1', undefined],
    ['moonshotai', 'https://api.moonshot.cn/tenant/v1', undefined],
  ])('resolves the native Messages path only for the matching official endpoint (%s, %s)', (provider, url, messages) => {
    expect(officialDualProtocolEndpoints(provider!, url)?.messages).toBe(messages)
  })

  it('converts GLM protocol paths only for the canonical domestic service', () => {
    const chat = 'https://open.bigmodel.cn/api/paas/v4'
    const responses = 'https://open.bigmodel.cn/api/v1'
    expect(selectedProtocolBaseUrl('zhipuai', undefined, 'responses')).toBe(responses)
    expect(selectedProtocolBaseUrl('zhipuai', chat + '/', 'responses')).toBe(responses)
    expect(selectedProtocolBaseUrl('zhipuai', responses + '/', 'chat_completions')).toBe(chat)
    for (const base of [chat, responses]) expect(selectedProtocolBaseUrl('zhipuai', base, 'auto')).toBe(base)
    for (const base of [
      chat + '?api=x',
      chat + '#tenant',
      'https://api.z.ai/api/paas/v4',
      'https://open.bigmodel.cn/api/coding/paas/v4',
      'https://relay.example/api/paas/v4',
      'https://relay.example/api/v1',
    ]) {
      expect(selectedProtocolBaseUrl('zhipuai', base, 'responses')).toBe(base)
      expect(selectedProtocolBaseUrl('zhipuai', base, 'chat_completions')).toBe(base)
    }
  })

  it.each(['kimi-k2.6', 'kimi-k2.7-code-highspeed', 'kimi-k2-thinking', 'moonshot-v1-8k'])('keeps official %s on Chat unless explicitly overridden', model => {
    const route = { provider: 'moonshotai', model, openaiProtocol: 'auto' } as const
    expect(resolveEffectiveChannelProtocolPreference(route)).toBe('chat_completions')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, baseUrl: 'https://api.moonshot.ai/v1' })).toBe('chat_completions')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, openaiProtocol: 'responses' })).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, modelProtocols: { [model]: 'responses' } })).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, baseUrl: 'https://openrouter.ai/api/v1' })).toBe('responses')
  })

  it.each(['gpt-5-search-api', 'gpt-5-search-api-2025-10-14'])('routes only official auto %s to Chat Completions', model => {
    const route = { provider: 'openai', model, openaiProtocol: 'auto' } as const
    expect(resolveEffectiveChannelProtocolPreference(route)).toBe('chat_completions')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, model: 'gpt-5-search-api-new' })).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, openaiProtocol: 'responses' })).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, modelProtocols: { [model]: 'responses' } })).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ ...route, baseUrl: 'https://openrouter.ai/api/v1' })).toBe('responses')
  })

  it.each([
    ['openai', undefined, true],
    ['openai', 'https://api.openai.com/v1', true],
    ['openai', 'https://eu.api.openai.com/v1/', true],
    ['openai', 'https://relay.example.com/v1', false],
    ['deepseek', undefined, false],
    ['deepseek', 'https://api.deepseek.com', false],
    ['deepseek', 'https://api.deepseek.com/', false],
    ['deepseek', 'https://api.deepseek.com/v1', false],
    ['deepseek', 'https://api.deepseek.com/v1/', false],
    ['deepseek', 'https://openrouter.ai/api/v1', false],
    ['deepseek', 'https://api.deepseek.com/beta', false],
    ['deepseek', 'https://relay.example.com/v1', false],
    ['qwen', undefined, true],
    ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', true],
    ['qwen', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/', true],
    ['qwen', 'https://dashscope-us.aliyuncs.com/compatible-mode/v1', true],
    ['qwen', 'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1', true],
    ['qwen', 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', true],
    ['qwen', 'https://ws-abc123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/', true],
    ['qwen', 'https://dashscope.aliyuncs.com/api/v2/apps/protocols/compatible-mode/v1', false],
    ['qwen', 'https://relay.example.com/compatible-mode/v1', false],
    ['moonshotai', undefined, true],
    ['moonshotai', 'https://api.moonshot.cn/v1', true],
    ['moonshotai', 'https://api.moonshot.ai/v1/', true],
    ['moonshotai', 'https://api.moonshot.cn', false],
    ['moonshotai', 'https://relay.example.com/v1', false],
    ['zhipuai', undefined, false],
    ['zhipuai', 'https://open.bigmodel.cn/api/paas/v4', false],
    ['zhipuai', 'https://open.bigmodel.cn/api/v1', true],
    ['zhipuai', 'https://api.z.ai/api/v1/', true],
    ['zhipuai', 'https://relay.example.com/api/v1', false],
    ['volcengine', undefined, false],
    ['volcengine', 'https://ark.cn-beijing.volces.com/api/v3', false],
    ['custom', 'https://api.openai.com/v1', false],
    ['openrouter', 'https://openrouter.ai/api/v1', true],
    ['openrouter', 'https://openrouter.ai/api/v1/', true],
    ['siliconflow', 'https://api.siliconflow.cn/v1', false],
    ['opencode', 'https://opencode.ai/zen/v1', false],
  ] as const)('auto routes %s (%s) -> responses=%s', (provider, baseUrl, expected) => {
    expect(resolvesToOpenAIResponses(provider, baseUrl)).toBe(expected)
    expect(resolvesToOpenAIResponses(provider, baseUrl, 'auto')).toBe(expected)
  })

  it('keeps DeepSeek endpoint features independent of Chat defaults and manual Responses selection', () => {
    const provider = 'deepseek', model = 'deepseek-flash'
    for (const baseUrl of [undefined, 'https://api.deepseek.com', 'https://api.deepseek.com/v1/']) {
      const route = { provider, model, baseUrl }
      expect(isOfficialDeepSeekOpenAIEndpoint(baseUrl)).toBe(true)
      expect(resolveEffectiveChannelProtocolPreference(route)).toBe('chat_completions')
      expect(resolveEffectiveChannelProtocolPreference({ ...route, openaiProtocol: 'responses' })).toBe('responses')
      expect(resolveEffectiveChannelProtocolPreference({ ...route, modelProtocols: { [model]: 'responses' } })).toBe('responses')
    }
    for (const baseUrl of ['https://relay.example/v1', 'http://api.deepseek.com', 'https://api.deepseek.com:8443/v1', 'https://api.deepseek.com/beta']) {
      expect(isOfficialDeepSeekOpenAIEndpoint(baseUrl)).toBe(false)
    }
  })

  it('rejects unsafe auto URLs, resolves gateways, and preserves manual overrides', () => {
    expect(resolvesToOpenAIResponses('deepseek', 'http://api.deepseek.com')).toBe(false)
    expect(resolvesToOpenAIResponses('deepseek', 'https://api.deepseek.com:8443/v1')).toBe(false)
    expect(resolvesToOpenAIResponses('moonshotai', 'https://user:pass@api.moonshot.cn/v1')).toBe(false)
    expect(resolvesToOpenAIResponses('qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1?x=1')).toBe(false)
    expect(resolvesToOpenAIResponses('zhipuai', 'https://open.bigmodel.cn/api/v1#frag')).toBe(false)
    expect(resolvesToOpenAIResponses('openrouter', 'http://openrouter.ai/api/v1')).toBe(false)
    expect(resolvesToOpenAIResponses('openrouter', 'https://openrouter.ai/api/v1?x=1')).toBe(false)
    expect(resolveAutoChannelProtocolMode('opencode', 'http://opencode.ai/zen/v1')).toBe('chat_completions')
    expect(resolveAutoChannelProtocolMode('opencode', 'https://opencode.ai:8443/zen/v1')).toBe('chat_completions')

    expect(resolveAutoChannelProtocolMode('openrouter', 'https://openrouter.ai/api/v1')).toBe('responses')
    expect(resolveAutoChannelProtocolMode('my-router', 'https://openrouter.ai/api/v1')).toBe('responses')
    expect(resolveAutoChannelProtocolMode('opencode', 'https://opencode.ai/zen/v1')).toBe('by_model')
    expect(resolveAutoChannelProtocolMode('my-zen', 'https://opencode.ai/zen/go/v1/')).toBe('by_model')
    expect(resolveAutoChannelProtocolMode('openai', 'https://opencode.ai/zen/v1')).toBe('chat_completions')
    expect(resolveAutoChannelProtocolMode('siliconflow', 'https://api.siliconflow.cn/v1')).toBe('chat_completions')
    expect(resolveAutoChannelProtocolMode('custom', 'https://relay.example.com/v1')).toBe('chat_completions')

    expect(isKnownEncryptedReasoningGatewayEndpoint('https://openrouter.ai/api/v1')).toBe(true)
    expect(isKnownEncryptedReasoningGatewayEndpoint('https://opencode.ai/zen/v1')).toBe(true)
    expect(isKnownEncryptedReasoningGatewayEndpoint('https://opencode.ai/zen/go/v1')).toBe(true)
    expect(isKnownEncryptedReasoningGatewayEndpoint('https://api.siliconflow.cn/v1')).toBe(false)
    expect(isKnownEncryptedReasoningGatewayEndpoint('https://relay.example.com/v1')).toBe(false)

    expect(resolveEffectiveChannelProtocolPreference({ provider: 'my-zen', baseUrl: 'https://opencode.ai/zen/v1', model: 'gpt-6.2-sol', openaiProtocol: 'auto' })).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'my-zen', baseUrl: 'https://opencode.ai/zen/v1', model: 'claude-opus-4-6', openaiProtocol: 'auto' })).toBe('anthropic_messages')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'my-zen', baseUrl: 'https://opencode.ai/zen/v1', model: 'gemini-4-hydrogen', openaiProtocol: 'auto' })).toBe('google_generate_content')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'my-zen', baseUrl: 'https://opencode.ai/zen/v1', model: 'deepseek-reasoner', openaiProtocol: 'auto' })).toBe('chat_completions')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'my-router', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-4-hydrogen', openaiProtocol: 'auto' })).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'my-router', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-4-hydrogen', openaiProtocol: 'chat_completions' })).toBe('chat_completions')

    expect(resolvesToOpenAIResponses('deepseek', 'https://api.deepseek.com', 'chat_completions')).toBe(false)
    expect(resolvesToOpenAIResponses('qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'chat_completions')).toBe(false)
    expect(resolvesToOpenAIResponses('moonshotai', 'https://api.moonshot.cn/v1', 'chat_completions')).toBe(false)
    expect(resolvesToOpenAIResponses('zhipuai', 'https://open.bigmodel.cn/api/v1', 'chat_completions')).toBe(false)
    expect(resolvesToOpenAIResponses('zhipuai', 'https://open.bigmodel.cn/api/paas/v4', 'responses')).toBe(true)
    expect(resolvesToOpenAIResponses('volcengine', 'https://ark.cn-beijing.volces.com/api/v3', 'responses')).toBe(true)
    expect(resolvesToOpenAIResponses('volcengine', 'https://ark.cn-beijing.volces.com/api/v3', 'chat_completions')).toBe(false)
    expect(resolvesToOpenAIResponses('custom', 'https://relay.example.com/v1', 'responses')).toBe(true)
    expect(resolvesToOpenAIResponses('anthropic', 'https://api.anthropic.com', 'responses')).toBe(false)
  })

  it('infers native wire protocols, resolves per-model overrides, and isolates malformed override writes', () => {
    expect(supportsGoogleGenerateContentSelection('opencode')).toBe(true)
    expect(supportsByModelProtocolSelection('opencode')).toBe(true)
    expect(allowedChannelProtocolPreferences('opencode')).toEqual(['auto', 'by_model', 'chat_completions', 'responses', 'anthropic_messages', 'google_generate_content'])
    expect(allowedExplicitModelProtocols('opencode')).toEqual(['chat_completions', 'responses', 'anthropic_messages', 'google_generate_content'])
    expect(supportsGoogleGenerateContentSelection('deepseek')).toBe(false)
    expect(supportsByModelProtocolSelection('deepseek')).toBe(false)
    expect(allowedChannelProtocolPreferences('deepseek')).toEqual(['auto', 'chat_completions', 'responses', 'anthropic_messages'])
    expect(allowedChannelProtocolPreferences('openai')).toEqual(['auto', 'chat_completions', 'responses'])
    expect(allowedChannelProtocolPreferences('volcengine')).toEqual(['auto', 'chat_completions', 'responses'])
    for (const provider of ['google', 'google-vertex']) {
      expect(allowedChannelProtocolPreferences(provider)).toEqual(['auto', 'google_interactions', 'google_generate_content'])
      expect(allowedExplicitModelProtocols(provider)).toEqual([])
    }
    expect(allowedChannelProtocolPreferences('anthropic')).toEqual([])

    expect(inferNativeModelWireProtocol('gpt-5.4')).toBe('responses')
    expect(inferNativeModelWireProtocol('opencode/gpt-5.4:nitro')).toBe('responses')
    expect(inferNativeModelWireProtocol('openrouter/openai/gpt-6.2-sol')).toBe('responses')
    expect(inferNativeModelWireProtocol('codex-auto-review')).toBe('responses')
    expect(inferNativeModelWireProtocol('gpt-4o')).toBe('chat_completions')
    expect(inferNativeModelWireProtocol('gpt-5-chat-latest')).toBe('chat_completions')
    expect(inferNativeModelWireProtocol('gpt-oss-120b')).toBe('chat_completions')
    expect(inferNativeModelWireProtocol('claude-opus-4-6')).toBe('anthropic_messages')
    expect(inferNativeModelWireProtocol('opencode/claude-sonnet-4.5:thinking')).toBe('anthropic_messages')
    expect(inferNativeModelWireProtocol('anthropic/claude-haiku-4-5@20251001')).toBe('anthropic_messages')
    expect(inferNativeModelWireProtocol('gemini-4-hydrogen')).toBe('google_generate_content')
    expect(inferNativeModelWireProtocol('opencode/gemini-3-pro:free')).toBe('google_generate_content')
    expect(inferNativeModelWireProtocol('gemma-4-31b-it')).toBe('chat_completions')
    expect(inferNativeModelWireProtocol('deepseek-reasoner')).toBe('chat_completions')
    expect(inferNativeModelWireProtocol('qwen3-coder')).toBe('chat_completions')
    expect(inferNativeModelWireProtocol('kimi-k2.5')).toBe('chat_completions')
    expect(inferNativeModelWireProtocol('big-pickle')).toBe('chat_completions')

    const modelProtocols = {
      'gemini-4-hydrogen': 'chat_completions' as const,
      'my-claude-alias': 'anthropic_messages' as const,
    }
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', model: 'gpt-5.4', openaiProtocol: 'by_model', modelProtocols })).toBe('responses')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', model: 'claude-opus-4-6', openaiProtocol: 'by_model', modelProtocols })).toBe('anthropic_messages')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', model: 'gemini-4-argon', openaiProtocol: 'by_model', modelProtocols })).toBe('google_generate_content')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', model: 'gemini-4-hydrogen', openaiProtocol: 'by_model', modelProtocols })).toBe('chat_completions')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', model: 'api_opencode::my-claude-alias', openaiProtocol: 'auto', modelProtocols })).toBe('anthropic_messages')
    expect(resolveEffectiveChannelProtocolPreference({ provider: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', model: 'gemini-4-argon', openaiProtocol: 'google_generate_content' })).toBe('google_generate_content')

    const raw = JSON.parse('{"gpt-5.4":"responses","bad":"unknown","__proto__":"responses","gemini-4-hydrogen":"google_generate_content"}')
    expect(normalizeModelProtocolOverrides(raw, 'opencode')).toEqual({ 'gpt-5.4': 'responses', 'gemini-4-hydrogen': 'google_generate_content' })
    expect(normalizeModelProtocolOverrides(raw, 'openai')).toEqual({ 'gpt-5.4': 'responses' })
    expect(resolveModelProtocolOverride(raw, '__proto__', 'opencode')).toBeUndefined()
    expect(() => validateModelProtocolOverridesUpdate({ 'gemini-4-hydrogen': 'google_generate_content' }, 'openai')).toThrow('provider_protocol_invalid')
    expect(() => validateModelProtocolOverridesUpdate({ 'gpt-5.4': 'responses' }, 'anthropic')).toThrow('provider_protocol_invalid')
    expect(() => validateModelProtocolOverridesUpdate({ 'bad\nmodel': 'responses' }, 'opencode')).toThrow('provider_protocol_invalid')
    expect(validateModelProtocolOverridesUpdate({ 'gemini-4-hydrogen': 'google_generate_content' }, 'opencode')).toEqual({ 'gemini-4-hydrogen': 'google_generate_content' })
  })
})

describe('OpenAI-compatible tool protocol projection', () => {
  const definition: ProviderToolDefinition = {
    name: 'file_read',
    description: 'Read a workspace file.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  }

  it('projects neutral definitions into OpenAI function shapes and enforces wire/profile invariants', () => {
    const [projected] = projectOpenAICompatibleTools([definition])
    expect(projected).toEqual({
      type: 'function',
      function: { name: 'file_read', description: 'Read a workspace file.', parameters: definition.inputSchema },
    })
    expect(Object.keys(projected!)).toEqual(['type', 'function'])
    expect(Object.keys(projected!.function)).toEqual(['name', 'description', 'parameters'])
    expect(projected).not.toHaveProperty('input_schema')
    expect(projected).not.toHaveProperty('inputSchema')

    for (const name of ['unsafe.name', 'x'.repeat(65)]) {
      expect(() => projectOpenAICompatibleTools([{ ...definition, name }])).toThrowError(expect.objectContaining({
        name: 'OpenAICompatibleToolProjectionError',
        issues: [expect.objectContaining({ code: name.includes('.') ? 'name_invalid_characters' : 'name_too_long', path: '$.name' })],
      }))
    }

    expect(() => projectOpenAICompatibleTools([definition, { ...definition, description: 'A conflicting definition.' }]))
      .toThrowError(expect.objectContaining({
        name: 'OpenAICompatibleToolProjectionError',
        issues: [expect.objectContaining({ code: 'duplicate_wire_name' })],
      }))

    const rejectingProfile = {
      normalizeToolSchema: () => ({ compatible: false, issues: [{ code: 'unsupported_type', path: '$.properties.path.type' }] }),
    } as unknown as OpenAICompatibleProviderProfile
    expect(() => projectOpenAICompatibleTools([definition], rejectingProfile)).toThrow(OpenAICompatibleToolProjectionError)

    const normalizedSchema = { type: 'object', properties: { path: { type: 'string', maxLength: 128 } }, additionalProperties: false }
    const normalizeToolSchema = vi.fn(() => ({ compatible: true as const, schema: normalizedSchema, issues: [] }))
    const [profileProjected] = projectOpenAICompatibleTools([definition], { normalizeToolSchema } as unknown as OpenAICompatibleProviderProfile)
    expect(normalizeToolSchema).toHaveBeenCalledWith(definition.inputSchema, false)
    expect(profileProjected?.function.parameters).toBe(normalizedSchema)

    expect(() => projectOpenAICompatibleTools([{ name: 'invalid_tool', inputSchema: { anyOf: [{ type: 'string' }] } }])).toThrow(OpenAICompatibleToolProjectionError)
    const nonObjectProfile = { normalizeToolSchema: () => ({ compatible: true, schema: { type: 'string' }, issues: [] }) } as unknown as OpenAICompatibleProviderProfile
    expect(() => projectOpenAICompatibleTools([definition], nonObjectProfile)).toThrow(OpenAICompatibleToolProjectionError)
  })

  it('projects raw tool-result image URLs with a provider-safe call identity', () => {
    const imageUrls = ['data:image/png;base64,cG5n', 'https://assets.example.test/inspection.webp']
    const projected = projectOpenAICompatibleToolResultImageContent('call/image secret', imageUrls)
    expect(projected).toEqual([
      { type: 'text', text: 'Host tool-result images for call "call_image_secret" follow.' },
      { type: 'image_url', image_url: { url: imageUrls[0] } },
      { type: 'image_url', image_url: { url: imageUrls[1] } },
    ])
    expect(Object.isFrozen(projected)).toBe(true)
    expect(projected.every(Object.isFrozen)).toBe(true)
    expect(projectOpenAICompatibleToolResultImageContent('call-empty', [])).toEqual([])
  })
})

describe('DeepSeek OpenAI-compatible request normalization', () => {
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } }]
  function assistantToolMessage(reasoningContent?: unknown, content: unknown = null) {
    return {
      role: 'assistant',
      content,
      ...(reasoningContent === undefined ? {} : { reasoning_content: reasoningContent }),
      tool_calls: [{ id: 'call-read', type: 'function', function: { name: 'read', arguments: '{}' } }],
    }
  }

  it('preserves tool_choice and authentic thinking across enabled, default, disabled, and legacy-gap histories', () => {
    const enabled = DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE.normalizeRequestParameters({
      messages: [assistantToolMessage('Need the file.')],
      tools,
      tool_choice: 'auto',
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    })
    expect(enabled.parameters).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      tool_choice: 'auto',
      messages: [expect.objectContaining({ role: 'assistant', content: '', reasoning_content: 'Need the file.' })],
    })
    expect(enabled.removedParameters).toEqual([])

    const defaultMode = DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE.normalizeRequestParameters({
      messages: [{ role: 'user', content: 'Read it.' }],
      tool_choice: 'auto',
    })
    expect(defaultMode.parameters).toHaveProperty('tool_choice', 'auto')
    expect(defaultMode.parameters).not.toHaveProperty('thinking')

    const disabled = DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE.normalizeRequestParameters({
      messages: [assistantToolMessage('Old thinking.')],
      tools,
      tool_choice: 'auto',
      thinking: { type: 'disabled' },
    })
    expect(disabled.parameters).toMatchObject({
      thinking: { type: 'disabled' },
      tool_choice: 'auto',
      messages: [expect.objectContaining({ content: '', reasoning_content: 'Old thinking.' })],
    })

    const first = DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE.normalizeRequestParameters({
      messages: [assistantToolMessage('Authentic earlier reasoning.', null), assistantToolMessage(undefined, null)],
      tools,
      tool_choice: 'auto',
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    })
    const second = DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE.normalizeRequestParameters(first.parameters)
    for (const result of [first, second]) {
      expect(result.parameters).toMatchObject({
        thinking: { type: 'enabled' },
        reasoning_effort: 'high',
        tool_choice: 'auto',
        messages: [
          expect.objectContaining({ content: '', reasoning_content: 'Authentic earlier reasoning.' }),
          expect.not.objectContaining({ reasoning_content: expect.anything() }),
        ],
      })
    }
    expect(first.removedParameters).not.toContainEqual(expect.objectContaining({ name: 'reasoning_effort' }))
  })

  it.each(['none', 'auto', 'required', { type: 'function', function: { name: 'read' } }])('does not erase an explicit tool choice %j or active top_p', tool_choice => {
    const result = DEEPSEEK_OPENAI_COMPATIBLE_PROVIDER_PROFILE.normalizeRequestParameters({
      messages: [],
      tools,
      tool_choice,
      top_p: 0.97,
      thinking: { type: 'enabled' },
      reasoning_effort: 'low',
    })
    expect(result.parameters).toMatchObject({ tool_choice, top_p: 0.97, reasoning_effort: 'low' })
    expect(result.removedParameters).toEqual([])
  })
})

describe('Google thought routing and OpenAI-compatible error body normalization', () => {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
    id: 'chunk',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
  const delta = (normalized: unknown) => (normalized as { choices: { delta: unknown }[] }).choices[0]!.delta
  const message = (normalized: unknown) => (normalized as { choices: { message: unknown }[] }).choices[0]!.message

  it('normalizes Vertex reasoning usage and <think>/<thought> tags across streaming and non-stream responses', () => {
    const vertex = createChatCompletionStreamNormalizer({ google: true, vertex: true })
    const separate = { choices: [], usage: { prompt_tokens: 45, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 44 }, total_tokens: 99 } }
    const normalized = vertex(separate)
    expect(normalized).toMatchObject({ usage: { prompt_tokens: 45, completion_tokens: 54, completion_tokens_details: { reasoning_tokens: 44 }, total_tokens: 99 } })
    expect(vertex(normalized)).toEqual(normalized)
    expect(createChatCompletionStreamNormalizer({ google: true })(separate)).toEqual(separate)
    expect(vertex({ choices: [], usage: { ...separate.usage, total_tokens: 200 } })).toMatchObject({ usage: { completion_tokens: 10, total_tokens: 200 } })

    expect(message(vertex({
      choices: [{
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: '<think>Use the tool result.</think>hbs-returned-token', extra_content: { google: { thought: true } } },
      }],
    }))).toEqual({ role: 'assistant', content: 'hbs-returned-token', reasoning_content: 'Use the tool result.' })
    const vertexStream = createChatCompletionStreamNormalizer({ google: true, vertex: true })
    expect(delta(vertexStream(chunk({ content: '<think>Plan.', extra_content: { google: { thought: true } } })))).toEqual({ reasoning_content: 'Plan.' })
    expect(delta(vertexStream(chunk({ content: '</think>Answer.' }, 'stop')))).toEqual({ content: 'Answer.' })

    const google = createChatCompletionStreamNormalizer({ google: true })
    expect(delta(google(chunk({ role: 'assistant', content: '<thought>**Plan**\n\nThink first.', extra_content: { google: { thought: true } } }))))
      .toEqual({ role: 'assistant', reasoning_content: '**Plan**\n\nThink first.' })
    expect(delta(google(chunk({ content: 'Still thinking.\n\n\n', extra_content: { google: { thought: true } } }))))
      .toEqual({ reasoning_content: 'Still thinking.\n\n\n' })
    expect(delta(google(chunk({ content: '</thought>The sky is blue' })))).toEqual({ content: 'The sky is blue' })
    expect(delta(google(chunk({ content: ' because of scattering.' })))).toEqual({ content: ' because of scattering.' })
    expect(delta(google(chunk({ role: 'assistant', extra_content: { google: { thought_signature: 'opaque' } } }, 'stop'))))
      .toEqual({ role: 'assistant', extra_content: { google: { thought_signature: 'opaque' } } })

    expect(message(createChatCompletionStreamNormalizer({ google: true })({
      id: 'completion',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: '<thought>Why is it blue?</thought>Rayleigh scattering.',
          extra_content: { google: { thought: true, thought_signature: 'opaque', future: { kept: true } } },
        },
        finish_reason: 'stop',
      }],
    }))).toEqual({
      role: 'assistant',
      content: 'Rayleigh scattering.',
      reasoning_content: 'Why is it blue?',
      extra_content: { google: { thought_signature: 'opaque', future: { kept: true } } },
    })
  })

  it('buffers split <thought> tags while leaving generic inline markup, native reasoning, and tool calls intact', () => {
    for (const prefix of ['Example: ', '```xml\n']) {
      const generic = createChatCompletionStreamNormalizer({ google: false })
      expect(delta(generic(chunk({ content: prefix })))).toEqual({ content: prefix })
      expect(delta(generic(chunk({ content: '<think>literal</think>' })))).toEqual({ content: '<think>literal</think>' })
    }
    const native = { content: '<think>literal', reasoning_content: 'native' }
    expect(delta(createChatCompletionStreamNormalizer({ google: false })(chunk(native)))).toEqual(native)

    const plain = createChatCompletionStreamNormalizer({ google: true })
    expect(delta(plain(chunk({ content: 'Plain text' })))).toEqual({ content: 'Plain text' })
    expect(delta(plain(chunk({ content: 'Intro <thought>hidden' })))).toEqual({ content: 'Intro <thought>hidden' })
    expect(delta(plain(chunk({ content: ' more</thought> visible' })))).toEqual({ content: ' more</thought> visible' })
    const call = { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }
    expect(delta(plain(chunk({ tool_calls: [call] })))).toEqual({ tool_calls: [{ ...call, index: 0 }] })

    const split = createChatCompletionStreamNormalizer({ google: true })
    expect(delta(split(chunk({ role: 'assistant', content: ' <tho' })))).toEqual({ role: 'assistant', content: ' ' })
    expect(delta(split(chunk({ content: 'ught>Plan step' })))).toEqual({ reasoning_content: 'Plan step' })
    expect(delta(split(chunk({ content: '</tho' })))).toEqual({})
    expect(delta(split(chunk({ content: 'ught>Final answer.' }, 'stop')))).toEqual({ content: 'Final answer.' })
  })

  it('unwraps Google array/SSE error bodies for the OpenAI SDK while passing standard and 200 responses through', async () => {
    const googleReason = 'Expected one of either `reasoning_effort` or custom `thinking_config`; found both.'
    const googleBody = `[{\n  "error": {\n    "code": 400,\n    "message": "${googleReason}",\n    "status": "INVALID_ARGUMENT"\n  }\n}\n]\n`
    const clientWith = (body: string, status = 400) => {
      const base = vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }))
      return new OpenAI({
        apiKey: 'test-key',
        baseURL: 'https://provider.example/v1',
        fetch: withOpenAICompatibleErrorBodyNormalization(base as unknown as typeof fetch),
        maxRetries: 0,
      })
    }

    await expect(clientWith(googleBody).chat.completions.create({
      model: 'gemini-3.8-flash',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    })).rejects.toMatchObject({ status: 400, message: `400 ${googleReason}` })

    const sseBody = [
      'event: progress', 'data: {"status":"connecting"}', '',
      'event: error', 'data: [{"error":', 'data: {"message":"Busy","code":"rate_limit_exceeded"}}]', '',
    ].join('\r\n')
    expect(JSON.parse(normalizeOpenAICompatibleErrorBody(sseBody)!)).toEqual({ error: { message: 'Busy', code: 'rate_limit_exceeded' } })

    await expect(clientWith('{"error":{"message":"Invalid model","type":"invalid_request_error"}}', 404)
      .chat.completions.create({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toMatchObject({ status: 404, message: '404 Invalid model' })

    expect(normalizeOpenAICompatibleErrorBody(googleBody)).toBe(JSON.stringify({
      error: { code: 400, message: googleReason, status: 'INVALID_ARGUMENT' },
    }))
    expect(normalizeOpenAICompatibleErrorBody('{"error":{"message":"kept"}}')).toBeUndefined()
    expect(normalizeOpenAICompatibleErrorBody('upstream is down')).toBeUndefined()
    expect(normalizeOpenAICompatibleErrorBody('{"message":"quota","code":429}')).toBe('{"error":{"message":"quota","code":429}}')
    expect(normalizeOpenAICompatibleErrorBody('"plain"')).toBe('{"error":{"message":"\\"plain\\""}}')

    const original = new Response('{"ok":true}', { status: 200 })
    const wrapped = withOpenAICompatibleErrorBodyNormalization(vi.fn(async () => original) as unknown as typeof fetch)
    expect(await wrapped('https://provider.example/v1/models')).toBe(original)
  })
})
