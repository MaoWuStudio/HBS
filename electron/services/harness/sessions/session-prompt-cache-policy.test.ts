// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestHarnessModelRequest } from '../../providers/test-support'
import { SESSION_PROMPT_CACHE_KEY } from '@shared/chat/sessionPromptCache'
import { resolveDirectModelProtocol } from '@shared/providers/directModelProtocol'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { sessionCacheRoute } from '@shared/providers/promptCacheOptions'
import { KIMI_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import { resolveApiProviderConfig } from '../../routing/api-provider-config'
import { withSessionPromptCache } from '../../routing/session-prompt-cache'
import { loadConfig, updateConfig, type ApiProviderConfig } from '../../config/config-store'
import { closeDatabase, getSessionMetadata, patchMainSessionMetadataFields } from '../../persistence/database/app-database'
import { MAIN_PROTECTED_SESSION_METADATA_KEYS } from '../../persistence/database/session-metadata-write'
import { createMainOwnedSession } from '../../persistence/main-owned-session-service'
import { createGoogleGenerateContentWireRequest } from '../../providers/google-generate-content/harness-request'
import { createOpenAICompatibleHarnessModelRequest } from '../../providers/openai-compatible/harness-request'
import { createResponsesHarnessModelRequest } from '../../providers/openai-responses/harness-request'
import { sessionPromptCachePolicy } from './session-prompt-cache-policy'

const storage = vi.hoisted(() => ({ root: '' }))
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storage.root }))
const model = 'gpt-6.1-terra'
const channel = { apiKey: 'fixture', defaultModel: model, openaiPromptCacheTtl: '12h_prefix' as const }
const create = () => ({ provider: 'openai', model, sessionId: createMainOwnedSession({
  title: 'Synthetic', provisional: false, initialMetadata: { unrelated: 'retained' },
}).id })
const peek = sessionPromptCachePolicy
function set(target: ReturnType<typeof create>, value: unknown) {
  return peek(target, { expectedRevision: peek(target)!.revision, value })
}

function selectedConfig({ provider, model, sessionId }: ReturnType<typeof create>) {
  const config = withSessionPromptCache(loadConfig(), provider, model, getSessionMetadata(sessionId))
  const selected = resolveApiProviderConfig(provider, model, config, sessionId)?.credentialRouting?.select([])
  if (!selected) throw new Error('Expected an admitted test credential')
  return selected.config
}

const sample = createTestHarnessModelRequest({
  modelId: undefined,
  sessionId: 'fixture', turnId: 'turn', systemPrompt: 'Stable instructions',
  context: [{ content: [{ type: 'text', text: 'Stable context' }], metadata: { placement: 'session_prefix' } }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Question' }] }],
  tools: [], cacheHint: { key: 'fixture', stablePrefixMessageCount: 0 },
})

function wireFor(target: ReturnType<typeof create>) {
  const config = selectedConfig(target)
  const request = { ...sample, sessionId: target.sessionId }
  switch (resolveDirectModelProtocol(config)) {
    case 'openai-chat-completions': return createOpenAICompatibleHarnessModelRequest(config, request)
    case 'openai-responses': return createResponsesHarnessModelRequest(config, request)
    case 'google-generate-content': return createGoogleGenerateContentWireRequest(config, request)
    default: throw new Error('Unexpected protocol')
  }
}

beforeEach(() => {
  storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-cache-policy-'))
  updateConfig({ providers: { openai: channel, anthropic: { apiKey: 'synthetic' } } })
})
afterEach(async () => {
  await closeDatabase()
  if (path.dirname(storage.root) !== os.tmpdir()) throw new Error('unexpected storage root')
  fs.rmSync(storage.root, { recursive: true, force: true })
})

describe('native session prompt caching', () => {
  it('persists a protected per-session override and clears it without changing the default or unrelated metadata', async () => {
    const a = create()
    const b = create()
    expect(MAIN_PROTECTED_SESSION_METADATA_KEYS).toContain(SESSION_PROMPT_CACHE_KEY)
    expect(peek(a)).toMatchObject({ choices: ['30m', '12h_prefix', '12h', 'off'], channelDefault: '12h_prefix', override: null })
    const previous = peek(a)!
    expect(set(a, 'off')?.override).toBe('off')
    expect(() => peek(a, { expectedRevision: previous.revision, value: '30m' })).toThrow('Refresh')
    expect(peek(b)?.override).toBeNull()
    expect(() => set(a, '1h')).toThrow('Invalid')
    expect(() => set(a, { ttl: '12h' })).toThrow('Invalid')
    await closeDatabase()
    expect(peek(a)?.override).toBe('off')
    expect(loadConfig().providers.openai.openaiPromptCacheTtl).toBe('12h_prefix')
    expect(set(a, null)).toMatchObject({ channelDefault: '12h_prefix', override: null })
    expect(getSessionMetadata(a.sessionId)?.unrelated).toBe('retained')
  })

  it('uses the selected protocol and restores independent preferences after changing routes', () => {
    const a = create()
    set(a, 'off')
    expect(peek({ ...a, model: 'gpt-4o' })).toBeNull()
    expect(peek({ ...a, model: 'gpt-6.2-sol' })?.override).toBe('off')
    const claude = { ...a, provider: 'anthropic', model: 'claude-sonnet-4-6' }
    expect(peek(claude)?.override).toBeNull()
    set(claude, '1h')
    const previous = peek(a)!
    updateConfig({ providers: { ...loadConfig().providers, openai: { ...channel, openaiProtocol: 'chat_completions' } } })
    expect(() => peek(a, { expectedRevision: previous.revision, value: '30m' })).toThrow('Refresh')
    expect(peek(a)).toMatchObject({ override: null, choices: ['30m', '12h_prefix', 'off'] })
    expect(() => set(a, '12h')).toThrow('Invalid')
    expect(wireFor(a)).toHaveProperty('messages.0.content.0.prompt_cache_breakpoint.ttl', '12h')
    set(a, '30m')
    expect(selectedConfig(a)).toMatchObject({ openaiPromptCacheTtl: '12h_prefix', openaiChatPromptCacheTtl: '30m' })
    updateConfig({ providers: { ...loadConfig().providers, openai: channel } })
    expect(peek(a)?.override).toBe('off')
    expect(wireFor(a)).toHaveProperty('prompt_cache_options', { mode: 'explicit' })
    expect(peek(claude)?.override).toBe('1h')
  })

  it.each([['off', '30m'], ['12h', '12h_prefix']] as const)(
    'preserves legacy %s for Chat until explicitly disabled and keeps Responses independent', (legacy, chatDefault) => {
      const a = create(), b = create()
      const select = (openaiProtocol: 'chat_completions' | 'responses') => updateConfig({
        providers: { openai: { ...channel, openaiProtocol, openaiPromptCacheTtl: legacy } },
      })
      select('chat_completions')
      const baseline = wireFor(a)
      expect(peek(a)).toMatchObject({ channelDefault: chatDefault, override: null })
      expect(baseline).toHaveProperty('messages.0.content.0.prompt_cache_breakpoint',
        chatDefault === '30m' ? { mode: 'explicit' } : { mode: 'explicit', ttl: '12h' })
      set(a, 'off')
      expect(selectedConfig(a)).toMatchObject({ openaiChatPromptCacheTtl: 'off', openaiPromptCacheTtl: legacy })
      const disabled = wireFor(a)
      expect(disabled).toHaveProperty('prompt_cache_options', { mode: 'explicit' })
      expect(JSON.stringify(disabled)).not.toContain('prompt_cache_breakpoint')
      expect(wireFor(b)).toEqual(baseline)
      select('responses')
      expect(peek(a)).toMatchObject({ channelDefault: legacy, override: null })
      set(a, '12h')
      expect(wireFor(a)).toHaveProperty('prompt_cache_options', { ttl: '12h' })
      select('chat_completions')
      expect(peek(a)?.override).toBe('off')
      set(a, null)
      expect(wireFor(a)).toEqual(baseline)
      select('responses')
      expect(peek(a)?.override).toBe('12h')
    },
  )

  it('does not apply a long Responses TTL when a newer saved Chat choice cannot be understood', () => {
    const a = create()
    const settingsPath = path.join(storage.root, '.config', 'settings.json')
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    const future = { future: '48h' }
    settings.providers.openai = { ...settings.providers.openai, openaiProtocol: 'chat_completions',
      openaiPromptCacheTtl: '12h', openaiChatPromptCacheTtl: future }
    fs.writeFileSync(settingsPath, JSON.stringify(settings))
    expect(peek(a)).toMatchObject({ channelDefault: '30m', override: null })
    expect(selectedConfig(a)).toMatchObject({ openaiChatPromptCacheTtl: '30m', openaiPromptCacheTtl: '12h' })
    expect(wireFor(a)).toHaveProperty('messages.0.content.0.prompt_cache_breakpoint', { mode: 'explicit' })
    set(a, 'off')
    expect(wireFor(a)).toHaveProperty('prompt_cache_options', { mode: 'explicit' })
    set(a, null)
    expect(selectedConfig(a).openaiChatPromptCacheTtl).toBe('30m')
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).providers.openai.openaiChatPromptCacheTtl).toEqual(future)
  })

  it.each(['responses', 'chat_completions'] as const)('isolates Meta retention on %s', openaiProtocol => {
    const target = { ...create(), provider: 'meta_muse', model: 'muse-spark-1.3' }
    const meta = { apiKey: 'synthetic', openaiProtocol, metaPromptCacheRetention: 'in_memory' as const }
    updateConfig({ providers: { meta_muse: meta } })
    expect(peek(target)).toMatchObject({ choices: ['default', 'in_memory', '24h'], channelDefault: 'in_memory' })
    expect(wireFor(target)).toHaveProperty('prompt_cache_retention', 'in_memory')
    set(target, '24h')
    expect(wireFor(target)).toHaveProperty('prompt_cache_retention', '24h')
    set(target, 'default')
    expect(wireFor(target)).not.toHaveProperty('prompt_cache_retention')
    updateConfig({ providers: { meta_muse: { ...meta, baseUrl: 'https://relay.example/v1' } } })
    expect(peek(target)).toBeNull()
    expect(wireFor(target)).not.toHaveProperty('prompt_cache_retention')
  })

  it('isolates earlier-model retention by protocol and omits it on unsupported models', () => {
    const current = create(), older = { ...current, model: 'gpt-4.1' }
    const select = (openaiProtocol: 'chat_completions' | 'responses') => updateConfig({
      providers: { openai: { ...channel, openaiProtocol, openaiPromptCacheRetention: 'in_memory' } },
    })
    select('responses')
    set(current, 'off')
    expect(peek(older)).toMatchObject({ choices: ['default', 'in_memory', '24h'], channelDefault: 'in_memory', override: null })
    expect(() => set(older, 'off')).toThrow('Invalid')
    set(older, '24h')
    expect(wireFor(older)).toHaveProperty('prompt_cache_retention', '24h')
    expect(wireFor(current)).not.toHaveProperty('prompt_cache_retention')
    expect(peek(current)?.override).toBe('off')
    for (const model of ['gpt-5.5', 'gpt-5.5-pro', 'gpt-4.1-mini', 'unlisted-model']) {
      const unsupported = { ...older, model }
      expect(peek(unsupported)).toBeNull()
      expect(wireFor(unsupported)).not.toHaveProperty('prompt_cache_retention')
    }
    select('chat_completions')
    expect(peek(older)?.override).toBeNull()
    expect(wireFor(older)).toHaveProperty('prompt_cache_retention', 'in_memory')
    set(older, 'default')
    expect(wireFor(older)).not.toHaveProperty('prompt_cache_retention')
    set(older, null)
    expect(wireFor(older)).toHaveProperty('prompt_cache_retention', 'in_memory')
    select('responses')
    expect(peek(older)?.override).toBe('24h')
  })

  it('translates Gemini choices to booleans in the selected credential and restores following the channel', async () => {
    const a = { ...create(), provider: 'google', model: 'gemini-4-hydrogen' }
    const b = { ...a, sessionId: create().sessionId }
    const select = (geminiCacheWritesEnabled: boolean) => updateConfig({
      providers: { google: { apiKey: 'fixture', defaultModel: a.model, geminiCacheWritesEnabled } },
    })
    select(true)
    expect(peek(a)).toMatchObject({ channelDefault: 'allow', choices: ['allow', 'no_write'], override: null })
    expect(() => set(a, false)).toThrow('Invalid')
    set(a, 'no_write')
    await closeDatabase()
    expect(selectedConfig(a).geminiCacheWritesEnabled).toBe(false)
    expect(wireFor(a)).toHaveProperty('cacheControl', { mode: 'OFF' })
    expect(wireFor(b)).not.toHaveProperty('cacheControl')
    expect(peek({ ...a, model: 'gemini-3.5-flash' })).toBeNull()
    select(false)
    set(a, 'allow')
    expect(selectedConfig(a).geminiCacheWritesEnabled).toBe(true)
    expect(wireFor(a)).not.toHaveProperty('cacheControl')
    expect(set(a, null)).toMatchObject({ channelDefault: 'no_write', override: null })
    expect(wireFor(a)).toHaveProperty('cacheControl', { mode: 'OFF' })
    select(true)
    expect(wireFor(a)).not.toHaveProperty('cacheControl')
  })

  it('separates paid Bailian choices by model group and protocol through to the outgoing request', () => {
    const qwen = { ...create(), provider: 'qwen', model: 'qwen4-max' }
    const kimi = { ...qwen, model: 'kimi-k3' }
    const select = (openaiProtocol: 'chat_completions' | 'responses') => updateConfig({
      providers: { qwen: { apiKey: 'fixture', openaiProtocol, qwenPromptCacheTtl: '1h' } },
    })
    select('chat_completions')
    expect(peek(qwen)).toMatchObject({ choices: ['default', '5m', '1h'], channelDefault: '1h' })
    expect(peek(kimi)).toMatchObject({ channelDefault: 'default', override: null })
    set(qwen, '5m')
    expect(wireFor(qwen)).toHaveProperty('prompt_cache_options', { mode: 'explicit', ttl: '5m' })
    expect(wireFor(kimi)).not.toHaveProperty('prompt_cache_options')
    set(kimi, '1h')
    expect(wireFor({ ...kimi, model: 'kimi-k3.1-pro' })).toHaveProperty('prompt_cache_options', { mode: 'explicit', ttl: '1h' })
    expect(peek({ ...kimi, model: 'kimi-k3.1-pro-highspeed' })).toBeNull()
    select('responses')
    expect(peek(kimi)?.override).toBeNull()
    expect(peek(qwen)?.override).toBeNull()
    set(qwen, 'default')
    set(kimi, '5m')
    expect(wireFor(qwen)).not.toHaveProperty('prompt_cache_options')
    expect(wireFor(kimi)).toHaveProperty('prompt_cache_options', { mode: 'explicit', ttl: '5m' })
    expect(set(kimi, null)?.override).toBeNull()
    expect(wireFor(kimi)).not.toHaveProperty('prompt_cache_options')
    set(qwen, null)
    expect(wireFor(qwen)).toHaveProperty('prompt_cache_options.ttl', '1h')
    select('chat_completions')
    expect(peek(kimi)?.override).toBe('1h')
    expect(peek(qwen)?.override).toBe('5m')
  })

  it('captures settings once for a real credential pool turn and never mutates channel settings', () => {
    const a = create()
    set(a, 'off')
    const base = loadConfig()
    const effective = () => withSessionPromptCache(base, a.provider, model, getSessionMetadata(a.sessionId))
    const initial = resolveApiProviderConfig(a.provider, model, effective(), a.sessionId)!
    expect(initial.openaiPromptCacheTtl).toBe('off')
    set(a, '12h')
    expect(initial.credentialRouting?.select([])?.config.openaiPromptCacheTtl).toBe('off')
    expect(effective().providers.openai.openaiPromptCacheTtl).toBe('12h')
    expect(base.providers.openai.openaiPromptCacheTtl).toBe('12h_prefix')
  })

  it('ignores unsupported data at dispatch, preserves it and disallows writes to missing or provisional sessions', () => {
    const a = create()
    patchMainSessionMetadataFields(a.sessionId, { set: { [SESSION_PROMPT_CACHE_KEY]: { 'openai/openai-responses': 'future' } } })
    expect(() => peek(a)).toThrow('Unrecognized')
    const config = loadConfig()
    expect(withSessionPromptCache(config, a.provider, model, getSessionMetadata(a.sessionId))).toBe(config)
    set({ ...a, model: 'gpt-4.1' }, 'in_memory')
    expect(getSessionMetadata(a.sessionId)?.[SESSION_PROMPT_CACHE_KEY]).toMatchObject({ 'openai/openai-responses': 'future' })
    const sessionId = createMainOwnedSession({ title: 'Draft', provisional: true }).id
    expect(() => peek({ ...a, sessionId })).toThrow('unavailable')
    expect(() => peek({ ...a, sessionId: 'missing' })).toThrow('unavailable')
  })

  it('withholds saved preferences on relays, adapters, subscription credentials and mixed-endpoint pools', () => {
    const sessionId = create().sessionId
    const routes = [
      ['openai', model, 'off'], ['openai', 'gpt-4.1', '24h'], ['qwen', 'kimi-k3', '1h'],
      ['qwen', 'qwen4-max', '5m'], ['google', 'gemini-4-hydrogen', 'no_write'],
    ] as const
    updateConfig({ providers: {
      openai: { ...channel, openaiProtocol: 'chat_completions' },
      qwen: { apiKey: 'fixture' }, google: { apiKey: 'fixture' },
    } })
    for (const [provider, model, choice] of routes) set({ sessionId, provider, model }, choice)
    const metadata = getSessionMetadata(sessionId)
    const saved = loadConfig()
    for (const [provider, model] of routes) {
      expect(withSessionPromptCache(saved, provider, model, metadata)).not.toBe(saved)
      for (const change of [
        { authType: 'oauth' }, { baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'custom' },
        { keyRotationMode: 'failover', apiKeys: [
          { id: 'a', name: 'Native' }, { id: 'b', name: 'Relay', baseUrl: 'https://relay.example/v1' },
        ] },
      ] satisfies ApiProviderConfig[]) {
        const config = { ...saved, providers: { ...saved.providers, [provider]: { ...saved.providers[provider], ...change } } }
        expect(withSessionPromptCache(config, provider, model, metadata)).toBe(config)
      }
    }
  })

  it('limits hosted Flash TTL controls to the metered Ark model and its selected protocol', () => {
    const model = 'kimi-k3-2-flash-261221'
    expect(sessionCacheRoute('volcengine', model, {})).toMatchObject({ field: 'kimiChatPromptCacheTtl', channelDefault: '5m' })
    expect(sessionCacheRoute('volcengine', model, { openaiProtocol: 'responses', kimiPromptCacheTtl: '1h' }))
      .toMatchObject({ field: 'kimiPromptCacheTtl', channelDefault: '1h' })
    expect(sessionCacheRoute('volcengine', model, { baseUrl: 'https://relay.example/v1' })).toBeUndefined()
    expect(sessionCacheRoute('volcengine', model, { protocolAdapterId: 'custom' })).toBeUndefined()
    expect(sessionCacheRoute('volcengine', 'kimi-k3-1-pro-261024', {})).toBeUndefined()
    expect(sessionCacheRoute('tencent_hunyuan', 'kimi-k3.2-flash', {})).toBeUndefined()
  })

  it('isolates Kimi session overrides and channel defaults across all three protocols', () => {
    const target = { ...create(), provider: 'moonshotai', model: 'kimi-k3' }
    const defaults = { apiKey: 'synthetic', baseUrl: KIMI_DEFAULT_BASE_URL, kimiMessagesPromptCacheTtl: '1h' } as const
    const select = (openaiProtocol: 'responses' | 'chat_completions' | 'anthropic_messages') => {
      updateConfig({ providers: { ...loadConfig().providers, moonshotai: { ...defaults, openaiProtocol } } })
      return peek(target)
    }
    expect(select('responses')).toMatchObject({ channelDefault: '5m', override: null })
    set(target, '1h')
    expect(select('anthropic_messages')).toMatchObject({ channelDefault: '1h', override: null })
    set(target, '5m')
    expect(select('chat_completions')).toMatchObject({ channelDefault: '5m', override: null })
    set(target, '1h')
    const effective = () => withSessionPromptCache(loadConfig(), target.provider, target.model, getSessionMetadata(target.sessionId))
    expect(effective().providers.moonshotai.kimiChatPromptCacheTtl).toBe('1h')
    expect(select('anthropic_messages')?.override).toBe('5m')
    expect(effective().providers.moonshotai.kimiMessagesPromptCacheTtl).toBe('5m')
    expect(select('responses')?.override).toBe('1h')
    expect(effective().providers.moonshotai.kimiPromptCacheTtl).toBe('1h')
  })

  it('keeps endpoint, authentication, model and per-model protocol gates separate', () => {
    expect(sessionCacheRoute('openai', model, { baseUrl: 'https://mock.invalid/v1' })).toBeUndefined()
    expect(sessionCacheRoute('openai', model, { modelPolicy: { disabled: true } })).toBeUndefined()
    expect(sessionCacheRoute('openai', model, { authType: 'oauth' })).toBeUndefined()
    expect(sessionCacheRoute('openai', model, { protocolAdapterId: 'custom' })).toBeUndefined()
    expect(sessionCacheRoute('openai-codex', model, {})).toBeUndefined()
    expect(sessionCacheRoute('openai', model, { openaiProtocol: 'chat_completions', modelProtocols: { [model]: 'responses' } }))
      .toMatchObject({ field: 'openaiPromptCacheTtl', protocol: 'openai-responses' })
    expect(sessionCacheRoute('openai', model, { keyRotationMode: 'round_robin', apiKeys: [
      { id: 'a' }, { id: 'b', baseUrl: 'https://mock.invalid/v1' },
    ] })).toBeUndefined()
    const vertex = { baseUrl: googleVertexBaseUrl('hbs-test', 'us-east5') }
    expect(sessionCacheRoute('google-vertex', 'anthropic/claude-sonnet-4-6', vertex)?.choices).toEqual(['5m', '1h', 'off'])
    expect(sessionCacheRoute('google-vertex', 'gemini-4-carbon', vertex)).toBeUndefined()
    expect(sessionCacheRoute('deepseek', 'deepseek-flash', {})).toBeUndefined()
    expect(sessionCacheRoute('moonshotai', 'kimi-k3', { baseUrl: KIMI_DEFAULT_BASE_URL, openaiProtocol: 'responses' })?.choices).toEqual(['5m', '1h'])
  })
})
