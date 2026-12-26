// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock().electronMock)
vi.mock('../tools/permissions/session-security-instance', async () => (
  await import('../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { issueApprovalReviewerProviderTransportPolicy } from '../providers/protocol/approval-reviewer-provider-transport-policy'
import { resolveExternalAgentMainWorkspaceBinding } from '../providers/cli/external-agent-workspace-binding'
import {
  isIssuedHbsApprovalReviewerFinalOutputSchema,
  issueHbsApprovalReviewerFinalOutputSchema,
} from '../providers/protocol/provider-final-output-schema'
import { ProviderManager } from './provider-manager'
import { createOpenAICompatibleProviderCredentialKeyId } from './provider-manager-routing'
import {
  isProviderNativeToolsDisabled,
  issueContextCompactionProviderNativeToolPolicy,
  issueSelectionAiProviderNativeToolPolicy,
  resolveHostPromptCacheKeySessionId,
} from '../providers/protocol/provider-native-tool-policy'
import { bindChatParamsToExecutionRoute } from './routed-chat-params'
import { dispatchSyntheticProviderForTest } from './test-support/provider-manager-synthetic-dispatch'
import type { AIProvider, ChatParams, ProviderConfig } from './types'
import { createTestProviderConfig } from '../providers/test-support'

function issueTestWorkspaceBinding(sessionId: string, workspacePath = process.cwd()) {
  const resolution = resolveExternalAgentMainWorkspaceBinding({
    sessionId,
    selectors: [workspacePath],
    registeredWorkspaces: [{ id: 'provider-manager-test-workspace', path: workspacePath, sessionId }],
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.binding
}

const OPENAI_CODEX_TEST_CONFIG = createTestProviderConfig({
  provider: 'openai-codex',
  apiKey: undefined,
  authToken: 'test-only-token',
  credentialIdentity: 'oauth:test-openai-codex-account',
  oauthCredentials: {
    provider: 'openai-codex',
    credentialId: 'test-openai-codex-account',
    access: 'test-only-token',
    refresh: 'test-only-refresh',
    expires: 1_900_000_000_000,
  },
  model: 'gpt-test',
})

describe('ProviderManager execution route and protocol selection', () => {
  it.each([
    [undefined, 'openai-responses'],
    ['https://api.openai.com/v1', 'openai-responses'],
    ['https://api.openai.com/v1/', 'openai-responses'],
    ['https://EU.api.openai.com:443/v1/', 'openai-responses'],
    ['https://us.api.openai.com/v1', 'openai-responses'],
    ['https://compatible.example/v1', 'openai-compatible-openai'],
    ['https://us.api.openai.com.compatible.example/v1', 'openai-compatible-openai'],
    ['https://api.openai.com/v1/custom', 'openai-compatible-openai'],
  ])('selects the OpenAI protocol for endpoint %s without migrating custom channels', (baseUrl, expectedName) => {
    const manager = new ProviderManager()
    const route = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-6.2-sol' })!
    if (route.kind !== 'direct_model') throw new Error('Expected direct model route')
    try {
      manager.configureForExecutionRoute(route, {
        sessionId: 'openai-protocol-route',
        providerConfig: createTestProviderConfig({ provider: 'openai', model: 'gpt-6.2-sol', ...(baseUrl ? { baseUrl } : {}) }),
      })
      expect(manager.getSessionProviderName('openai-protocol-route')).toBe(expectedName)
      const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'openai-protocol-route', executionRoute: route })
      expect(lease.model?.capabilities).toMatchObject({ toolCalls: true, reasoning: true })
      lease.release()
    } finally {
      manager.destroyAll()
    }
  })

  it('honors explicit protocol overrides, official allowlists, GLM endpoints, multi-protocol gateways, and protocol adapters', () => {
    const manager = new ProviderManager()
    try {
      for (const [openaiProtocol, name] of [['chat_completions', 'openai-compatible-openai'], ['auto', 'openai-responses']] as const) {
        expect(manager.configureForApiProvider(createTestProviderConfig({
          provider: 'openai', model: 'gpt-4.1', openaiProtocol, baseUrl: 'https://eu.api.openai.com/v1',
        }), 'official-choice')).toBe(true)
        expect(manager.getSessionProviderName('official-choice')).toBe(name)
      }

      const routeWithoutDefault = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-6.2-sol' })!
      manager.configureForExecutionRoute(routeWithoutDefault, {
        sessionId: 'official-without-default',
        providerConfig: createTestProviderConfig({ provider: 'openai', model: undefined }),
      })
      expect(manager.getSessionProviderName('official-without-default')).toBe('openai-responses')

      for (const [provider, baseUrl, openaiProtocol, expectedName] of [
        ['deepseek', 'https://api.deepseek.com', undefined, 'openai-compatible-deepseek'],
        ['deepseek', 'https://api.deepseek.com/v1', 'auto', 'openai-compatible-deepseek'],
        ['deepseek', 'https://api.deepseek.com', 'responses', 'openai-responses'],
        ['deepseek', 'https://api.deepseek.com', 'chat_completions', 'openai-compatible-deepseek'],
        ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'auto', 'openai-responses'],
        ['moonshotai', 'https://api.moonshot.cn/v1', 'auto', 'openai-responses'],
        ['zhipuai', 'https://open.bigmodel.cn/api/paas/v4', 'auto', 'openai-compatible-zhipuai'],
        ['zhipuai', 'https://open.bigmodel.cn/api/v1', 'auto', 'openai-responses'],
        ['deepseek', 'https://relay.example.com/v1', 'auto', 'openai-compatible-deepseek'],
        ['deepseek', 'https://api.deepseek.com', 'anthropic_messages', 'anthropic-messages'],
        ['moonshotai', 'https://api.moonshot.ai/v1', 'anthropic_messages', 'anthropic-messages'],
        ['custom-gateway', 'https://relay.example.com/tenant/v1', 'anthropic_messages', 'anthropic-messages'],
        ['custom-gemini-relay', 'https://relay.example.com/v1beta', 'google_generate_content', 'google-generate-content'],
      ] as const) {
        expect(manager.configureForApiProvider(createTestProviderConfig({
          provider, model: 'test-model', baseUrl, ...(openaiProtocol ? { openaiProtocol } : {}),
        }), `allowlist-${provider}`)).toBe(true)
        expect(manager.getSessionProviderName(`allowlist-${provider}`)).toBe(expectedName)
      }

      // GLM per-model overrides bind to the matching first-party endpoint.
      const glmChat = 'https://open.bigmodel.cn/api/paas/v4'
      const glmResp = 'https://open.bigmodel.cn/api/v1'
      for (const [baseUrl, expectedUrl, protocol, name] of [
        [glmChat, glmResp, 'responses', 'openai-responses'],
        [glmResp, glmChat, 'chat_completions', 'openai-compatible-zhipuai'],
      ] as const) {
        const config = createTestProviderConfig({ provider: 'zhipuai', model: 'glm-5.4', modelProtocols: { 'glm-5.4': protocol } })
        expect(manager.configureForApiProvider({ ...config, baseUrl }, 'override')).toBe(true)
        expect(manager.configureForApiProvider({ ...config, baseUrl: expectedUrl }, 'direct')).toBe(true)
        expect(manager.getSessionProviderName('override')).toBe(name)
        expect(manager.getSessionHarnessCoreModelOwnerIdentity('override')).toBe(manager.getSessionHarnessCoreModelOwnerIdentity('direct'))
      }

      // Multi-protocol custom gateway routing (by_model + per-model override + auto override).
      const zenBase = createTestProviderConfig({ provider: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', openaiProtocol: 'by_model' })
      for (const [model, expectedName] of [
        ['gpt-5.4', 'openai-responses'],
        ['claude-opus-4-6', 'anthropic-messages'],
        ['gemini-4-hydrogen', 'google-generate-content'],
        ['deepseek-reasoner', 'openai-compatible-opencode'],
      ] as const) {
        expect(manager.configureForApiProvider({ ...zenBase, model }, 'zen-session')).toBe(true)
        expect(manager.getSessionProviderName('zen-session')).toBe(expectedName)
      }
      expect(manager.configureForApiProvider({ ...zenBase, model: 'gemini-4-hydrogen', modelProtocols: { 'gemini-4-hydrogen': 'chat_completions' } }, 'zen-session')).toBe(true)
      expect(manager.getSessionProviderName('zen-session')).toBe('openai-compatible-opencode')
      expect(manager.configureForApiProvider({
        ...zenBase, openaiProtocol: 'auto', model: 'my-gemini-alias', modelProtocols: { 'my-gemini-alias': 'google_generate_content' },
      }, 'zen-session')).toBe(true)
      expect(manager.getSessionProviderName('zen-session')).toBe('google-generate-content')

      // Bound protocol adapter overrides wire protocol on that channel only and restores on null.
      const adapterBase = createTestProviderConfig({ provider: 'openai', baseUrl: 'https://eu.api.openai.com/v1', openaiProtocol: 'responses' })
      for (const [protocolAdapterId, name] of [['kit:wire', 'openai-compatible-openai'], [null, 'openai-responses']] as const) {
        expect(manager.configureForApiProvider({ ...adapterBase, protocolAdapterId }, 'bound')).toBe(true)
        expect(manager.getSessionProviderName('bound')).toBe(name)
      }
      expect(manager.configureForApiProvider(createTestProviderConfig({ provider: 'anthropic', baseUrl: 'https://relay.example.com', protocolAdapterId: 'kit:claude-relay' }), 'bound-anthropic')).toBe(true)
      expect(manager.getSessionProviderName('bound-anthropic')).toBe('anthropic-messages')
      expect(() => manager.configureForApiProvider(createTestProviderConfig({ ...adapterBase, provider: 'xai', protocolAdapterId: 'kit:wire' }))).toThrow('does not support')
    } finally { manager.destroyAll() }
  })

  it('trims idle session owners while protecting active, leased, awaiting-persistence, and just-persisted sessions', () => {
    const route = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })!
    if (route.kind !== 'direct_model') throw new Error('expected direct-model route')

    const manager = new ProviderManager()
    for (let index = 0; index < 12; index += 1) {
      manager.configureForExecutionRoute(route, {
        sessionId: `idle-provider-${index}`,
        providerConfig: createTestProviderConfig({ provider: 'deepseek', model: 'deepseek-chat' }),
      })
    }
    manager.trimIdleSessionProviders(4)
    const internals = manager as unknown as {
      sessionProviders: Map<string, AIProvider>
      providers: Map<string, AIProvider>
      providerDispatchReservations: Map<AIProvider, number>
      sessionProvidersAwaitingPersistence: Set<string>
    }
    expect([...internals.sessionProviders.keys()]).toEqual(['idle-provider-8', 'idle-provider-9', 'idle-provider-10', 'idle-provider-11'])
    expect(internals.providers).toHaveLength(4)

    // Protects leased and awaiting-persistence sessions, and treats just-persisted as newest.
    const leasedProvider = internals.sessionProviders.get('idle-provider-8')!
    internals.providerDispatchReservations.set(leasedProvider, 1)
    internals.sessionProvidersAwaitingPersistence.add('idle-provider-9')
    manager.configureForExecutionRoute(route, {
      sessionId: 'idle-provider-9',
      providerConfig: createTestProviderConfig({ provider: 'deepseek', model: 'deepseek-chat', visionCapabilityOverride: 'unsupported' }),
    })
    manager.trimIdleSessionProviders(2)
    expect([...internals.sessionProviders.keys()]).toEqual(['idle-provider-8', 'idle-provider-9'])
    internals.providerDispatchReservations.delete(leasedProvider)
    manager.trimIdleSessionProviders(1, 'idle-provider-9')
    expect([...internals.sessionProviders.keys()]).toEqual(['idle-provider-9'])
    manager.configureForExecutionRoute(route, {
      sessionId: 'idle-provider-newer',
      providerConfig: createTestProviderConfig({ provider: 'deepseek', model: 'deepseek-chat' }),
    })
    manager.trimIdleSessionProviders(1, 'idle-provider-9')
    expect([...internals.sessionProviders.keys()]).toEqual(['idle-provider-9'])
    manager.destroyAll()

    // Protects admitted active dispatch before its first model lease.
    const preparing = 'preparing-turn'
    const finished = 'settled-turn'
    const active = new Set([preparing])
    const activeManager = new ProviderManager({ isSessionDispatchActive: id => active.has(id) })
    const codexRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-test' })!
    if (codexRoute.kind !== 'direct_model') throw new Error('expected direct_model route')
    try {
      for (const sessionId of [preparing, finished]) {
        activeManager.configureForExecutionRoute(codexRoute, { sessionId, providerConfig: OPENAI_CODEX_TEST_CONFIG })
      }
      activeManager.trimIdleSessionProviders(1, finished)
      const lease = activeManager.acquireHarnessCoreSessionModelLease({ sessionId: preparing, executionRoute: codexRoute })
      try { expect(lease.model).toBeDefined() } finally { lease.release() }
      active.delete(preparing)
      activeManager.trimIdleSessionProviders(0, preparing)
      expect(activeManager.getSessionProviderName(preparing)).toBeUndefined()
    } finally { activeManager.destroyAll() }
  })

  it('projects unsupported images, custom vision overrides, and unknown models without mutating canonical history', async () => {
    const runCase = async (input: {
      sessionId: string
      provider: string
      model: string
      baseUrl?: string
      visionCapabilityOverride?: 'supported' | 'unsupported'
      visionMediaTypesOverride?: ProviderConfig['visionMediaTypesOverride']
      images: NonNullable<ChatParams['messages'][number]['images']>
      content: string
    }) => {
      const manager = new ProviderManager()
      const route = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: input.provider, model: input.model })!
      manager.configureForExecutionRoute(route, {
        sessionId: input.sessionId,
        providerConfig: createTestProviderConfig({
          provider: input.provider, model: input.model,
          ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
          ...(input.visionCapabilityOverride ? { visionCapabilityOverride: input.visionCapabilityOverride } : {}),
          ...(input.visionMediaTypesOverride ? { visionMediaTypesOverride: input.visionMediaTypesOverride } : {}),
        }),
      })
      const provider = (manager as unknown as { sessionProviders: Map<string, AIProvider> }).sessionProviders.get(input.sessionId)!
      let received: ChatParams | undefined
      provider.sendMessage = async function* (params) { received = params; yield { type: 'done', content: '' } }
      const canonicalMessages: ChatParams['messages'] = [{ role: 'user', content: input.content, images: input.images }]
      for await (const _chunk of dispatchSyntheticProviderForTest(manager, {
        sessionId: input.sessionId, messages: canonicalMessages, hostExecutionRoute: route,
        hostProviderVisionCapability: 'unsupported', hostProviderImageMediaTypes: [],
        allowedTools: [], capabilityEntries: [], mcpServerAssets: [],
      })) { /* drain */ }
      manager.destroyAll()
      return { received, canonicalMessages }
    }

    const unsupported = await runCase({
      sessionId: 'unsupported-image-session', provider: 'deepseek', model: 'deepseek-chat', visionCapabilityOverride: 'unsupported',
      content: 'Inspect this.', images: [{ type: 'image', mediaType: 'image/png', data: 'cG5n', detail: 'auto' }],
    })
    expect(unsupported.received?.messages).toEqual([{
      role: 'user', content: 'Inspect this.\n\nimage content omitted because you do not support image input',
    }])
    expect(unsupported.canonicalMessages[0]?.images).toHaveLength(1)
    expect(unsupported.canonicalMessages[0]?.content).toBe('Inspect this.')

    const overridden = await runCase({
      sessionId: 'custom-vision-override-session', provider: 'custom', model: 'vision-model', baseUrl: 'https://models.example.test/v1',
      visionCapabilityOverride: 'supported', visionMediaTypesOverride: ['image/png'],
      content: 'Inspect both.',
      images: [{ type: 'image', mediaType: 'image/png', data: 'cG5n', detail: 'auto' }, { type: 'image', mediaType: 'image/webp', data: 'd2VicA==', detail: 'auto' }],
    })
    expect(overridden.received?.hostProviderVisionCapability).toBe('supported')
    expect(overridden.received?.hostProviderImageMediaTypes).toEqual(['image/png'])
    expect(overridden.received?.messages[0]?.images).toHaveLength(1)
    expect(overridden.received?.messages[0]?.content).toContain('image content omitted because you do not support image input')
    expect(overridden.received).not.toHaveProperty('hostOpenAICompatibleProviderTranscript')

    const unknown = await runCase({
      sessionId: 'custom-unknown-vision-session', provider: 'custom', model: 'future-vision-model', baseUrl: 'https://models.example.test/v1',
      content: 'Inspect this.', images: [{ type: 'image', mediaType: 'image/png', data: 'cG5n', detail: 'auto' }],
    })
    expect(unknown.received?.hostProviderVisionCapability).toBe('unknown')
    expect(unknown.received?.hostProviderImageMediaTypes).toContain('image/png')
    expect(unknown.received?.messages[0]?.images).toHaveLength(1)
    expect(unknown.received?.messages[0]?.content).toBe('Inspect this.')
  })

  it('enforces read-only compaction transcript projection and rejects structurally forged compaction policies', async () => {
    for (const [providerId, model, bindingField] of [
      ['openai', 'gpt-test', null],
      ['xai', 'grok-test', 'hostOpenAIResponsesProviderTranscript'],
    ] as const) {
      const runtimeSessionId = `context-compaction:${providerId}`
      const parentSessionId = `parent-${providerId}-session`
      const manager = new ProviderManager()
      const route = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: providerId, model })!
      manager.configureForExecutionRoute(route, { sessionId: runtimeSessionId, providerConfig: createTestProviderConfig({ provider: providerId, model }) })
      const provider = (manager as unknown as { sessionProviders: Map<string, AIProvider> }).sessionProviders.get(runtimeSessionId)!
      let received: ChatParams | undefined
      provider.sendMessage = async function* (params) { received = params; yield { type: 'done', content: '' } }

      for await (const _chunk of dispatchSyntheticProviderForTest(manager, {
        sessionId: runtimeSessionId, messages: [{ role: 'user', content: 'compact parent history' }], hostExecutionRoute: route,
        allowedTools: [], capabilityEntries: [], mcpServerAssets: [],
        hostPromptCacheKeySessionId: parentSessionId, hostProviderNativeToolPolicy: issueContextCompactionProviderNativeToolPolicy(),
      })) { /* drain */ }

      expect(received?.sessionId).toBe(runtimeSessionId)
      if (bindingField === null) {
        expect(received).not.toHaveProperty('hostOpenAICompatibleProviderTranscript')
      } else {
        const binding = received?.[bindingField] as Readonly<{ identity: { sessionId: string; profile: string }; commit(t: unknown): void }> | undefined
        expect(binding?.identity.sessionId).toBe(parentSessionId)
        expect(binding?.identity.profile).toContain('|vision-projection@3:')
        expect(() => binding?.commit({})).toThrow('Context compaction transcript projection is read-only.')
      }

      // Forged compaction policy must remain isolated to the runtime session.
      if (bindingField !== null) {
        for await (const _chunk of dispatchSyntheticProviderForTest(manager, {
          sessionId: runtimeSessionId, messages: [{ role: 'user', content: 'must remain isolated' }], hostExecutionRoute: route,
          allowedTools: [], capabilityEntries: [], mcpServerAssets: [],
          hostPromptCacheKeySessionId: 'forged-parent-session',
          hostProviderNativeToolPolicy: Object.freeze({ mode: 'disabled', scope: 'context-compaction' }) as NonNullable<ChatParams['hostProviderNativeToolPolicy']>,
        })) { /* drain */ }
        expect(received?.hostOpenAIResponsesProviderTranscript?.identity.sessionId).toBe(runtimeSessionId)
      }
      manager.destroyAll()
    }
  })

  it('admits keyless local endpoints, verifies Core model contracts, and rejects misconfigured/legacy direct routes', async () => {
    const manager = new ProviderManager()
    const endpoint = 'http://localhost:11434/v1'
    const localRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'local-11434', model: 'llama3.2' })!
    try {
      manager.configureForExecutionRoute(localRoute, {
        sessionId: 'keyless-local',
        providerConfig: createTestProviderConfig({ provider: 'local-11434', apiKey: undefined, keyless: true, baseUrl: endpoint, model: 'llama3.2' }),
      })
      expect(manager.getSessionProviderName('keyless-local')).toBe('openai-compatible-local-11434')
      expect(() => manager.configureForExecutionRoute(localRoute, {
        sessionId: 'unmarked-local', providerConfig: createTestProviderConfig({ provider: 'local-11434', apiKey: undefined, baseUrl: endpoint, model: 'llama3.2' }),
      })).toThrow('Direct model provider could not be configured: local-11434')

      const keylessIdentity = createOpenAICompatibleProviderCredentialKeyId({ provider: 'local-11434', endpoint, authenticationMethod: 'none' })
      expect(keylessIdentity).toMatch(/^sha256:[a-f0-9]{64}$/)
      expect(keylessIdentity).not.toBe(createOpenAICompatibleProviderCredentialKeyId({
        provider: 'local-11434', endpoint, authenticationMethod: 'bearer_api_key', credential: 'local-server-token',
      }))

      // Direct-model providers expose host_full ownership and raw HarnessModel tool capabilities.
      for (const [providerId, model, baseUrl] of [
        ['anthropic', 'claude-test', undefined],
        ['xai', 'grok-test', undefined],
        ['openai', 'gpt-test', undefined],
        ['deepseek', 'deepseek-chat', undefined],
        ['google', 'gemini-test', undefined],
        ['custom', 'custom-model', 'https://models.example.test/v1'],
      ] as const) {
        const sessionId = `${providerId}-core-session`
        const route = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: providerId, model })!
        manager.configureForExecutionRoute(route, {
          sessionId, providerConfig: createTestProviderConfig({ provider: providerId, model, ...(baseUrl ? { baseUrl } : {}) }),
        })
        expect(manager.getSessionContextHistoryOwnership(sessionId)).toBe('host_full')
        expect(manager.hasSessionHarnessCoreModel(sessionId)).toBe(true)
        expect(manager.hasSessionHarnessCoreToolModel(sessionId)).toBe(true)
      }

      // OpenAI Codex OAuth exposes Core model; external agents & missing sessions fail closed.
      const codexRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-test' })!
      if (codexRoute.kind !== 'direct_model') throw new Error('expected direct_model route')
      manager.configureForExecutionRoute(codexRoute, { sessionId: 'codex-core', providerConfig: OPENAI_CODEX_TEST_CONFIG })
      expect(manager.hasSessionHarnessCoreModel('codex-core')).toBe(true)
      expect(manager.hasSessionHarnessCoreToolModel('codex-core')).toBe(true)

      const extRoute = resolveExecutionRoute({ backendType: 'codex', model: 'gpt-test' })!
      manager.configureForExecutionRoute(extRoute, { sessionId: 'external-session' })
      expect(manager.getSessionContextHistoryOwnership('external-session')).toBe('provider_thread')
      expect(manager.getSessionContextHistoryOwnership('unknown-session')).toBe('provider_thread')
      for (const sessionId of ['external-session', 'missing-session']) {
        expect(manager.hasSessionHarnessCoreModel(sessionId)).toBe(false)
        expect(manager.hasSessionHarnessCoreToolModel(sessionId)).toBe(false)
      }

      // Config validation errors: missing providerConfig, provider mismatch, empty key.
      const openaiRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-test' })!
      if (openaiRoute.kind !== 'direct_model') throw new Error('expected direct_model route')
      expect(() => manager.configureForExecutionRoute(openaiRoute, { sessionId: 'absent' }))
        .toThrow('Direct model route requires a Host-resolved provider config')
      expect(() => manager.configureForExecutionRoute(openaiRoute, { providerConfig: createTestProviderConfig({ provider: 'xai', model: 'grok-4.5' }) }))
        .toThrow('Direct model route/provider mismatch')
      expect(() => manager.configureForExecutionRoute(openaiRoute, { sessionId: 'empty', providerConfig: createTestProviderConfig({ provider: 'openai', apiKey: '', model: 'gpt-test' }) }))
        .toThrow('Direct model provider could not be configured')

      // Ordinary direct routes (including Codex) reject legacy sendRoutedMessage dispatch.
      for (const [sessionId, route] of [['openai-core-session', openaiRoute], ['codex-core', codexRoute]] as const) {
        const provider = (manager as unknown as { sessionProviders: Map<string, AIProvider> }).sessionProviders.get(sessionId)!
        let invoked = false
        provider.sendMessage = async function* () { invoked = true; yield { type: 'done', content: '' } }
        const chunks = []
        for await (const chunk of manager.sendRoutedMessage({
          sessionId, messages: [{ role: 'user', content: 'must enter Harness Core' }], hostExecutionRoute: route,
        })) chunks.push(chunk)
        expect(chunks).toEqual([{
          type: 'error', code: 'legacy_direct_model_dispatch_forbidden',
          content: 'Ordinary direct-model turns must dispatch through Harness Core; legacy Provider dispatch was rejected before Provider invocation.',
        }])
        expect(invoked).toBe(false)
      }

      // Raw-only provider forced through synthetic legacy seam fails closed and clears reservations.
      const internals = manager as unknown as {
        sessionProviders: Map<string, AIProvider>
        inFlightProviders: Map<string, AIProvider>
        providerDispatchReservations: Map<AIProvider, number>
      }
      const anthropicProvider = internals.sessionProviders.get('anthropic-core-session')!
      expect(anthropicProvider).not.toHaveProperty('sendMessage')
      const rawOnlyChunks = []
      for await (const chunk of dispatchSyntheticProviderForTest(manager, {
        sessionId: 'anthropic-core-session', messages: [{ role: 'user', content: 'fail closed' }],
        hostExecutionRoute: resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'anthropic', model: 'claude-test' })!,
        allowedTools: [], capabilityEntries: [], mcpServerAssets: [],
      })) rawOnlyChunks.push(chunk)
      expect(rawOnlyChunks).toEqual([{
        type: 'error', code: 'legacy_provider_dispatch_unavailable',
        content: 'This Provider exposes only a raw Harness Core model; legacy chat dispatch is unavailable.',
      }])
      expect(internals.inFlightProviders.has('anthropic-core-session')).toBe(false)
      expect(internals.providerDispatchReservations.has(anthropicProvider)).toBe(false)

      // Unconfigured route rejects before reaching any provider.
      const unconfiguredChunks = []
      for await (const chunk of manager.sendRoutedMessage({
        sessionId: 'unconfigured-route-session', messages: [{ role: 'user', content: 'nope' }], hostExecutionRoute: openaiRoute,
      })) unconfiguredChunks.push(chunk)
      expect(unconfiguredChunks).toEqual([{
        type: 'error', code: 'provider_execution_route_mismatch',
        content: '主进程执行路由与已配置 Provider 不一致；请求已在 Provider 调用前终止。',
      }])
    } finally { manager.destroyAll() }
  })

  it('enforces external-agent route matching, workspace binding, tool stripping, and path replacement continuity', async () => {
    const manager = new ProviderManager()
    const codexRoute = resolveExecutionRoute({ backendType: 'codex', model: 'gpt-5.6' })!
    const claudeRoute = resolveExecutionRoute({ backendType: 'claude_code', model: 'claude-opus' })!
    if (codexRoute.kind !== 'external_agent' || claudeRoute.kind !== 'external_agent') throw new Error('expected external-agent routes')
    try {
      manager.configureForExecutionRoute(codexRoute, { sessionId: 'route-session' })
      const mismatch = []
      for await (const chunk of manager.sendRoutedMessage({
        sessionId: 'route-session', messages: [{ role: 'user', content: 'x' }], hostExecutionRoute: claudeRoute,
      })) mismatch.push(chunk)
      expect(mismatch).toEqual([{
        type: 'error', code: 'provider_execution_route_mismatch',
        content: '主进程执行路由与已配置 Provider 不一致；请求已在 Provider 调用前终止。',
      }])

      const missingBinding = []
      for await (const chunk of manager.sendRoutedMessage({
        sessionId: 'route-session', messages: [{ role: 'user', content: 'x' }], cwd: 'D:\\renderer-controlled', hostExecutionRoute: codexRoute,
      })) missingBinding.push(chunk)
      expect(missingBinding).toEqual([{
        type: 'error', code: 'external_agent_workspace_binding_required',
        content: 'External agent execution requires a current exact Main-issued workspace binding.',
      }])

      // Projects canonical cwd without Host tools or MCP assets.
      let received: ChatParams | undefined
      const provider: AIProvider = {
        name: 'test-external-runtime', contextHistoryOwnership: 'provider_thread',
        async *sendMessage(params) { received = params; yield { type: 'done', content: '' } }, stop() {},
      }
      const internals = manager as unknown as { activeProvider: AIProvider | null; sessionProviders: Map<string, AIProvider> }
      internals.activeProvider = provider
      internals.sessionProviders.set('route-session', provider)
      const binding = issueTestWorkspaceBinding('route-session')
      const chunks = []
      for await (const chunk of manager.sendRoutedMessage({
        sessionId: 'route-session', messages: [{ role: 'user', content: 'inspect' }],
        cwd: binding.canonicalPath, hostWorkspacePath: binding.canonicalPath, hostWorkspaceBinding: binding, hostExecutionRoute: codexRoute,
        allowedTools: ['run_command'], capabilityEntries: [{ id: 'run_command', name: 'run_command' }] as never,
        mcpServerAssets: [{ id: 'renderer-mcp' }] as never, hostRuntimeCapabilityExecutor: async () => { throw new Error('must not run') },
      })) chunks.push(chunk)
      expect(chunks).toEqual([{ type: 'done', content: '' }])
      expect(received?.cwd).toBe(binding.canonicalPath)
      expect(received?.hostWorkspaceBinding).toBe(binding)
      expect(received?.allowedTools).toEqual([])
      expect(received?.capabilityEntries).toEqual([])
      expect(received?.mcpServerAssets).toBeUndefined()
      expect(received?.hostRuntimeCapabilityExecutor).toBeUndefined()

      // Keeps exact path binding valid when directory is replaced on disk.
      const container = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-provider-manager-cwd-'))
      const workspacePath = path.join(container, 'workspace')
      fs.mkdirSync(workspacePath)
      try {
        const replacedSession = 'external-replaced-workspace-session'
        const replacedBinding = issueTestWorkspaceBinding(replacedSession, workspacePath)
        manager.configureForExecutionRoute(codexRoute, { sessionId: replacedSession })
        internals.sessionProviders.set(replacedSession, provider)
        fs.rmSync(workspacePath, { recursive: true, force: false })
        fs.mkdirSync(workspacePath)
        received = undefined
        const replacedChunks = []
        for await (const chunk of manager.sendRoutedMessage({
          sessionId: replacedSession, messages: [{ role: 'user', content: 'run' }],
          cwd: replacedBinding.canonicalPath, hostWorkspacePath: replacedBinding.canonicalPath,
          hostWorkspaceBinding: replacedBinding, hostExecutionRoute: codexRoute,
        })) replacedChunks.push(chunk)
        expect(replacedChunks).toEqual([{ type: 'done', content: '' }])
        expect((received as ChatParams | undefined)?.cwd).toBe(replacedBinding.canonicalPath)
      } finally {
        fs.rmSync(container, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      }
    } finally { manager.destroyAll() }
  })

  it('passes a private dispatch AbortSignal that relays caller aborts and enforces Reviewer native credentials', async () => {
    const reviewerManager = new ProviderManager({
      approvalReviewerProviderTransportPolicy: issueApprovalReviewerProviderTransportPolicy(),
    })
    expect(reviewerManager.configureForApiProvider(createTestProviderConfig({ provider: 'anthropic', apiKey: undefined, model: 'claude-sonnet-4-6' }), 'missing-cred')).toBe(false)
    expect(reviewerManager.configureForApiProvider(createTestProviderConfig({ provider: 'anthropic', apiKey: 'reviewer-key', model: 'claude-sonnet-4-6' }), 'with-cred')).toBe(true)
    expect(reviewerManager.getSessionProviderName('with-cred')).toBe('anthropic-messages')
    reviewerManager.destroyAll()

    const captures: ChatParams[] = []
    const provider: AIProvider = {
      name: 'signal-isolation-provider',
      contextHistoryOwnership: 'host_full',
      async *sendMessage(params) {
        captures.push(params)
        yield { type: 'metadata', content: '', meta: { source: 'signal-test' } }
        yield { type: 'done', content: '', finishReason: 'stop' }
      },
      stop: vi.fn(),
    }
    const manager = new ProviderManager()
    const internals = manager as unknown as {
      activeProvider: AIProvider | null
      sessionProviders: Map<string, AIProvider>
      nativeExecutionProviders: WeakSet<AIProvider>
    }
    internals.activeProvider = provider
    internals.sessionProviders.set('signal-root-session', provider)
    internals.nativeExecutionProviders.add(provider)

    const callerController = new AbortController()
    const stream = dispatchSyntheticProviderForTest(manager, {
      messages: [{ role: 'user', content: 'Keep open.' }],
      sessionId: 'signal-root-session',
      allowedTools: [],
      signal: callerController.signal,
    })
    await expect(stream.next()).resolves.toMatchObject({ done: false, value: { type: 'metadata' } })
    const effectiveSignal = captures[0]?.signal
    expect(effectiveSignal).toBeInstanceOf(AbortSignal)
    expect(effectiveSignal).not.toBe(callerController.signal)
    expect(effectiveSignal?.aborted).toBe(false)
    callerController.abort()
    expect(effectiveSignal?.aborted).toBe(true)
    await stream.return(undefined)
    manager.destroyAll()
  })
})

describe('routed chat params, native tool policy, and Reviewer final-output schema', () => {
  it('physically removes external runtime settings from Direct Model dispatch', () => {
    const route = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai' })!
    const params = bindChatParamsToExecutionRoute({
      messages: [{ role: 'user', content: 'hello' }],
      externalAgentConfig: { runtimeId: 'codex', reasoningLevel: 'high' },
    }, route)
    expect(params.hostExecutionRoute).toBe(route)
    expect(params).not.toHaveProperty('externalAgentConfig')
  })

  it('recognizes only issued native-tool policies and rejects forged compaction identities', () => {
    expect(isProviderNativeToolsDisabled(issueSelectionAiProviderNativeToolPolicy())).toBe(true)
    expect(isProviderNativeToolsDisabled(issueContextCompactionProviderNativeToolPolicy())).toBe(true)
    expect(isProviderNativeToolsDisabled({ mode: 'reviewer-read-only', scope: 'approval-reviewer' })).toBe(false)
    expect(resolveHostPromptCacheKeySessionId({
      sessionId: 'isolated-runtime',
      hostPromptCacheKeySessionId: 'parent-session',
      hostProviderNativeToolPolicy: issueContextCompactionProviderNativeToolPolicy(),
    })).toBe('parent-session')
    expect(resolveHostPromptCacheKeySessionId({
      sessionId: 'isolated-runtime',
      hostPromptCacheKeySessionId: 'forged-parent',
      hostProviderNativeToolPolicy: { mode: 'disabled', scope: 'context-compaction' },
    })).toBe('isolated-runtime')
  })

  it('issues the frozen strict Reviewer final-output schema and rejects structurally identical clones', () => {
    const contract = issueHbsApprovalReviewerFinalOutputSchema()
    expect(contract).toEqual({
      owner: 'approval-reviewer',
      name: 'hbs_approval_review',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          risk_level: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          user_authorization: { type: 'string', enum: ['unknown', 'low', 'medium', 'high'] },
          outcome: { type: 'string', enum: ['allow', 'deny'] },
          rationale: { type: 'string' },
        },
        required: ['outcome'],
      },
    })
    expect(Object.isFrozen(contract)).toBe(true)
    expect(Object.isFrozen(contract.schema)).toBe(true)
    expect(Object.isFrozen(contract.schema.properties)).toBe(true)
    expect(isIssuedHbsApprovalReviewerFinalOutputSchema(contract)).toBe(true)
    expect(isIssuedHbsApprovalReviewerFinalOutputSchema({ ...contract, schema: { ...contract.schema } })).toBe(false)
  })
})
