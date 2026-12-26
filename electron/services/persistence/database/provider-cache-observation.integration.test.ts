// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import Anthropic from '@anthropic-ai/sdk'
import { createHarnessCore, createModelHarnessCompactor, isJsonObject, type HarnessTool } from '@hongbaoshu/harness-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeProviderMessageMetadata, type ProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { mergeProviderMessageMetadata } from '@shared/providers/messageMetadataMerge'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import { isSessionToolSelected } from '@shared/tools/toolConfiguration'
import { createDefaultRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import * as appSettings from '../../config/app-settings-service'
import { bindMainOwnedReasoningRuntime } from '../../routing/main-reasoning-runtime-config'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { getMainSessionRuntimeAuthorityGeneration } from '../session-runtime-authority-lifecycle'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { resolveMainHbsWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState, removeTestHbsSessionSecurityInstance } from '../../tools/permissions/test-support/create-turn-permission-state'
import { getAssetDirectory } from '../../assets/file-asset-store'
import { resolveHostMcpServerToolBinding } from '../../harness/mcp/mcp-host-asset-registry'
import { bindDiscoveredHbsMcpCapability, projectDiscoveredHbsMcpCapability } from '../../harness/tool-bindings/mcp-tools'
import * as mcpLifecycle from '../../tools/mcp/mcp-server-lifecycle'

const storageRoot = vi.hoisted(() => ({ value: '' }))
const fixtureConfig = vi.hoisted(() => ({ value: {} as AppConfig }))
vi.mock('../app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storageRoot.value }))
vi.mock('../../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/config-store')>(),
  loadConfig: () => fixtureConfig.value,
}))
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

import { closeDatabase, createSession, getDb, getMessages, getSessionMetadata, patchMainSessionMetadataFields } from './app-database'
import { HbsHarnessStorage } from './hbs-harness-storage'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from './hbs-harness-core-session-profile'
import { createHbsHarnessCoreAssistantMetadata, createHbsHarnessCoreUserMetadata } from './hbs-harness-core-presentation'
import { projectHarnessCoreTranscriptForRenderer } from './harness-core-message-renderer-projection'
import { createHbsHarnessCorePlanningInputTokenEstimator, resolveHbsHarnessCoreInputTokenEstimator, streamBoundHarnessCoreTurn } from '../../harness/model-adapters/harness-model-adapter'
import { buildChatDispatchSystemPromptEnvelope, projectChatDispatchSystemPromptEnvelopeToProviderPromptPayload } from '../../harness/prompts/chat-dispatch-system-prompt-inventory'
import { bindDurableHbsHarnessCoreRuntime } from '../../harness/sessions/durable-harness-runtime'
import { createHarnessCoreAwareProviderStreamFactory } from '../../harness/model-adapters/harness-model-dispatch'
import { createHbsHarnessCoreManualCompaction } from '../../harness/compaction/manual-compaction-runtime'
import { rebuildHbsHarnessCoreRequestPrefix } from '../../harness/prompts/harness-request-prefix'
import { readHbsHarnessCoreToolPrefix } from '../../harness/prompts/harness-tool-prefix'
import { createHbsHarnessProgrammaticToolBinding, createHbsHarnessSessionReadToolBinding, createHbsHarnessSettingsToolBinding, createHbsHarnessWorkspaceRuntimeToolBinding } from '../../harness/tool-bindings/workspace-runtime-tools'
import { createAnthropicHarnessModel } from '../../providers/anthropic/anthropic-harness-model'
import { buildProviderRequestManifest } from '../../providers/protocol/provider-request-manifest'
import { buildChatDispatchCacheAttributionMetadata } from '../../chat/dispatch/chat-dispatch-support'
import {
  clearChatDispatchProviderPayloadSignature,
  observeChatDispatchProviderWirePayloadSignature,
  type ChatDispatchProviderPayloadFirstDiff,
} from '../../chat/dispatch/chat-dispatch-provider-payload-signature'

const artifactRoot = path.resolve('.tmp/test-artifacts/provider-cache-observation')
const modelId = 'claude-sonnet-4-6'
const envelope = buildChatDispatchSystemPromptEnvelope({ 'agent-preset': 'Stable public instructions. '.repeat(200) })
const promptPayload = projectChatDispatchSystemPromptEnvelopeToProviderPromptPayload(envelope)
const tools: HarnessTool[] = [{
  name: 'lookup', description: 'Read the fixture record.', inputSchema: { type: 'object', properties: {} },
  execute: () => ({ status: 'completed', content: [{ type: 'text', text: 'Fixture record.' }] }),
}]

function sdkFixture(toolFirst: boolean | { catalogName: string } = false, compactionTool?: string) {
  const requests: Anthropic.Messages.MessageStreamParams[] = []
  let sessionId = ''
  let firstDiff: ChatDispatchProviderPayloadFirstDiff | undefined
  const client = new Anthropic({
    apiKey: 'fixture-key-with-no-network', maxRetries: 0,
    fetch: async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected the SDK to serialize the request body.')
      const request = JSON.parse(init.body) as Anthropic.Messages.MessageStreamParams
      requests.push(request)
      firstDiff = observeChatDispatchProviderWirePayloadSignature({
        sessionId,
        manifest: buildProviderRequestManifest({
          protocol: 'anthropic-messages', operation: 'messages.create',
          messages: request.messages, system: request.system, tools: request.tools,
        }),
      }).firstDiff
      const lookup = toolFirst && requests.length === 1
      const catalogName = lookup && typeof toolFirst === 'object' ? toolFirst.catalogName : undefined
      const requestedTool = lookup ? (catalogName ? 'access_tool_catalog' : 'lookup')
        : requests.length === (toolFirst ? 3 : 2) ? compactionTool : undefined
      const argumentsJson = catalogName ? JSON.stringify({ name: catalogName }) : requestedTool === 'lookup' ? '{}' : '{"query":"unexpected"}'
      const tool = requestedTool !== undefined
      const cold = requests.length === 1
      const events = [
        { type: 'message_start', message: {
          id: `msg-${requests.length}`, type: 'message', role: 'assistant', model: modelId,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: cold ? 50 : 10, output_tokens: 0, cache_read_input_tokens: cold ? 0 : 1_500, cache_creation_input_tokens: cold ? 1_500 : 90 },
        } },
        { type: 'content_block_start', index: 0, content_block: tool
          ? { type: 'tool_use', id: 'lookup-1', name: requestedTool, input: {} }
          : { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: tool
          ? { type: 'input_json_delta', partial_json: argumentsJson }
          : { type: 'text_delta', text: 'Fixture answer.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const model = createAnthropicHarnessModel({
    getConfig: () => ({ provider: 'anthropic', model: modelId, maxTokens: 512 }),
    getTransport: () => client.messages,
    registerAbortController: () => () => {},
  })
  return { model, requests, selectSession: (value: string) => { sessionId = value }, firstDiff: () => firstDiff }
}

function manualSdkCompactor(fixture: ReturnType<typeof sdkFixture>, contextWindow: ContextWindowCapability) {
  const rebuild = vi.fn(rebuildHbsHarnessCoreRequestPrefix)
  const prefixObserved = vi.fn()
  const compact = createHbsHarnessCoreManualCompaction({
    loadConfig, getSessionMetadata,
    resolveApiProviderConfig: () => ({ provider: 'anthropic', model: modelId, apiKey: 'fixture-key-with-no-network', maxTokens: 512 }),
    resolveProviderRouteBaseUrl: () => 'https://api.anthropic.com',
    resolveEndpointScopedContextWindowOverrides: () => undefined,
    resolveMainDispatchContextWindowCapability: () => contextWindow,
    resolveInputTokenEstimator: resolveHbsHarnessCoreInputTokenEstimator,
    createPlanningInputTokenEstimator: createHbsHarnessCorePlanningInputTokenEstimator,
    getPersistedToolPrefix: input => readHbsHarnessCoreToolPrefix({ ...input, observe: observation => {
      prefixObserved(observation)
      input.observe?.(observation)
    } }),
    rebuildHarnessCoreRequestPrefix: rebuild,
    createProviderManager: () => ({ configureForExecutionRoute: () => {}, getSessionProviderName: () => 'anthropic-messages',
      getSessionContextHistoryOwnership: () => 'host_full', acquireHarnessCoreSessionModelLease: () => ({ model: fixture.model, release: () => {} }),
      destroyAll: () => {} }),
    createRuntime: ({ model, summaryModel, inputTokenEstimator, planningInputTokenEstimator }) => createHarnessCore({
      model, tools: [], storage: new HbsHarnessStorage({ resolveDatabase: getDb, saveOperationOwner: 'manual_context_compaction' }),
      compactor: createModelHarnessCompactor(summaryModel ?? model), inputTokenEstimator, planningInputTokenEstimator,
    }),
  })
  return { compact, rebuild, prefixObserved }
}

beforeEach(() => {
  fs.mkdirSync(artifactRoot, { recursive: true })
  storageRoot.value = fs.mkdtempSync(path.join(artifactRoot, 'sqlite-'))
  fixtureConfig.value = {
    activeMode: 'api',
    providers: { anthropic: { apiKey: 'fixture-key-with-no-network', baseUrl: 'https://api.anthropic.com', maxTokens: 512 } },
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await closeDatabase()
  const target = path.resolve(storageRoot.value)
  if (!target.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Refusing to clean outside the test artifact directory.')
  fs.rmSync(target, { recursive: true, force: true })
  storageRoot.value = ''
  for (const id of ['cache-persistence', 'cache-sdk-a', 'cache-sdk-b', 'cache-compaction', 'cache-manual-stable', 'cache-manual-changed',
    'cache-mcp-absent', 'cache-mcp-manifest', 'cache-mcp-catalog', 'cache-mcp-tool-call']) {
    clearChatDispatchProviderPayloadSignature(id)
    getCapabilityBroker().clearSession(id)
    removeTestHbsSessionSecurityInstance(id)
  }
})

describe('Provider cache observation production persistence', () => {
  it.each(['programmatic', 'direct', 'tools-disabled'] as const)('rebuilds the same complete request declarations after losing the saved prefix (%s)', async mode => {
    const sessionId = `cache-complete-${mode}`, turnId = `${sessionId}-turn`
    const workspaceRoot = path.join(storageRoot.value, 'workspace')
    const profileRoot = path.join(storageRoot.value, 'profile-assets')
    fs.mkdirSync(path.join(workspaceRoot, '.git'), { recursive: true })
    const directory = getAssetDirectory({ profileRoot }, 'profile', 'mcp-server')
    fs.mkdirSync(directory, { recursive: true })
    const asset: McpServerAsset = { id: 'complete-mcp', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Complete MCP',
      source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://fixture.invalid/mcp' }
    fs.writeFileSync(path.join(directory, 'fixture.json'), JSON.stringify(asset))
    const policy = createDefaultRuntimeContextPolicy()
    if (mode === 'tools-disabled') policy.sources = policy.sources.map(source => source.id === 'tools' ? { ...source, enabled: false } : source)
    fixtureConfig.value.localSpace = { profileAssetRoot: profileRoot }
    fixtureConfig.value.runtimeContextPolicy = policy
    fixtureConfig.value.agentProfiles = normalizeAgentProfiles([{ id: 'complete', active: true, defaultForChat: true, kind: 'coordinator',
      backendType: 'native_agent', model: modelId, apiProvider: 'anthropic', tools: { file_read: true, skills_list: false, skills_read: false, publish_ui: false, run_code: mode === 'programmatic' },
      mcpRefs: [{ kind: 'mcp-server', id: asset.id }], toolPresetRefs: [], promptModuleRefs: [], skillRefs: [], knowledgeRefs: [], headlessBrowserEnabled: false, runtimeContextPolicy: policy,
    }])
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    const workspace = { id: `${sessionId}-workspace`, name: 'Fixture', path: workspaceRoot, branch: '', sessionId }
    patchMainSessionMetadataFields(sessionId, { set: { preferredWorkspaceId: workspace.id, preferredProjectPath: workspaceRoot,
      sessionExecutionRouteV1: { version: 1, backendType: 'native_agent', apiProvider: 'anthropic', model: modelId, selectionId: `api_anthropic::${modelId}` } } })
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => [workspace] })
    const releaseAuthority = installWorkspaceFilesystemAuthorityPort(authority)
    const executionContext = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => [workspace] }, {
      workspaceId: workspace.id, folderPath: workspaceRoot, accessMode: 'read-only', sessionId, actor: 'main-agent', persistence: 'runtime',
    })
    const start = vi.spyOn(mcpLifecycle, 'startMcpServer').mockRejectedValue(new Error('Unexpected server startup.'))
    const call = vi.spyOn(mcpLifecycle, 'callManagedMcpTool').mockRejectedValue(new Error('Unexpected tool execution.'))
    const unbind = appSettings.installAppSettingsService({ dispose() {} } as unknown as appSettings.AppSettingsService)
    try {
      const workspaceBinding = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [workspaceRoot], platform: 'win32', registeredWorkspaces: [workspace] })
      if (workspaceBinding.status !== 'ready') throw new Error(workspaceBinding.reasonCode)
      const permission = createHbsTurnPermissionState({ sessionId, turnId: `permission-${turnId}`, workspaceBinding: workspaceBinding.binding,
        selection: { schemaVersion: 1, sessionId, profileId: ':read-only', revision: 1, source: 'session-metadata' }, platform: 'win32', sourceEnvironment: {} })
      if (permission.status !== 'ready') throw new Error(permission.reasonCode)
      const source = resolveHostMcpServerToolBinding({ serverId: asset.id, sessionId, workspacePath: workspaceRoot })
      const raw: RuntimeCapabilityEntry = { id: `mcp:${source.scope}:${asset.id}:lookup`, name: 'lookup', description: 'Look up a record.', kind: 'mcp.tool',
        enabled: true, mounted: true, risk: 'low', trust: 'local', workspaceScoped: false, labels: ['mcp'],
        sourceRef: { kind: 'mcp-server', id: asset.id, name: asset.name, scope: source.scope, manifestPath: source.manifestPath },
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }, audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] } }
      const mcp = projectDiscoveredHbsMcpCapability(bindDiscoveredHbsMcpCapability(raw, source))
      vi.spyOn(mcpLifecycle, 'listMcpServerRuntimes').mockReturnValue([{ serverId: asset.id, runtimeInstanceId: 'current', status: 'running', ok: true, restartCount: 0,
        discoveredTools: [{ name: raw.name, description: raw.description, inputSchema: raw.inputSchema }], discoveredResources: [], discoveredPrompts: [], logs: [] }])
      const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
      const audit = vi.fn(() => ({ append: { state: 'accepted' as const } }))
      const workspaceTools = mode === 'tools-disabled' ? undefined : createHbsHarnessWorkspaceRuntimeToolBinding({ sessionId, turnId, runtimeAuthorityGeneration: generation,
        permissionState: permission.state, executionContext, workspacePath: workspaceRoot, capabilityEntries: [createBuiltinCapability('file_read'), mcp],
        executableToolNames: ['file_read', mcp.name], recordRuntimeCapabilityExecution: audit })
      let normalTools = createHbsHarnessSessionReadToolBinding({ sessionId, turnId, runtimeAuthorityGeneration: generation, workspaceBinding: workspaceTools })
      if (mode !== 'tools-disabled') normalTools = createHbsHarnessSettingsToolBinding({ sessionId, turnId, runtimeAuthorityGeneration: generation,
        permissionState: () => permission.state, workspaceBinding: normalTools, settingsEnabled: true })
      normalTools = createHbsHarnessProgrammaticToolBinding(normalTools, mode === 'programmatic', name => mode !== 'tools-disabled' && isSessionToolSelected(name),
        { asyncToolsEnabled: false, catalogEnabled: mode !== 'tools-disabled' })
      const fixture = sdkFixture(); fixture.selectSession(sessionId)
      const runtime = createHarnessCore({ model: fixture.model, resolveTools: normalTools.resolveTools, storage: new HbsHarnessStorage({ resolveDatabase: getDb }) })
      for await (const event of runtime.runTurn({ sessionId, turnId, inputMessageId: `${sessionId}-user`, ...promptPayload,
        message: [{ type: 'text', text: 'Summarize this attachment.' }], metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'Summarize this attachment.',
          userMessageId: `${sessionId}-user`, attachments: [{ type: 'file', name: 'fixture.txt', content: Buffer.from('Fixture attachment.').toString('base64') }] }),
      })) expect(event.type).not.toBe('turn_failed')
      const before = fixture.requests[0]!
      if (mode === 'tools-disabled') expect(before.tools?.map(tool => 'name' in tool ? tool.name : undefined)).toEqual(['read'])
      patchMainSessionMetadataFields(sessionId, { remove: ['hbsHarnessCoreToolPrefixV1'] })
      await closeDatabase(); getCapabilityBroker().clearSession(sessionId); getDb()
      const contextWindow = { status: 'known' as const, tokens: 200_000, baseTokens: 200_000, source: 'user_override' as const,
        identity: { provider: 'anthropic', backendType: 'native_agent', productRoute: 'anthropic', endpointFingerprint: 'ep_0123456789abcdef', model: modelId, modelVersion: modelId } }
      const { compact, prefixObserved } = manualSdkCompactor(fixture, contextWindow)
      const admission = tryAcquireMainSessionOperation({ sessionId, owner: 'manual_context_compaction' })
      if (!admission.ok) throw new Error('Expected manual compaction admission.')
      const result = await compact({ sessionId, mode: 'commit' }).finally(() => admission.lease.release())
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'compacted' })
      expect(prefixObserved).toHaveBeenCalledWith(expect.objectContaining({ status: 'missing', reason: 'not_recorded' }))
      expect(fixture.requests[1]?.tools).toEqual(before.tools)
      expect(start).not.toHaveBeenCalled(); expect(call).not.toHaveBeenCalled(); expect(audit).not.toHaveBeenCalled()
    } finally {
      unbind()
      authority.releaseContext(executionContext); releaseAuthority()
      getCapabilityBroker().clearSession(sessionId); removeTestHbsSessionSecurityInstance(sessionId)
    }
  })
  it.each(['absent', 'manifest', 'catalog', 'added-tool', 'tool-call'] as const)('validates catalog-disclosed MCP tools after restart with run_tool_script disabled (%s)', async (change) => {
    const sessionId = `cache-mcp-${change}`
    const turnId = `${sessionId}-turn`
    const workspaceRoot = path.join(storageRoot.value, 'workspace')
    const profileRoot = path.join(storageRoot.value, 'profile-assets')
    fs.mkdirSync(path.join(workspaceRoot, '.git'), { recursive: true })
    const manifestDirectory = getAssetDirectory({ profileRoot }, 'profile', 'mcp-server')
    fs.mkdirSync(manifestDirectory, { recursive: true })
    fixtureConfig.value.localSpace = { profileAssetRoot: profileRoot }
    const asset: McpServerAsset = { id: 'cache-fixture-mcp', kind: 'mcp-server', schemaVersion: 1,
      version: '1', name: 'Fixture MCP', source: 'local', scope: 'global', enabled: true,
      transport: 'http', url: 'https://fixture-mcp.invalid/mcp' }
    const manifestPath = path.join(manifestDirectory, 'fixture.json')
    fs.writeFileSync(manifestPath, JSON.stringify(asset))
    const route = { kind: 'direct_model' as const, backendType: 'native_agent' as const,
      providerId: 'anthropic', modelId, authOwner: 'host' as const }
    const routeIdentity = { provider: 'anthropic', backendType: 'native_agent', productRoute: 'anthropic',
      endpointFingerprint: 'ep_0123456789abcdef', model: modelId, modelVersion: modelId }
    const contextWindow = { status: 'known' as const, tokens: 200_000, baseTokens: 200_000,
      source: 'user_override' as const, identity: routeIdentity }
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    patchMainSessionMetadataFields(sessionId, { set: { sessionExecutionRouteV1: {
      version: 1, backendType: 'native_agent', apiProvider: 'anthropic', model: modelId,
      selectionId: `api_anthropic::${modelId}`,
    } } })
    const broker = getCapabilityBroker()
    broker.ensureSession(sessionId, { allowedTools: [] })
    const workspace = { id: `${sessionId}-workspace`, name: 'Fixture workspace', path: workspaceRoot, branch: '', sessionId }
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => [workspace] })
    const releaseAuthority = installWorkspaceFilesystemAuthorityPort(authority)
    const executionContext = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => [workspace] }, {
      workspaceId: workspace.id, folderPath: workspaceRoot, accessMode: 'read-only', sessionId, actor: 'main-agent', persistence: 'runtime',
    })
    const start = vi.spyOn(mcpLifecycle, 'startMcpServer').mockRejectedValue(new Error('Unexpected MCP startup.'))
    const call = vi.spyOn(mcpLifecycle, 'callManagedMcpTool').mockRejectedValue(new Error('Unexpected MCP tool execution.'))
    const network = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected network request.'))
    vi.stubGlobal('fetch', network)
    try {
      const workspaceBinding = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [workspaceRoot], platform: 'win32', registeredWorkspaces: [workspace] })
      if (workspaceBinding.status !== 'ready') throw new Error(workspaceBinding.reasonCode)
      const permission = createHbsTurnPermissionState({ sessionId, turnId: `permission-${turnId}`, workspaceBinding: workspaceBinding.binding,
        selection: { schemaVersion: 1, sessionId, profileId: ':read-only', revision: 1, source: 'session-metadata' }, platform: 'win32', sourceEnvironment: {} })
      if (permission.status !== 'ready') throw new Error(permission.reasonCode)
      const binding = resolveHostMcpServerToolBinding({ serverId: asset.id, sessionId, workspacePath: workspaceRoot })
      expect(binding.manifestPath).toBe(fs.realpathSync.native(manifestPath))
      const discovered: RuntimeCapabilityEntry = { id: `mcp:${asset.id}:remote_lookup`, name: 'remote_lookup', description: 'Read the fixture catalog.',
        kind: 'mcp.tool', enabled: true, mounted: true, risk: 'low', trust: 'local', workspaceScoped: false, labels: ['mcp'],
        sourceRef: { kind: 'mcp-server', id: asset.id, name: asset.name, scope: binding.scope, manifestPath: binding.manifestPath },
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
        audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] } }
      const capability = projectDiscoveredHbsMcpCapability(bindDiscoveredHbsMcpCapability(discovered, binding))
      const runtimeAuthorityGeneration = getMainSessionRuntimeAuthorityGeneration(sessionId)
      const audit = vi.fn(() => ({ append: { state: 'accepted' as const } }))
      const toolBinding = createHbsHarnessProgrammaticToolBinding(createHbsHarnessWorkspaceRuntimeToolBinding({
        sessionId, turnId, runtimeAuthorityGeneration, permissionState: permission.state, executionContext, workspacePath: workspaceRoot,
        capabilityEntries: [capability], executableToolNames: [capability.name], recordRuntimeCapabilityExecution: audit,
      }), false, undefined, { asyncToolsEnabled: false })
      const fixture = sdkFixture({ catalogName: capability.name }, change === 'tool-call' ? 'access_tool_catalog' : undefined)
      fixture.selectSession(sessionId)
      const reasoning = bindMainOwnedReasoningRuntime({ sessionId, content: '', thinkingTier: 'off' }, route, modelId)
      const normal = createHarnessCoreAwareProviderStreamFactory({
        providerManager: { acquireHarnessCoreSessionModelLease: () => ({ model: fixture.model, release: () => {} }) },
        createParams: () => ({ sessionId, model: modelId, messages: [{ role: 'user', content: 'Summarize what remains to be done.' }],
          ...promptPayload, hostExecutionRoute: route, hostContextWindowCapability: contextWindow,
          reasoningConfig: reasoning.reasoningConfig, runtimeContextPolicy: { compaction: { enabled: false } },
          // Raw Core receives the admitted MCP capability through its Host
          // binding; legacy Provider-owned MCP asset dispatch stays empty.
          allowedTools: [capability.name], capabilityEntries: [capability], mcpServerAssets: [], requiresStructuredTools: true }),
        providerHistoryOwnership: 'host_full', transcriptHistoryProvenance: 'host_history', providerName: 'anthropic-messages',
        hasRawHarnessModel: true, planningInputTokenEstimator: createHbsHarnessCorePlanningInputTokenEstimator({ provider: 'anthropic', model: modelId }),
        continuation: false, hasDirectToolPromptProjection: false, hasPersistedContextReplacement: false,
        durableTurn: { bindRuntime: bindDurableHbsHarnessCoreRuntime, turnId, inputMessageId: `${sessionId}-user`,
          assistantMessageId: `${sessionId}-assistant`, runtimeAuthorityGeneration, toolBinding },
      })
      for await (const chunk of normal.createStream()) expect(chunk.type, JSON.stringify(chunk)).not.toBe('error')
      expect(fixture.requests).toHaveLength(2)
      const before = fixture.requests[0]!
      expect(before.tools?.map(tool => 'name' in tool ? tool.name : undefined))
        .toEqual(['access_tool_catalog'])
      expect(before.tools?.[0]).toMatchObject({ name: 'access_tool_catalog', description: expect.stringContaining(capability.name),
        input_schema: { properties: { name: { type: 'string' }, arguments_json: { type: 'string' } } } })
      expect(JSON.stringify(before.tools)).not.toContain(discovered.description!)
      const resultMessage = fixture.requests[1]!.messages.at(-1)?.content
      const receipt = Array.isArray(resultMessage) && resultMessage.find(block => block.type === 'tool_result')
      const content = receipt && receipt.type === 'tool_result' ? receipt.content : undefined
      const definition = typeof content === 'string' ? content : Array.isArray(content)
        ? content.find(block => block.type === 'text')?.text : undefined
      expect(JSON.parse(definition ?? 'null')).toMatchObject({ name: capability.name,
        description: expect.stringContaining(discovered.description!), inputSchema: discovered.inputSchema })
      const historyBefore = getMessages(sessionId)

      // Explicitly discard MCP runtime/discovery state as well as the DB handle
      // and Broker. Reopening SQLite alone would leave a warm discovery map.
      await mcpLifecycle.stopAllMcpServers()
      expect(mcpLifecycle.listMcpServerRuntimes()).toEqual([])
      await closeDatabase()
      broker.clearSession(sessionId)
      getDb()
      if (change === 'manifest') fs.writeFileSync(manifestPath, JSON.stringify({ ...asset, url: 'https://changed-mcp.invalid/mcp' }))
      if (change === 'catalog' || change === 'added-tool') vi.spyOn(mcpLifecycle, 'listMcpServerRuntimes').mockReturnValue([{
        serverId: asset.id, runtimeInstanceId: 'new-catalog-observation', status: 'running', ok: true, restartCount: 0,
        discoveredTools: [
          { name: discovered.name, description: change === 'catalog' ? 'Changed server-side definition.' : discovered.description, inputSchema: discovered.inputSchema },
          ...(change === 'added-tool' ? [{ name: 'new_lookup', inputSchema: { type: 'object' } }] : []),
        ],
        discoveredResources: [], discoveredPrompts: [], logs: [],
      }])
      else expect(mcpLifecycle.listMcpServerRuntimes()).toEqual([])
      const { compact, prefixObserved } = manualSdkCompactor(fixture, contextWindow)
      const admission = tryAcquireMainSessionOperation({ sessionId, owner: 'manual_context_compaction' })
      if (!admission.ok) throw new Error('Expected fixture MCP manual-compaction admission.')
      const result = await compact({ sessionId, mode: 'commit' }).finally(() => admission.lease.release())
      expect(result, JSON.stringify(result)).toMatchObject({ status: change === 'tool-call' ? 'failed' : 'compacted' })
      expect(fixture.requests).toHaveLength(3)
      const summary = fixture.requests[2]!
      if (change === 'absent' || change === 'tool-call') {
        expect(prefixObserved).toHaveBeenCalledWith(expect.objectContaining({ status: 'reused', reason: 'validated' }))
        expect(summary.tools).toEqual(before.tools)
      } else {
        expect(prefixObserved).toHaveBeenCalledWith(expect.objectContaining({
          status: 'stale', reason: change === 'manifest' ? 'mcp_source_changed' : 'mcp_catalog_changed',
        }))
        expect(JSON.stringify(summary.tools)).not.toContain(capability.name)
        const names = summary.tools?.map(tool => 'name' in tool ? tool.name : undefined)
        expect(names).not.toContain(capability.name)
        expect(names).toContain('run_tool_script')
        expect(names).toContain('skills_read')
      }
      expect(summary.system).toEqual(before.system)
      expect(getMessages(sessionId)).toEqual(historyBefore)
      const persisted = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
      expect(persisted?.contextCheckpoints).toHaveLength(change === 'tool-call' ? 0 : 1)
      expect(start).not.toHaveBeenCalled()
      expect(call).not.toHaveBeenCalled()
      expect(audit).not.toHaveBeenCalled()
      expect(network).not.toHaveBeenCalled()
    } finally {
      authority.releaseContext(executionContext)
      releaseAuthority()
    }
  })

  it.each([false, true, 'prefix-missing'] as const)('selects or rebuilds the full tool prefix after reopening (%s)', async (changeTools) => {
    const sessionId = changeTools ? 'cache-manual-changed' : 'cache-manual-stable'
    const turnId = `${sessionId}-turn`
    const route = { kind: 'direct_model' as const, backendType: 'native_agent' as const,
      providerId: 'anthropic', modelId, authOwner: 'host' as const }
    const routeIdentity = { provider: 'anthropic', backendType: 'native_agent', productRoute: 'anthropic',
      endpointFingerprint: 'ep_0123456789abcdef', model: modelId, modelVersion: modelId }
    const contextWindow = { status: 'known' as const, tokens: 200_000, baseTokens: 200_000,
      source: 'user_override' as const, identity: routeIdentity }
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    patchMainSessionMetadataFields(sessionId, { set: { preferredThinkingTier: 'off', sessionExecutionRouteV1: {
      version: 1, backendType: 'native_agent', apiProvider: 'anthropic', model: modelId,
      selectionId: `api_anthropic::${modelId}`,
    } } })
    fixtureConfig.value.agentProfiles = normalizeAgentProfiles([{ id: 'prefix-check', active: true, defaultForChat: true, kind: 'coordinator',
      backendType: 'native_agent', model: modelId, apiProvider: 'anthropic', tools: { file_read: true, skills_list: false, skills_read: true, publish_ui: false },
      mcpRefs: [], toolPresetRefs: [], promptModuleRefs: [], skillRefs: [], knowledgeRefs: [], headlessBrowserEnabled: false,
    }])
    const broker = getCapabilityBroker()
    broker.ensureSession(sessionId, { allowedTools: ['file_read'] })
    const runtimeAuthorityGeneration = getMainSessionRuntimeAuthorityGeneration(sessionId)
    const toolBinding = createHbsHarnessProgrammaticToolBinding(createHbsHarnessSessionReadToolBinding({
      sessionId, turnId, runtimeAuthorityGeneration,
    }), true, undefined, { asyncToolsEnabled: false })
    const fixture = sdkFixture()
    fixture.selectSession(sessionId)
    const reasoning = bindMainOwnedReasoningRuntime({ sessionId, content: '', thinkingTier: 'off' }, route, modelId)
    const release = vi.fn()
    const normal = createHarnessCoreAwareProviderStreamFactory({
      providerManager: { acquireHarnessCoreSessionModelLease: () => ({ model: fixture.model, release }) },
      createParams: () => ({ sessionId, model: modelId, messages: [{ role: 'user', content: 'Summarize the available evidence.' }],
        ...promptPayload, hostExecutionRoute: route, hostContextWindowCapability: contextWindow,
        reasoningConfig: reasoning.reasoningConfig, runtimeContextPolicy: { compaction: { enabled: false } },
        allowedTools: ['file_read'], capabilityEntries: [createBuiltinCapability('file_read')], mcpServerAssets: [], requiresStructuredTools: true }),
      providerHistoryOwnership: 'host_full', transcriptHistoryProvenance: 'host_history', providerName: 'anthropic-messages',
      hasRawHarnessModel: true, planningInputTokenEstimator: createHbsHarnessCorePlanningInputTokenEstimator({ provider: 'anthropic', model: modelId }),
      continuation: false, hasDirectToolPromptProjection: false, hasPersistedContextReplacement: false,
      durableTurn: { bindRuntime: bindDurableHbsHarnessCoreRuntime, turnId, inputMessageId: `${sessionId}-user`,
        assistantMessageId: `${sessionId}-assistant`, runtimeAuthorityGeneration, toolBinding },
    })
    for await (const chunk of normal.createStream()) expect(chunk.type, JSON.stringify(chunk)).not.toBe('error')
    expect(release).toHaveBeenCalledOnce()
    expect(fixture.requests).toHaveLength(1)
    const before = fixture.requests[0]!
    expect(before.thinking).toEqual({ type: 'disabled' })
    expect(before.tools?.map(tool => 'name' in tool ? tool.name : undefined)).toEqual(['read', 'read_tool_result', 'access_tool_catalog', 'run_tool_script'])
    const historyBefore = getMessages(sessionId)
    expect(historyBefore).toHaveLength(2)

    await closeDatabase()
    broker.clearSession(sessionId)
    getDb()
    if (changeTools === true) broker.replaceActiveTools(sessionId, [])
    if (changeTools === 'prefix-missing') patchMainSessionMetadataFields(sessionId, { remove: ['hbsHarnessCoreToolPrefixV1'] })
    const { compact, rebuild } = manualSdkCompactor(fixture, contextWindow)
    const admission = tryAcquireMainSessionOperation({ sessionId, owner: 'manual_context_compaction' })
    if (!admission.ok) throw new Error('Expected fixture manual-compaction admission.')
    const result = await compact({ sessionId, mode: 'commit' }).finally(() => admission.lease.release())
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'compacted' })
    expect(rebuild).toHaveBeenCalledOnce()
    expect(fixture.requests).toHaveLength(2)
    const summary = fixture.requests[1]!
    expect(summary.system).toEqual(before.system)
    expect(summary.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(summary.thinking).toEqual(before.thinking)
    if (changeTools === false) expect(summary.tools).toEqual(before.tools)
    else {
      const names = summary.tools?.map(tool => 'name' in tool ? tool.name : undefined)
      expect(names).toEqual([...(changeTools === 'prefix-missing' ? ['read'] : []), 'skills_read', 'read_tool_result', 'access_tool_catalog', 'run_tool_script'])
      expect(summary.tools?.find(tool => 'name' in tool && tool.name === 'run_tool_script'))
        .toEqual(before.tools?.find(tool => 'name' in tool && tool.name === 'run_tool_script'))
    }
    expect(getMessages(sessionId)).toEqual(historyBefore)
    const stored = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    expect(stored?.contextCheckpoints).toHaveLength(1)
    expect(stored?.contextCheckpoints[0]?.id).toBe(result.checkpointId)
    const rawDiagnostic = stored?.contextCheckpoints[0]?.metadata?.modelMetadata
    const diagnostic = isJsonObject(rawDiagnostic) ? rawDiagnostic : undefined
    expect(diagnostic).toMatchObject({ hbsCompactionRequest: {
      status: 'provider_done',
      prefix: { source: changeTools === false ? 'persisted' : 'rebuilt',
        reason: changeTools === false ? 'validated' : changeTools === true ? 'configuration_changed' : 'not_recorded' },
      hostRequest: { systemHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u), toolsHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) },
    } })
    await closeDatabase()
    const restoredDiagnostic = getSessionMetadata(sessionId)?.hbsHarnessCoreCompactionRequest
    expect(restoredDiagnostic).toEqual(diagnostic?.hbsCompactionRequest)
    const resumed = createHarnessCore({ model: fixture.model, tools: [], storage: new HbsHarnessStorage({ resolveDatabase: getDb }) })
    await resumed.recoverSession(sessionId)
    for await (const event of resumed.runTurn({ sessionId, message: [{ type: 'text', text: 'Continue from the saved summary.' }] })) {
      expect(event.type).not.toBe('turn_failed')
    }
    expect(fixture.requests).toHaveLength(3)
    const resumedPrompt = JSON.stringify(fixture.requests[2])
    for (const field of ['hbsCompactionRequest', 'hbsHarnessCoreCompactionRequest', 'hostRequest', 'systemHash', 'toolsHash', 'configuration_changed']) {
      expect(resumedPrompt).not.toContain(field)
    }
  })

  it('keeps the public system boundary and checkpoint summary stable through compaction and SQLite reopening', async () => {
    const sessionId = 'cache-compaction'
    const sharedSystem = 'Stable shared instructions. '.repeat(200)
    const compactionPayload = projectChatDispatchSystemPromptEnvelopeToProviderPromptPayload(buildChatDispatchSystemPromptEnvelope({
      'agent-preset': sharedSystem,
      'runtime-permissions': 'Current workspace: fixture-workspace.',
    }))
    expect(compactionPayload.systemPromptCachePrefixLength).toBeGreaterThan(0)
    expect(compactionPayload.systemPromptCachePrefixLength).toBeLessThan(compactionPayload.systemPrompt.length)
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    const fixture = sdkFixture()
    fixture.selectSession(sessionId)
    const createRuntime = () => createHarnessCore({ model: fixture.model, tools,
      compactor: createModelHarnessCompactor(fixture.model), storage: new HbsHarnessStorage({ resolveDatabase: getDb }) })
    let runtime = createRuntime()
    const runTurn = async (turn: number) => {
      let metadata: ProviderMessageMetadata | undefined
      for await (const chunk of streamBoundHarnessCoreTurn({
        binding: { runtime, turnInput: {
          sessionId, turnId: `compact-turn-${turn}`, message: [{ type: 'text', text: `Continue task-9, turn ${turn}.` }],
          ...(turn === 1 ? { systemPrompt: compactionPayload.systemPrompt, systemPromptCachePrefixLength: compactionPayload.systemPromptCachePrefixLength } : {}),
          automaticTokenCompaction: false,
          resolveTerminalAssistantMetadata: () => createHbsHarnessCoreAssistantMetadata({ providerMessageMetadata: metadata }),
        } },
        rawProviderUsageBinding: { source: 'anthropic-messages', provider: 'anthropic', model: modelId },
      })) {
        expect(chunk.type).not.toBe('error')
        if (chunk.type === 'metadata') metadata = normalizeProviderMessageMetadata(mergeProviderMessageMetadata(metadata, chunk.meta))
      }
      return metadata
    }
    await runTurn(1)
    const compacted = await runtime.compactSession({ sessionId })
    expect(compacted.status).toBe('compacted')
    const savedSummary = compacted.checkpoint!.summary
    expect(savedSummary).toEqual([{ type: 'text', text: 'Fixture answer.' }])
    await closeDatabase()
    runtime = createRuntime()
    await runtime.recoverSession(sessionId)
    expect((await runtime.getSession(sessionId))?.systemPromptCachePrefixLength).toBe(compactionPayload.systemPromptCachePrefixLength)
    expect((await runtime.getSession(sessionId))?.contextCheckpoints[0]?.summary).toEqual(savedSummary)
    expect((await runTurn(2))?.providerUsage?.requests?.[0]?.afterCompaction).toBe(true)
    expect((await runTurn(3))?.providerUsage?.requests?.[0]?.afterCompaction).toBe(false)
    expect((await runtime.getSession(sessionId))?.contextCheckpoints).toHaveLength(1)
    expect((await runtime.getSession(sessionId))?.contextCheckpoints[0]?.summary).toEqual(savedSummary)

    expect(fixture.requests).toHaveLength(4)
    const [before, summary, after, continued] = fixture.requests
    for (const request of fixture.requests) {
      expect(request.system).toEqual(before!.system)
      expect(request.tools).toEqual(before!.tools)
      expect(request.cache_control).toEqual(before!.cache_control)
    }
    expect(before!.system?.[0]).toEqual({ type: 'text', text: compactionPayload.systemPrompt.slice(0, compactionPayload.systemPromptCachePrefixLength), cache_control: { type: 'ephemeral' } })
    expect(summary!.messages.slice(0, before!.messages.length)).toEqual(before!.messages)
    expect(JSON.stringify(summary!.messages.at(-1))).toContain('摘要长度建议：')
    expect(continued!.messages.slice(0, after!.messages.length)).toEqual(after!.messages)
    for (const request of [after!, continued!]) {
      expect(JSON.stringify(request.messages)).toContain('先前对话的模型摘要')
      expect(JSON.stringify(request.messages)).not.toContain('摘要长度建议：')
    }
  })

  it('retains cold and warm SDK usage with attribution across SQLite reopening, without replaying diagnostics to the model', async () => {
    const sessionId = 'cache-persistence'
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    const fixture = sdkFixture(true)
    fixture.selectSession(sessionId)
    let runtime = createHarnessCore({ model: fixture.model, tools, storage: new HbsHarnessStorage({ resolveDatabase: getDb }) })
    let metadata: ProviderMessageMetadata | undefined
    // Synthetic wire observations exercise the protocol-independent storage path.
    const wireHashes = [
      { promptCacheKeyHash: `sha256:${'a'.repeat(64)}`, wireOptionsHash: `sha256:${'b'.repeat(64)}`, previousWireRequestObserved: false },
      { promptCacheKeyHash: `sha256:${'c'.repeat(64)}`, wireOptionsHash: `sha256:${'b'.repeat(64)}`, previousWireRequestObserved: true,
        changedWireOptionKeys: [], promptCacheKeyChanged: true, previousRouteRequestIntervalMs: 4200,
        previousRouteInputTokens: 1550, unreusedPreviousInputTokens: 50 },
    ]
    for await (const chunk of streamBoundHarnessCoreTurn({
      binding: { runtime, turnInput: {
        sessionId, turnId: 'cache-turn-1', message: [{ type: 'text', text: 'Read the fixture.' }],
        modelId, systemPrompt: promptPayload.systemPrompt, systemPromptCachePrefixLength: promptPayload.systemPromptCachePrefixLength,
        resolveTerminalAssistantMetadata: () => createHbsHarnessCoreAssistantMetadata({ providerMessageMetadata: metadata }),
      } },
      rawProviderUsageBinding: { source: 'anthropic-messages', provider: 'anthropic', model: modelId },
    })) {
      expect(chunk.type).not.toBe('error')
      if (chunk.type === 'metadata') {
        const attributed = buildChatDispatchCacheAttributionMetadata(
          chunk.meta, envelope.mirrorSnapshot, fixture.firstDiff(),
          wireHashes[(chunk.meta.providerUsage?.requestSequence ?? 0) - 1],
        )
        metadata = normalizeProviderMessageMetadata(mergeProviderMessageMetadata(metadata, attributed))
      }
    }
    expect(fixture.requests).toHaveLength(2)
    const assistantId = (await runtime.getSession(sessionId))!.turns[0]!.assistantMessageId!
    await closeDatabase()

    const rows = getMessages(sessionId)
    const stored = rows.find(row => row.id === assistantId)!
    expect(stored.metadata).toContain('hbsProviderMessageMetadataV1')
    const renderer = projectHarnessCoreTranscriptForRenderer(sessionId, rows).find(row => row.id === assistantId)!
    const restored = normalizeProviderMessageMetadata(JSON.parse(renderer.metadata!))!
    expect(restored.providerUsage).toMatchObject({
      inputTokens: 3_150, cacheReadInputTokens: 1_500, cacheWriteInputTokens: 1_590,
      requests: [
        { requestSequence: 1, requestKind: 'session_start', inputTokens: 1_550, cacheReadInputTokens: 0, cacheWriteInputTokens: 1_500,
          cacheAttribution: { cacheReadRatio: 0, cachedInputTokens: 0, ...wireHashes[0] } },
        { requestSequence: 2, requestKind: 'continuation', inputTokens: 1_600, cacheReadInputTokens: 1_500, cacheWriteInputTokens: 90,
          cacheAttribution: { messagePrefixStatus: 'append_only', firstDifferentSection: 'messages', ...wireHashes[1] } },
      ],
    })
    expect(restored.providerUsage?.requests?.[0]?.cacheAttribution).not.toHaveProperty('messagePrefixStatus')
    const ranked = getDb().prepare(fs.readFileSync(path.resolve('scripts/manual/provider-cache-losses.sql'), 'utf8'))
      .all({ since_ms: null, until_ms: null, session_id: sessionId })
    expect(ranked).toMatchObject([
      { seq: 2, comparison: 'wire_route', interval_ms: 4200, unreused_previous_tokens: 50, changed_wire_option_keys: '[]' },
      { seq: 1, comparison: null, unreused_previous_tokens: null },
    ])

    runtime = createHarnessCore({ model: fixture.model, tools, storage: new HbsHarnessStorage({ resolveDatabase: getDb }) })
    await runtime.recoverSession(sessionId)
    for await (const event of runtime.runTurn({ sessionId, message: [{ type: 'text', text: 'Continue after reopening.' }] })) {
      expect(event.type).not.toBe('turn_failed')
    }
    expect(fixture.requests).toHaveLength(3)
    expect(fixture.requests[2]!.system).toEqual(fixture.requests[0]!.system)
    expect(fixture.requests[2]!.messages.slice(0, fixture.requests[1]!.messages.length)).toEqual(fixture.requests[1]!.messages)
    const nextPrompt = JSON.stringify(fixture.requests[2])
    expect(nextPrompt).toContain('Fixture record.')
    for (const diagnostic of ['providerUsage', 'cacheAttribution', 'requestKind', 'chat_dispatch_provider_payload',
      'promptCacheKeyHash', 'wireOptionsHash', 'unreusedPreviousInputTokens', 'changedWireOptionKeys',
      ...wireHashes.flatMap(hashes => [hashes.promptCacheKeyHash, hashes.wireOptionsHash])]) expect(nextPrompt).not.toContain(diagnostic)
  })

  it('serializes an identical public cache boundary through the real Anthropic SDK for independent sessions', async () => {
    const fixture = sdkFixture()
    const runtime = createHarnessCore({ model: fixture.model, tools })
    for (const [sessionId, question] of [['cache-sdk-a', 'First question.'], ['cache-sdk-a', 'Follow up.'], ['cache-sdk-b', 'Different question.']]) {
      fixture.selectSession(sessionId!)
      for await (const event of runtime.runTurn({ sessionId: sessionId!, systemPrompt: promptPayload.systemPrompt, systemPromptCachePrefixLength: promptPayload.systemPromptCachePrefixLength, message: [{ type: 'text', text: question! }] })) {
        expect(event.type).not.toBe('turn_failed')
      }
    }
    expect(fixture.requests).toHaveLength(3)
    for (const request of fixture.requests) {
      expect(request.system).toEqual([{ type: 'text', text: envelope.systemPrompt, cache_control: { type: 'ephemeral' } }])
      expect(request.cache_control).toEqual({ type: 'ephemeral' })
      expect(request.tools).toEqual(fixture.requests[0]!.tools)
    }
    expect(fixture.requests[1]!.messages.slice(0, fixture.requests[0]!.messages.length)).toEqual(fixture.requests[0]!.messages)
    expect(fixture.requests[0]!.messages).not.toEqual(fixture.requests[2]!.messages)
  })
})
