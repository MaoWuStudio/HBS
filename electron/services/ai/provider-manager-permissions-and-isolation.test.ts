// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const capabilityExecutorMock = vi.hoisted(() => ({
  active: false,
  fn: vi.fn(),
}))

vi.mock('../tools/permissions/session-security-instance', async () => (
  await import('../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock().electronMock)

vi.mock('../persistence/database/app-database', async importOriginal => ({
  ...await importOriginal<typeof import('../persistence/database/app-database')>(),
  getMessages: vi.fn(() => []),
}))

vi.mock('../harness/runtime-control/runtime-capability-executor', async importOriginal => {
  const actual = await importOriginal<typeof import('../harness/runtime-control/runtime-capability-executor')>()
  return {
    ...actual,
    executeCapability: (...args: Parameters<typeof actual.executeCapability>) => (
      capabilityExecutorMock.active
        ? capabilityExecutorMock.fn(...args)
        : actual.executeCapability(...args)
    ),
  }
})

import type { HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import {
  createPrecommittedProviderAssistantMessageID,
  createProviderToolInvocationSource,
} from '@shared/providers/providerToolInvocationSource'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import {
  createHbsToolInvocationDigest,
  isIssuedHbsBaselineToolExecutionGrant,
} from '../tools/permissions/baseline-tool-execution-grant'
import { HBS_RUN_COMMAND_CAPABILITY_ID } from '../tools/permissions/tool-orchestrator'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../tools/permissions/test-support/create-turn-permission-state'
import { issueMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import type {
  AIProvider,
  ChatChunk,
  ChatParams,
  HostRuntimeCapabilityExecution,
  HostRuntimeCapabilityRejection,
  ProviderConfig,
} from './types'
import { ProviderManager } from './provider-manager'
import { dispatchSyntheticProviderForTest } from './test-support/provider-manager-synthetic-dispatch'
import { createTestHarnessModelRequest, createTestProviderConfig, userTextMessage } from '../providers/test-support'

async function drain<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = []
  for await (const item of stream) items.push(item)
  return items
}

describe('ProviderManager Direct API provider owner isolation', () => {
  interface MutableDirectProvider extends AIProvider {
    updateConfig(config: ProviderConfig): void
    destroy?: () => void
  }

  interface ProviderManagerState {
    providers: Map<string, AIProvider>
    sessionProviders: Map<string, AIProvider>
    sessionExecutionRoutes: Map<string, unknown>
    inFlightProviders: Map<string, AIProvider>
    inFlightProviderCounts: Map<string, Map<AIProvider, number>>
    providerDispatchReservations: Map<AIProvider, number>
    providerSessionOwnerIds: WeakMap<AIProvider, string>
    directApiProviderConfigs: WeakMap<AIProvider, Readonly<Record<string, unknown>>>
    nativeExecutionProviders: WeakSet<AIProvider>
  }

  interface DirectProviderCase {
    label: string
    provider: 'anthropic' | 'openai' | 'xai' | 'minimax'
  }

  const DIRECT_PROVIDER_CASES: readonly DirectProviderCase[] = [
    { label: 'Anthropic Messages', provider: 'anthropic' },
    { label: 'MiniMax Messages', provider: 'minimax' },
    { label: 'OpenAI-compatible', provider: 'openai' },
    { label: 'xAI Responses', provider: 'xai' },
  ]

  const managerState = (manager: ProviderManager) => manager as unknown as ProviderManagerState

  const providerVariant = (provider: DirectProviderCase['provider'], suffix: 'a' | 'b') => ({
    provider,
    apiKey: `credential-${suffix}`,
    baseUrl: `https://${provider}-${suffix}.example/v1`,
    model: `${provider}-model-${suffix}`,
    temperature: suffix === 'a' ? 0.1 : 0.7,
    maxTokens: suffix === 'a' ? 1_024 : 2_048,
  })

  const CODEX_OAUTH_BASE = createTestProviderConfig({
    provider: 'openai-codex',
    apiKey: undefined,
    model: 'gpt-5.6-sol',
    baseUrl: 'https://chatgpt.com/backend-api',
    authToken: 'codex-access-a',
    credentialIdentity: 'oauth:codex-account-a',
    oauthCredentials: {
      provider: 'openai-codex',
      credentialId: 'codex-account-a',
      accountId: 'display-codex-account-a',
      access: 'codex-access-a',
      refresh: 'codex-refresh-a',
      expires: 1_900_000_000_000,
    },
    maxTokens: 4_096,
    streamIdleTimeoutMs: 30_000,
  })

  function requireSessionProvider(manager: ProviderManager, sessionId: string): MutableDirectProvider {
    const provider = managerState(manager).sessionProviders.get(sessionId)
    if (!provider) throw new Error(`Missing provider for ${sessionId}`)
    return provider as MutableDirectProvider
  }

  function markProviderInFlight(manager: ProviderManager, sessionId: string, provider: AIProvider) {
    const state = managerState(manager)
    state.inFlightProviders.set(sessionId, provider)
    state.inFlightProviderCounts.set(sessionId, new Map([[provider, 1]]))
  }

  function clearSyntheticInFlightState(manager: ProviderManager, sessionId: string) {
    const state = managerState(manager)
    state.inFlightProviders.delete(sessionId)
    state.inFlightProviderCounts.delete(sessionId)
  }

  function observeDestroy(provider: MutableDirectProvider) {
    if (provider.destroy) return vi.spyOn(provider, 'destroy')
    const destroy = vi.fn()
    provider.destroy = destroy
    return destroy
  }

  beforeEach(() => {
    capabilityExecutorMock.active = false
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    [undefined, undefined, 'anthropic-messages'],
    ['https://api.minimax.cn/anthropic', undefined, 'anthropic-messages'],
    ['https://api.minimax.io/v1', undefined, 'openai-compatible-minimax'],
    [undefined, 'chat_completions', 'openai-compatible-minimax'],
  ] as const)('selects the MiniMax transport for %s and %s', (baseUrl, openaiProtocol, expected) => {
    const manager = new ProviderManager()
    try {
      manager.configureForApiProvider(createTestProviderConfig({ provider: 'minimax', apiKey: 'fixture', baseUrl, openaiProtocol }), 'minimax')
      expect(requireSessionProvider(manager, 'minimax').name).toBe(expected)
    } finally {
      manager.destroyAll()
    }
  })

  it.each(DIRECT_PROVIDER_CASES)(
    '$label pins credentials through the public session model lease until release',
    async ({ provider }) => {
      const manager = new ProviderManager()
      const sessionId = `${provider}-leased-session`
      const otherSessionId = `${provider}-other-session`
      const config = createTestProviderConfig(providerVariant(provider, 'a'))
      const route = Object.freeze({
        kind: 'direct_model' as const,
        backendType: 'native_agent' as const,
        providerId: provider,
        modelId: config.model,
        authOwner: 'host' as const,
      })
      manager.configureForExecutionRoute(route, { providerConfig: config, sessionId })
      const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute: route })
      try {
        const model = lease.model
        if (!model) throw new Error('Expected a raw session model lease')
        const collectEvents = async (request: HarnessModelRequest) => drain<HarnessModelEvent>(model.stream(request))
        const request = createTestHarnessModelRequest({
          sessionId,
          turnId: 'turn-public-lease',
          modelId: undefined,
          messages: [userTextMessage('hello')],
          cacheHint: { key: 'public-session-lease', stablePrefixMessageCount: 0 },
        })
        const changedCredentialConfig = { ...config, apiKey: 'changed-credential' }
        manager.configureForExecutionRoute(route, { providerConfig: changedCredentialConfig, sessionId: otherSessionId })
        const otherOwner = manager.getSessionHarnessCoreModelOwnerIdentity(otherSessionId)
        expect(otherOwner).not.toBe(lease.ownerIdentity)
        expect(() => manager.configureForExecutionRoute(route, {
          providerConfig: changedCredentialConfig,
          sessionId,
        })).toThrow('provider could not be configured')
        expect(manager.getSessionHarnessCoreModelOwnerIdentity(sessionId)).toBe(lease.ownerIdentity)
        expect(manager.acquireHarnessCoreSessionModelLease({
          sessionId,
          executionRoute: { ...route, modelId: 'different-model' },
        })).toMatchObject({ error: { code: 'provider_execution_route_mismatch' } })
        await expect(collectEvents({ ...request, sessionId: otherSessionId })).resolves.toEqual([
          expect.objectContaining({ type: 'error', code: 'harness_core_model_boundary_rejected' }),
        ])
        await expect(collectEvents({ ...request, modelId: 'different-model' })).resolves.toEqual([
          expect.objectContaining({ type: 'error', code: 'harness_core_model_boundary_rejected' }),
        ])

        lease.release()
        await expect(collectEvents(request)).resolves.toEqual([
          expect.objectContaining({ type: 'error', code: 'harness_core_model_lease_released' }),
        ])
        manager.configureForExecutionRoute(route, { providerConfig: changedCredentialConfig, sessionId })
        expect(manager.getSessionHarnessCoreModelOwnerIdentity(sessionId)).not.toBe(lease.ownerIdentity)
        expect(manager.getSessionHarnessCoreModelOwnerIdentity(otherSessionId)).toBe(otherOwner)
      } finally {
        lease.release()
        manager.destroyAll()
      }
    },
  )

  it.each(DIRECT_PROVIDER_CASES)(
    '$label keeps a different session configuration on a distinct mutable owner',
    ({ provider }) => {
      const manager = new ProviderManager()
      const sessionA = `${provider}-owner-session-a`
      const sessionB = `${provider}-owner-session-b`
      expect(manager.configureForApiProvider(createTestProviderConfig(providerVariant(provider, 'a')), sessionA)).toBe(true)
      const providerA = requireSessionProvider(manager, sessionA)
      const ownerIdentityA = manager.getSessionHarnessCoreModelOwnerIdentity(sessionA)
      const ownerConfigA = managerState(manager).directApiProviderConfigs.get(providerA)
      markProviderInFlight(manager, sessionA, providerA)
      const updateA = vi.spyOn(providerA, 'updateConfig')
      const destroyA = observeDestroy(providerA)

      expect(manager.configureForApiProvider(createTestProviderConfig(providerVariant(provider, 'b')), sessionB)).toBe(true)
      const providerB = requireSessionProvider(manager, sessionB)
      const ownerIdentityB = manager.getSessionHarnessCoreModelOwnerIdentity(sessionB)

      expect(providerB).not.toBe(providerA)
      expect(ownerIdentityA).toMatch(/^hbs-direct-model-owner-v1:[a-f0-9]{64}$/u)
      expect(ownerIdentityB).toMatch(/^hbs-direct-model-owner-v1:[a-f0-9]{64}$/u)
      expect(ownerIdentityB).not.toBe(ownerIdentityA)
      expect(updateA).not.toHaveBeenCalled()
      expect(destroyA).not.toHaveBeenCalled()
      expect(managerState(manager).directApiProviderConfigs.get(providerA)).toBe(ownerConfigA)
      expect(managerState(manager).providerSessionOwnerIds.get(providerA)).toBe(sessionA)
      expect(managerState(manager).providerSessionOwnerIds.get(providerB)).toBe(sessionB)
      expect([...managerState(manager).providers.values()]).toEqual(expect.arrayContaining([providerA, providerB]))

      clearSyntheticInFlightState(manager, sessionA)
      manager.destroyAll()
    },
  )

  it('pins OpenAI Codex to a stable OAuth owner while allowing token rotation and separating principals', () => {
    const manager = new ProviderManager()
    const sessionId = 'openai-codex-stable-oauth-owner'
    expect(manager.configureForApiProvider(CODEX_OAUTH_BASE, sessionId)).toBe(true)
    const owner = requireSessionProvider(manager, sessionId)
    const state = managerState(manager)
    const ownerIdentity = manager.getSessionHarnessCoreModelOwnerIdentity(sessionId)
    const update = vi.spyOn(owner, 'updateConfig')
    const ownerConfig = state.directApiProviderConfigs.get(owner)

    expect(state.nativeExecutionProviders.has(owner)).toBe(true)
    expect(ownerIdentity).toMatch(/^hbs-direct-model-owner-v1:[a-f0-9]{64}$/u)
    expect(ownerConfig).toEqual(expect.objectContaining({
      toolCallReferenceProtocol: 'openai-responses',
      provider: 'openai-codex',
      model: 'gpt-5.6-sol',
      credentialKeyId: 'oauth:codex-account-a',
    }))
    expect(ownerConfig).not.toHaveProperty('legacyTranscriptProtocol')

    markProviderInFlight(manager, sessionId, owner)
    const rotatedConfig = createTestProviderConfig({
      ...CODEX_OAUTH_BASE,
      authToken: 'codex-access-rotated',
      oauthCredentials: {
        ...CODEX_OAUTH_BASE.oauthCredentials!,
        access: 'codex-access-rotated',
        refresh: 'codex-refresh-rotated',
        expires: 1_950_000_000_000,
      },
    })
    expect(manager.configureForApiProvider(rotatedConfig, sessionId)).toBe(true)
    expect(requireSessionProvider(manager, sessionId)).toBe(owner)
    expect(manager.getSessionHarnessCoreModelOwnerIdentity(sessionId)).toBe(ownerIdentity)
    expect(update).toHaveBeenCalledOnce()
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      authToken: 'codex-access-rotated',
      credentialIdentity: 'oauth:codex-account-a',
    }))
    expect(state.directApiProviderConfigs.get(owner)).toEqual({ ...ownerConfig, policyConfig: rotatedConfig })

    expect(manager.configureForApiProvider(createTestProviderConfig({
      ...rotatedConfig,
      model: 'gpt-5.6-terra',
    }), sessionId)).toBe(false)
    expect(requireSessionProvider(manager, sessionId)).toBe(owner)
    expect(update).toHaveBeenCalledOnce()

    clearSyntheticInFlightState(manager, sessionId)

    const sessionB = 'openai-codex-oauth-owner-b'
    expect(manager.configureForApiProvider(createTestProviderConfig({
      ...CODEX_OAUTH_BASE,
      authToken: 'codex-access-b',
      credentialIdentity: 'oauth:codex-account-b',
      oauthCredentials: {
        ...CODEX_OAUTH_BASE.oauthCredentials!,
        credentialId: 'codex-account-b',
        accountId: 'display-codex-account-b',
        access: 'codex-access-b',
        refresh: 'codex-refresh-b',
      },
    }), sessionB)).toBe(true)
    expect(requireSessionProvider(manager, sessionId)).not.toBe(requireSessionProvider(manager, sessionB))
    expect(ownerIdentity).not.toBe(manager.getSessionHarnessCoreModelOwnerIdentity(sessionB))
    manager.destroyAll()
  })

  it.each([
    ['an auth token without OAuth credentials', createTestProviderConfig({ provider: 'openai-codex', apiKey: undefined, authToken: 'token-only', model: 'gpt-5.6-sol' })],
    ['a mismatched credential identity', createTestProviderConfig({ ...CODEX_OAUTH_BASE, credentialIdentity: 'oauth:different-account' })],
    ['a mismatched access token alias', createTestProviderConfig({ ...CODEX_OAUTH_BASE, authToken: 'different-access' })],
    ['credentials for a different OAuth provider', createTestProviderConfig({
      ...CODEX_OAUTH_BASE,
      oauthCredentials: { ...CODEX_OAUTH_BASE.oauthCredentials!, provider: 'xai' as const },
    })],
  ])('rejects OpenAI Codex config with %s', (_label, config) => {
    const manager = new ProviderManager()
    const sessionId = 'openai-codex-invalid-oauth-owner'
    expect(manager.configureForApiProvider(config, sessionId)).toBe(false)
    expect(managerState(manager).sessionProviders.has(sessionId)).toBe(false)
    expect(manager.getSessionHarnessCoreModelOwnerIdentity(sessionId)).toBeUndefined()
    manager.destroyAll()
  })

  it.each(DIRECT_PROVIDER_CASES)(
    '$label rejects an in-flight owner reconfiguration but reuses an identical runtime config',
    ({ provider }) => {
      const manager = new ProviderManager()
      const sessionId = `${provider}-in-flight-owner`
      const configA = createTestProviderConfig(providerVariant(provider, 'a'))
      expect(manager.configureForApiProvider(configA, sessionId)).toBe(true)
      const owner = requireSessionProvider(manager, sessionId)
      const ownerConfig = managerState(manager).directApiProviderConfigs.get(owner)
      markProviderInFlight(manager, sessionId, owner)
      const update = vi.spyOn(owner, 'updateConfig')
      const destroy = observeDestroy(owner)

      expect(manager.configureForApiProvider(createTestProviderConfig(providerVariant(provider, 'b')), sessionId)).toBe(false)
      expect(requireSessionProvider(manager, sessionId)).toBe(owner)
      expect(managerState(manager).directApiProviderConfigs.get(owner)).toBe(ownerConfig)
      expect(update).not.toHaveBeenCalled()
      expect(destroy).not.toHaveBeenCalled()

      expect(manager.configureForApiProvider({ ...configA }, sessionId)).toBe(true)
      expect(requireSessionProvider(manager, sessionId)).toBe(owner)
      expect(managerState(manager).directApiProviderConfigs.get(owner)).toEqual(ownerConfig)
      expect(update).not.toHaveBeenCalled()
      expect(destroy).not.toHaveBeenCalled()

      clearSyntheticInFlightState(manager, sessionId)
      manager.destroyAll()
    },
  )

  it.each(DIRECT_PROVIDER_CASES)(
    '$label clearSession destroys only the selected session owner',
    ({ provider }) => {
      const manager = new ProviderManager()
      const sessionB = `${provider}-suffix`
      const sessionA = `${provider}-prefix-${sessionB}`
      expect(manager.configureForApiProvider(createTestProviderConfig(providerVariant(provider, 'a')), sessionA)).toBe(true)
      expect(manager.configureForApiProvider(createTestProviderConfig(providerVariant(provider, 'b')), sessionB)).toBe(true)
      const providerA = requireSessionProvider(manager, sessionA)
      const providerB = requireSessionProvider(manager, sessionB)
      const stopA = vi.spyOn(providerA, 'stop')
      const destroyA = observeDestroy(providerA)
      const stopB = vi.spyOn(providerB, 'stop')
      const destroyB = observeDestroy(providerB)

      manager.clearSession(sessionB)

      expect(managerState(manager).sessionProviders.get(sessionA)).toBe(providerA)
      expect(managerState(manager).sessionProviders.has(sessionB)).toBe(false)
      expect(managerState(manager).providerSessionOwnerIds.get(providerA)).toBe(sessionA)
      expect([...managerState(manager).providers.values()]).toContain(providerA)
      expect([...managerState(manager).providers.values()]).not.toContain(providerB)
      expect(stopA).not.toHaveBeenCalled()
      expect(destroyA).not.toHaveBeenCalled()
      expect(stopB).toHaveBeenCalledWith(sessionB)
      expect(destroyB).toHaveBeenCalledOnce()
      manager.destroyAll()
    },
  )

  it('reserves a selected synthetic legacy owner before the returned stream is first advanced', async () => {
    const manager = new ProviderManager()
    const sessionId = 'openai-first-next-owner'
    expect(manager.configureForApiProvider(createTestProviderConfig(providerVariant('openai', 'a')), sessionId)).toBe(true)
    const owner = requireSessionProvider(manager, sessionId)
    expect('sendMessage' in owner).toBe(false)
    const ownerSend = vi.fn(async function* (): AsyncGenerator<ChatChunk> {
      yield { type: 'done', content: '', finishReason: 'stop' }
    })
    owner.sendMessage = ownerSend

    const stream = dispatchSyntheticProviderForTest(manager, {
      sessionId,
      messages: [{ role: 'user', content: 'Reserve this provider owner.' }],
      allowedTools: [],
      capabilityEntries: [],
    })

    expect(ownerSend).not.toHaveBeenCalled()
    expect(managerState(manager).providerDispatchReservations.get(owner)).toBe(1)
    expect(manager.configureForApiProvider(createTestProviderConfig(providerVariant('openai', 'b')), sessionId)).toBe(false)
    expect(requireSessionProvider(manager, sessionId)).toBe(owner)

    await expect(drain(stream)).resolves.toEqual([{ type: 'done', content: '', finishReason: 'stop' }])
    expect(managerState(manager).providerDispatchReservations.has(owner)).toBe(false)
    expect(manager.configureForApiProvider(createTestProviderConfig(providerVariant('openai', 'b')), sessionId)).toBe(true)
    expect(requireSessionProvider(manager, sessionId)).not.toBe(owner)
    manager.destroyAll()
  })

  it.each(DIRECT_PROVIDER_CASES)(
    '$label treats an empty credential as an exact session-owner revocation',
    ({ provider }) => {
      const manager = new ProviderManager()
      const sessionId = `${provider}-credential-revoke`
      const config = createTestProviderConfig(providerVariant(provider, 'a'))
      expect(manager.configureForApiProvider(config, sessionId)).toBe(true)
      const owner = requireSessionProvider(manager, sessionId)
      const stop = vi.spyOn(owner, 'stop')
      const destroy = observeDestroy(owner)

      expect(manager.configureForApiProvider({ ...config, apiKey: '' }, sessionId)).toBe(false)

      expect(managerState(manager).sessionProviders.has(sessionId)).toBe(false)
      expect(manager.getSessionProviderName(sessionId)).toBeUndefined()
      expect([...managerState(manager).providers.values()]).not.toContain(owner)
      expect(managerState(manager).directApiProviderConfigs.has(owner)).toBe(false)
      expect(stop).toHaveBeenCalledWith(sessionId)
      expect(destroy).toHaveBeenCalledOnce()
      manager.destroyAll()
    },
  )

  it('snapshots nested runtime config before constructing the immutable provider owner', () => {
    const manager = new ProviderManager()
    const sessionId = 'xai-nested-config-owner'
    const providerToolResultBudget = { maxResultBytes: 12_345, maxResultsPerTurnBytes: 54_321 }
    const oauthCredentials = {
      provider: 'xai' as const,
      access: 'access-before-configure',
      refresh: 'refresh-before-configure',
      expires: 1_900_000_000_000,
      credentialId: 'credential-id-before-configure',
    }
    const rawConfig: ProviderConfig = { ...createTestProviderConfig(providerVariant('xai', 'a')), oauthCredentials, providerToolResultBudget }
    expect(manager.configureForApiProvider(rawConfig, sessionId)).toBe(true)
    const owner = requireSessionProvider(manager, sessionId)
    const ownerRuntimeConfig = (owner as unknown as { config: ProviderConfig }).config

    providerToolResultBudget.maxResultBytes = 999_999
    oauthCredentials.access = 'mutated-after-configure'
    rawConfig.model = 'mutated-after-configure'

    expect(ownerRuntimeConfig.model).toBe('xai-model-a')
    expect(ownerRuntimeConfig.providerToolResultBudget).toEqual({ maxResultBytes: 12_345, maxResultsPerTurnBytes: 54_321 })
    expect(ownerRuntimeConfig.providerToolResultBudget).not.toBe(providerToolResultBudget)
    expect(Object.isFrozen(ownerRuntimeConfig.providerToolResultBudget)).toBe(true)
    expect(ownerRuntimeConfig.oauthCredentials).toMatchObject({
      access: 'access-before-configure',
      refresh: 'refresh-before-configure',
      credentialId: 'credential-id-before-configure',
    })
    expect(ownerRuntimeConfig.oauthCredentials).not.toBe(oauthCredentials)
    expect(Object.isFrozen(ownerRuntimeConfig.oauthCredentials)).toBe(true)

    expect(manager.configureForApiProvider(createTestProviderConfig({
      ...providerVariant('xai', 'a'),
      oauthCredentials: {
        provider: 'xai',
        access: 'access-before-configure',
        refresh: 'refresh-before-configure',
        expires: 1_900_000_000_000,
        credentialId: 'credential-id-before-configure',
      },
      providerToolResultBudget: { maxResultBytes: 12_345, maxResultsPerTurnBytes: 54_321 },
    }), sessionId)).toBe(true)
    expect(requireSessionProvider(manager, sessionId)).toBe(owner)
    manager.destroyAll()
  })
})

describe('ProviderManager Codex permission boundary', () => {
  const SESSION_ID = 'session-provider-manager-codex'
  const WORKSPACE_ROOT = process.cwd()
  const COMMAND_ARGS = Object.freeze({ command: 'Write-Output provider-boundary' })

  interface ProviderCapture {
    params?: ChatParams
    executor?: NonNullable<ChatParams['hostRuntimeCapabilityExecutor']>
    outcomes: Array<HostRuntimeCapabilityExecution | HostRuntimeCapabilityRejection | null>
    receipt?: string | null
  }

  function runCommandCapability(): RuntimeCapabilityEntry {
    return {
      id: HBS_RUN_COMMAND_CAPABILITY_ID,
      kind: 'builtin.tool',
      name: 'run_command',
      actionKind: 'command',
      sourceRef: { kind: 'builtin', id: 'profile-tools', name: 'Profile Tools', source: 'builtin' },
      enabled: true,
      mounted: true,
      risk: 'high',
      trust: 'builtin',
      workspaceScoped: true,
      labels: ['host-canonical'],
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] },
    }
  }

  function taskOutputCapability(): RuntimeCapabilityEntry {
    return {
      ...runCommandCapability(),
      id: 'runtime.command.task_output',
      name: 'task_output',
      actionKind: 'read',
      risk: 'low',
      concurrencySafe: true,
    }
  }

  function permissionState() {
    const workspaceBinding = resolveMainHbsWorkspaceBinding({
      sessionId: SESSION_ID,
      selectors: [WORKSPACE_ROOT],
      platform: 'win32',
      registeredWorkspaces: [{ id: 'workspace-provider-manager-codex', path: WORKSPACE_ROOT, sessionId: SESSION_ID }],
    })
    if (workspaceBinding.status !== 'ready') throw new Error(workspaceBinding.reasonCode)
    const resolution = createHbsTurnPermissionState({
      sessionId: SESSION_ID,
      turnId: 'turn-provider-manager-1',
      workspaceBinding: workspaceBinding.binding,
      selection: { schemaVersion: 1, sessionId: SESSION_ID, profileId: ':read-only', revision: 4, source: 'session-metadata' },
      platform: 'win32',
      sourceEnvironment: {},
    })
    if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
    return resolution.state
  }

  function executionContext(): ToolExecutionContext {
    return issueMainWorkspaceToolExecutionContext({
      workspaceId: 'workspace-provider-manager-codex',
      rootPath: WORKSPACE_ROOT,
      accessMode: 'read-only',
      revalidateRegistration: () => true,
      sessionId: SESSION_ID,
      actor: 'main-agent',
      persistence: 'runtime',
    })
  }

  function completedResult(capability: Pick<RuntimeCapabilityEntry, 'id' | 'name'>): RuntimeCapabilityExecutionResult {
    return {
      ok: true,
      status: 'completed',
      capabilityId: capability.id,
      capabilityName: capability.name,
      startedAt: '2026-08-10T12:00:00.000Z',
      completedAt: '2026-08-10T12:00:01.000Z',
      durationMs: 1_000,
      output: { content: 'completed without authority fields' },
      auditEvents: [{
        id: 'audit-provider-manager-codex',
        capabilityId: capability.id,
        capabilityName: capability.name,
        phase: 'tool.completed',
        timestamp: '2026-08-10T12:00:01.000Z',
        severity: 'info',
      }],
    }
  }

  function createCapturingProvider(input: Readonly<{
    invokeHostExecutor: boolean
    sourceMessageID?: ReturnType<typeof createPrecommittedProviderAssistantMessageID>
  }>): { provider: AIProvider; capture: ProviderCapture } {
    const capture: ProviderCapture = { outcomes: [] }
    const provider: AIProvider = {
      name: 'codex-permission-boundary-test-provider',
      contextHistoryOwnership: 'host_full',
      async *sendMessage(params) {
        capture.params = params
        if (input.invokeHostExecutor) {
          const executor = params.hostRuntimeCapabilityExecutor
          if (!executor) throw new Error('Expected ProviderManager to install its Host executor.')
          capture.executor = executor
          const messageID = input.sourceMessageID ?? createPrecommittedProviderAssistantMessageID({
            protocol: 'openai-compatible',
            transcriptKey: SESSION_ID,
            turnSequence: 1,
          })
          const intent = {
            toolCallId: 'call-1',
            capabilityId: HBS_RUN_COMMAND_CAPABILITY_ID,
            args: COMMAND_ARGS,
            source: createProviderToolInvocationSource({ turn: { messageID }, callID: 'call-1' }),
          }
          const first = await executor(intent)
          capture.outcomes.push(first)
          if (first && 'takeHostExecutionReceipt' in first) {
            capture.receipt = first.takeHostExecutionReceipt()
          }
          capture.outcomes.push(await executor(intent))
        }
        yield { type: 'done', content: '', finishReason: 'stop' }
      },
      stop: vi.fn(),
    }
    return { provider, capture }
  }

  function installDirectProvider(manager: ProviderManager, provider: AIProvider) {
    const internals = manager as unknown as {
      activeProvider: AIProvider | null
      sessionProviders: Map<string, AIProvider>
      nativeExecutionProviders: WeakSet<AIProvider>
    }
    internals.activeProvider = provider
    internals.sessionProviders.set(SESSION_ID, provider)
    internals.nativeExecutionProviders.add(provider)
  }

  function dispatchParams(state: Readonly<HbsTurnPermissionState> | undefined): ChatParams {
    return {
      messages: [{ role: 'user', content: 'Run the exact command.' }],
      sessionId: SESSION_ID,
      cwd: WORKSPACE_ROOT,
      allowedTools: ['run_command'],
      capabilityEntries: [runCommandCapability()],
      hostExecutionContext: executionContext(),
      ...(state ? { hostTurnPermissionState: state } : {}),
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    capabilityExecutorMock.active = true
    capabilityExecutorMock.fn.mockImplementation(async request => completedResult(request.capability))
  })

  afterEach(() => {
    capabilityExecutorMock.active = false
    capabilityExecutorMock.fn.mockReset()
  })

  it.each([
    { label: 'missing', resolveState: () => undefined },
    { label: 'structurally cloned', resolveState: () => ({ ...permissionState() }) as Readonly<HbsTurnPermissionState> },
  ])('does not install a Host executor for a $label Turn state', async ({ resolveState }) => {
    const manager = new ProviderManager()
    const { provider, capture } = createCapturingProvider({ invokeHostExecutor: false })
    installDirectProvider(manager, provider)

    await drain(dispatchSyntheticProviderForTest(manager, dispatchParams(resolveState())))

    expect(capture.params).toBeDefined()
    expect(capture.params).not.toHaveProperty('hostTurnPermissionState')
    expect(capture.params).not.toHaveProperty('hostNativeToolExecutionContext')
    expect(capture.params).not.toHaveProperty('hostRuntimeCapabilityExecutor')
    expect(capabilityExecutorMock.fn).not.toHaveBeenCalled()
    manager.destroyAll()
  })

  it('rejects a structurally cloned workspace context before installing an executor', async () => {
    const manager = new ProviderManager()
    const { provider, capture } = createCapturingProvider({ invokeHostExecutor: false })
    installDirectProvider(manager, provider)
    const params = dispatchParams(permissionState())
    params.hostExecutionContext = { ...params.hostExecutionContext! }

    await drain(dispatchSyntheticProviderForTest(manager, params))

    expect(capture.params).toBeUndefined()
    expect(capabilityExecutorMock.fn).not.toHaveBeenCalled()
    manager.destroyAll()
  })

  it('strips the Turn state, signs the exact durable call once, and rejects replay', async () => {
    const manager = new ProviderManager()
    const state = permissionState()
    const messageID = createPrecommittedProviderAssistantMessageID({
      protocol: 'openai-compatible',
      transcriptKey: SESSION_ID,
      turnSequence: 7,
    })
    const expectedProviderCallIdentity = JSON.stringify([messageID, 'call-1'])
    const expectedInvocationDigest = createHbsToolInvocationDigest(HBS_RUN_COMMAND_CAPABILITY_ID, COMMAND_ARGS)
    const { provider, capture } = createCapturingProvider({ invokeHostExecutor: true, sourceMessageID: messageID })
    installDirectProvider(manager, provider)

    await drain(dispatchSyntheticProviderForTest(manager, dispatchParams(state)))

    expect(capture.params).toBeDefined()
    expect(capture.params).not.toHaveProperty('hostTurnPermissionState')
    expect(capture.params).toHaveProperty('hostRuntimeCapabilityExecutor')
    expect(capabilityExecutorMock.fn).toHaveBeenCalledOnce()
    const [request, options] = capabilityExecutorMock.fn.mock.calls[0] ?? []
    expect(request).toMatchObject({
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
      capability: { id: HBS_RUN_COMMAND_CAPABILITY_ID, name: 'run_command' },
    })
    expect(request).not.toHaveProperty('permissionState')
    expect(request).not.toHaveProperty('baselineGrant')
    expect(options).toMatchObject({
      permissionState: state,
      providerToolCallIdentity: expectedProviderCallIdentity,
      baselineGrant: {
        sessionId: SESSION_ID,
        turnId: state.turnId,
        providerToolCallIdentity: expectedProviderCallIdentity,
        capabilityId: HBS_RUN_COMMAND_CAPABILITY_ID,
        invocationDigest: expectedInvocationDigest,
        permissionStateDigest: state.stateDigest,
      },
    })
    expect(isIssuedHbsBaselineToolExecutionGrant(options.baselineGrant)).toBe(true)
    expect(capture.outcomes[0]).toMatchObject({
      request: { sessionId: SESSION_ID, capability: { id: HBS_RUN_COMMAND_CAPABILITY_ID } },
      result: { ok: true, capabilityId: HBS_RUN_COMMAND_CAPABILITY_ID },
    })
    expect(capture.outcomes[0]).not.toHaveProperty('permissionState')
    expect((capture.outcomes[0] as HostRuntimeCapabilityExecution).request).not.toHaveProperty('permissionState')
    expect((capture.outcomes[0] as HostRuntimeCapabilityExecution).result).not.toHaveProperty('permissionState')
    expect(capture.receipt).toEqual(expect.any(String))
    expect(capture.receipt).not.toContain(state.stateDigest)
    expect(capture.outcomes[1]).toMatchObject({
      kind: 'rejected',
      disposition: 'denied',
      reasonCode: 'direct_api_host_tool_call_replayed',
      executionStage: 'pre_execution',
    })
    const laterMessageID = createPrecommittedProviderAssistantMessageID({
      protocol: 'openai-compatible',
      transcriptKey: SESSION_ID,
      turnSequence: 8,
    })
    await expect(capture.executor?.({
      toolCallId: 'call-later-turn',
      capabilityId: HBS_RUN_COMMAND_CAPABILITY_ID,
      args: COMMAND_ARGS,
      source: createProviderToolInvocationSource({ turn: { messageID: laterMessageID }, callID: 'call-later-turn' }),
    })).resolves.toMatchObject({ kind: 'rejected', reasonCode: 'direct_api_host_dispatch_closed' })
    expect(capabilityExecutorMock.fn).toHaveBeenCalledOnce()
    manager.destroyAll()
  })

  it('continues an existing command without issuing a second permission grant', async () => {
    const manager = new ProviderManager()
    const state = permissionState()
    const capability = taskOutputCapability()
    const provider: AIProvider = {
      name: 'write-stdin-no-second-grant-provider',
      contextHistoryOwnership: 'host_full',
      async *sendMessage(params) {
        const execute = params.hostRuntimeCapabilityExecutor
        if (!execute) throw new Error('Expected Host executor.')
        await execute({
          toolCallId: 'call-write-stdin',
          capabilityId: capability.id,
          args: { session_id: 1, chars: '' },
          source: createProviderToolInvocationSource({
            turn: {
              messageID: createPrecommittedProviderAssistantMessageID({
                protocol: 'openai-compatible',
                transcriptKey: SESSION_ID,
                turnSequence: 11,
              }),
            },
            callID: 'call-write-stdin',
          }),
        })
        yield { type: 'done', content: '', finishReason: 'stop' }
      },
      stop: vi.fn(),
    }
    installDirectProvider(manager, provider)

    await drain(dispatchSyntheticProviderForTest(manager, {
      ...dispatchParams(state),
      allowedTools: ['task_output'],
      capabilityEntries: [capability],
    }))

    expect(capabilityExecutorMock.fn).toHaveBeenCalledOnce()
    const [, options] = capabilityExecutorMock.fn.mock.calls[0] ?? []
    expect(options).toMatchObject({ executionContext: expect.any(Object) })
    expect(options).not.toHaveProperty('baselineGrant')
    expect(options).not.toHaveProperty('permissionState')
    manager.destroyAll()
  })

  it('burns a replaced execution receipt and accepts only the matching request/result pair', async () => {
    const manager = new ProviderManager()
    const state = permissionState()
    const messageID = createPrecommittedProviderAssistantMessageID({
      protocol: 'openai-compatible',
      transcriptKey: SESSION_ID,
      turnSequence: 9,
    })
    const provider: AIProvider = {
      name: 'codex-receipt-replacement-test-provider',
      contextHistoryOwnership: 'host_full',
      async *sendMessage(params) {
        const execute = params.hostRuntimeCapabilityExecutor
        if (!execute) throw new Error('Expected ProviderManager to install its Host executor.')
        const executions: HostRuntimeCapabilityExecution[] = []
        const receipts: string[] = []
        for (const [callID, command] of [['call-receipt-a', 'Write-Output a'], ['call-receipt-b', 'Write-Output b']] as const) {
          const outcome = await execute({
            toolCallId: callID,
            capabilityId: HBS_RUN_COMMAND_CAPABILITY_ID,
            args: { command },
            source: createProviderToolInvocationSource({ turn: { messageID }, callID }),
          })
          if (!outcome || !('takeHostExecutionReceipt' in outcome)) throw new Error('Expected an authenticated Host execution.')
          const receipt = outcome.takeHostExecutionReceipt()
          if (!receipt) throw new Error('Expected a one-shot Host execution receipt.')
          executions.push(outcome)
          receipts.push(receipt)
        }
        yield {
          type: 'runtime_capability_execution',
          content: '',
          request: executions[0]!.request,
          result: executions[0]!.result,
          hostExecutionReceipt: receipts[1],
        }
        yield {
          type: 'runtime_capability_execution',
          content: '',
          request: executions[0]!.request,
          result: executions[0]!.result,
          hostExecutionReceipt: receipts[0],
        }
        yield {
          type: 'runtime_capability_execution',
          content: '',
          request: executions[1]!.request,
          result: executions[1]!.result,
          hostExecutionReceipt: receipts[1],
        }
        yield { type: 'done', content: '', finishReason: 'stop' }
      },
      stop: vi.fn(),
    }
    installDirectProvider(manager, provider)

    const chunks = await drain(dispatchSyntheticProviderForTest(manager, dispatchParams(state)))
    const executionChunks = chunks.filter(
      chunk => (chunk as { type?: string }).type === 'runtime_capability_execution',
    ) as Array<{ request: { args: Readonly<Record<string, unknown>> } }>

    expect(executionChunks).toHaveLength(1)
    expect(executionChunks[0]?.request.args).toEqual({ command: 'Write-Output a' })
    expect(capabilityExecutorMock.fn).toHaveBeenCalledTimes(2)
    manager.destroyAll()
  })
})
