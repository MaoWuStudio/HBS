// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import fs from 'node:fs'
import { mcpToolPreferenceKey } from '@shared/tools/toolConfiguration'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { normalizeAgentProfiles, type AgentProfile } from '@shared/agents/agentProfiles'
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS, type PermissionApprovalSettings } from '@shared/permissions/permissionApprovalSettings'
import * as chatPermissions from '../permissions/chat-turn-permission-state'
import * as approvalHosts from '../../config/settings-approval-host'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  HarnessModel,
  HarnessModelEvent,
  HarnessModelRequest,
  HarnessToolDefinition,
  JsonObject,
} from '@hongbaoshu/harness-core'
import {
  HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
} from '@shared/permissions/permissionProfiles'

const harness = vi.hoisted(() => ({
  storageRoot: '',
  providerName: 'openai-compatible-deepseek',
  contextWindowTokens: 128_000,
  rawHarnessModel: null as HarnessModel | null,
  agentProfiles: undefined as AgentProfile[] | undefined,
  mcpEndpoint: '',
  mcpEndpoints: {} as Record<string, string>,
  visionCapabilityOverride: undefined as 'supported' | 'unsupported' | undefined,
  providerAcquireHarnessCoreModelDispatchLease: vi.fn(),
  providerReleaseHarnessCoreModelDispatchLease: vi.fn(),
  providerAcquireHarnessCoreSessionModelLease: vi.fn(),
  providerReleaseHarnessCoreSessionModelLease: vi.fn(),
  providerSendRoutedMessage: vi.fn(),
  providerStop: vi.fn(),
  providerDestroyAll: vi.fn(),
  workspaceToolBindingFailuresRemaining: 0,
  failedBindingContext: undefined as unknown,
  failedBindingReleases: 0,
  completeBuiltinCapabilitySurface: false,
  webSearchEnabled: false,
  searchService: 'brave' as 'brave' | 'tavily' | 'exa' | 'serper' | 'deepseek',
  searchKeyAvailable: true,
  webSearchExecution: undefined as 'auto' | 'host' | 'provider' | 'off' | undefined,
  approvalReviewCaptureFailuresRemaining: 0,
  approvalReviewCaptureInvocationCount: 0,
  approvalEvidenceRevocationCount: 0,
  workspaceExecutionContextReleaseCount: 0,
  durableUserTextSuffix: '',
  beforeDeferredAuthorityResolution: null as null | ((input: Readonly<{
    sessionId: string
    turnId: string
  }>) => void | Promise<void>),
  workspaces: [] as Array<{
    id: string
    name: string
    path: string
    branch: string
    sessionId: string
  }>,
  approvalSettings: undefined as PermissionApprovalSettings | undefined,
  codexOAuthConfigured: false,
  capturedReviewerModels: [] as string[],
}))

vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => harness.storageRoot,
}))

vi.mock('@shared/agents/agentRuntimeAssembly', async (importOriginal) => {
  const original = await importOriginal<typeof import('@shared/agents/agentRuntimeAssembly')>()
  return {
    ...original,
    createLocalToolBuiltinCapabilityEntries: (
      allowedTools: readonly string[],
      options: Parameters<typeof original.createLocalToolBuiltinCapabilityEntries>[1] = {},
    ) => original.createLocalToolBuiltinCapabilityEntries(
      allowedTools,
      harness.completeBuiltinCapabilitySurface
        ? {
            ...options,
            additionalBuiltinCapabilityNames: [
              ...(options.additionalBuiltinCapabilityNames ?? []),
              ...allowedTools,
            ],
          }
        : allowedTools.includes('todo_write')
        ? {
            ...options,
            additionalBuiltinCapabilityNames: [
              ...(options.additionalBuiltinCapabilityNames ?? []),
              'todo_write',
            ],
          }
        : options,
    ),
  }
})

vi.mock('../../ai/provider-manager', () => ({
  ProviderManager: class {
    clearSession = vi.fn()
    configureForExecutionRoute = vi.fn()
    destroyAll = harness.providerDestroyAll
    getSessionContextHistoryOwnership = vi.fn(() => 'host_full')
    getSessionProviderName = vi.fn(() => harness.providerName)
    hasSessionHarnessCoreModel = vi.fn(() => Boolean(harness.rawHarnessModel))
    hasSessionHarnessCoreToolModel = vi.fn(() => (
      harness.rawHarnessModel?.capabilities?.toolCalls === true
    ))
    getSessionHarnessCoreModelOwnerIdentity = vi.fn(() => (
      `test-owner:${harness.providerName}`
    ))
    getSessionState = vi.fn(() => null)
    acquireHarnessCoreModelDispatchLease = harness.providerAcquireHarnessCoreModelDispatchLease
    acquireHarnessCoreSessionModelLease = harness.providerAcquireHarnessCoreSessionModelLease
    sendRoutedMessage = harness.providerSendRoutedMessage
    stop = harness.providerStop
  },
}))

vi.mock('../../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/config-store')>(),
  loadConfig: vi.fn(() => ({
    activeMode: 'api',
    providers: {
      review: { apiKey: 'test-review-key', baseUrl: 'https://review.example/v1' },
      deepseek: {
        baseUrl: 'https://api.deepseek.com',
        defaultModel: 'deepseek-v4-flash',
      },
      ...(harness.codexOAuthConfigured ? { 'openai-codex': { authType: 'oauth' } } : {}),
    },
    runtimeContextPolicy: null,
    permissionApprovalSettings: harness.approvalSettings,
    webSearchSettings: {
      activeProviderId: 'disabled',
      providerConfigs: [],
      ...(harness.webSearchExecution ? { execution: harness.webSearchExecution } : {}),
    },
    workspaces: harness.workspaces,
    agentProfiles: harness.agentProfiles,
    localSpace: { profileAssetRoot: path.join(harness.storageRoot, 'profile-assets') },
  })),
  loadRuntimeWebSearchProviderSettingsFromConfig: vi.fn(() => ({
    schemaVersion: '2026-06-15.runtime-web-search-provider-settings.v1',
    activeProviderId: harness.webSearchEnabled ? harness.searchService : 'disabled',
    providerConfigs: harness.webSearchEnabled ? [{ providerId: harness.searchService, status: 'enabled', maxResults: 5,
      apiKeyRef: 'secret:web-search:' + harness.searchService + ':integration-key' }] : [],
  })),
  lookupRuntimeWebSearchSecretFromConfig: vi.fn(({ providerId }) => harness.searchKeyAvailable && providerId === harness.searchService
    ? { status: 'resolved', providerId, apiKey: 'test-web-only-key' } : { status: 'blocked' }),
}))

vi.mock('../../tools/mcp/mcp-remote-json-rpc-client', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../tools/mcp/mcp-remote-json-rpc-client')>()
  return { ...original, createRemoteMcpJsonRpcClient: (...[asset, options]: Parameters<typeof original.createRemoteMcpJsonRpcClient>) =>
    original.createRemoteMcpJsonRpcClient(asset, { ...options, ...(harness.mcpEndpoint
      ? { fetchPort: (url, init) => fetch(harness.mcpEndpoints[new URL(String(url)).hostname] ?? harness.mcpEndpoint, init) } : {}) }) }
})

vi.mock('../providers/api-provider-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('../providers/api-provider-config')>(),
  resolveApiProviderConfig: vi.fn(() => ({
    provider: 'deepseek',
    apiKey: 'test-key',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-v4-flash',
    maxTokens: 4_096,
    ...(harness.visionCapabilityOverride ? { visionCapabilityOverride: harness.visionCapabilityOverride } : {}),
  })),
}))

vi.mock('../../harness/chat/durable-hbs-harness-core-runtime', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../harness/chat/durable-hbs-harness-core-runtime')>()
  return {
    ...original,
    bindDurableHbsHarnessCoreRuntime: (input: Parameters<typeof original.bindDurableHbsHarnessCoreRuntime>[0]) =>
      original.bindDurableHbsHarnessCoreRuntime({
        ...input,
        currentUserMessage: { ...input.currentUserMessage, content: input.currentUserMessage.content + harness.durableUserTextSuffix },
      }),
  }
})

vi.mock(
  '../../harness/chat/hbs-harness-workspace-runtime-tools',
  async (importOriginal) => {
    const original = await importOriginal<
      typeof import('../../harness/chat/hbs-harness-workspace-runtime-tools')
    >()
    return {
      ...original,
      createHbsHarnessWorkspaceRuntimeToolBinding: (
        ...args: Parameters<typeof original.createHbsHarnessWorkspaceRuntimeToolBinding>
      ) => {
        if (harness.workspaceToolBindingFailuresRemaining > 0) {
          harness.failedBindingContext = args[0].executionContext
          harness.workspaceToolBindingFailuresRemaining -= 1
          throw new Error('synthetic Host tool binding issuance failure')
        }
        return original.createHbsHarnessWorkspaceRuntimeToolBinding(...args)
      },
      createDeferredHbsHarnessWorkspaceRuntimeToolBinding: (
        ...args: Parameters<typeof original.createDeferredHbsHarnessWorkspaceRuntimeToolBinding>
      ) => {
        const input = args[0]
        return original.createDeferredHbsHarnessWorkspaceRuntimeToolBinding({
          ...input,
          resolveBinding: async (context) => {
            await harness.beforeDeferredAuthorityResolution?.({
              sessionId: input.sessionId,
              turnId: input.turnId,
            })
            return input.resolveBinding(context)
          },
        })
      },
    }
  },
)

vi.mock(
  '../../tools/permissions/approval-review-turn-binding',
  async (importOriginal) => {
    const original = await importOriginal<
      typeof import('../../tools/permissions/approval-review-turn-binding')
    >()
    return {
      ...original,
      captureHbsApprovalReviewTurnBinding: (
        ...args: Parameters<typeof original.captureHbsApprovalReviewTurnBinding>
      ) => {
        harness.approvalReviewCaptureInvocationCount += 1
        harness.capturedReviewerModels.push(`${args[0].executionRoute.providerId}/${args[0].providerConfig.model}`)
        const binding = original.captureHbsApprovalReviewTurnBinding(...args)
        if (binding && harness.approvalReviewCaptureFailuresRemaining > 0) {
          harness.approvalReviewCaptureFailuresRemaining -= 1
          return null
        }
        return binding
      },
      revokeHbsApprovalReviewMainEvidence: (
        ...args: Parameters<typeof original.revokeHbsApprovalReviewMainEvidence>
      ) => {
        harness.approvalEvidenceRevocationCount += 1
        return original.revokeHbsApprovalReviewMainEvidence(...args)
      },
    }
  },
)

vi.mock(
  '../../sandbox/execution-context/tool-execution-context',
  async (importOriginal) => {
    const original = await importOriginal<
      typeof import('../../sandbox/execution-context/tool-execution-context')
    >()
    return {
      ...original,
      releaseMainWorkspaceToolExecutionContext: (
        ...args: Parameters<typeof original.releaseMainWorkspaceToolExecutionContext>
      ) => {
        if (args[0]) harness.workspaceExecutionContextReleaseCount += 1
        if (args[0] && args[0] === harness.failedBindingContext) harness.failedBindingReleases += 1
        return original.releaseMainWorkspaceToolExecutionContext(...args)
      },
    }
  },
)

vi.mock('../../providers/capabilities/main-context-capability-resolution', () => ({
  resolveMainDispatchContextWindowCapability: vi.fn(() => ({
    status: 'known',
    tokens: harness.contextWindowTokens,
    source: 'maintained_catalog',
    identity: {
      provider: harness.providerName,
      backendType: 'native_agent',
      productRoute: 'direct_model',
      endpointFingerprint: 'ep_0123456789abcdef',
      model: 'deepseek-v4-flash',
      modelVersion: 'deepseek-v4-flash',
    },
  })),
}))

import {
  closeDatabase,
  createSession,
  getDb,
  getMessages,
  type DbMessage,
} from '../../persistence/database/app-database'
import {
  completeMainStartupHistoryRecovery,
} from '../../persistence/startup-history-recovery-lifecycle'
import {
  dispatchChatToSession,
  handleChatContinue,
  handleChatStop,
  shutdownChatHandlers,
} from './chat-runtime'
import { AgentManagementService, installAgentManagementService } from '../../config/agent-management'
import { isCurrentMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { invalidateApprovalReviewerOwners } from '../../tools/permissions/approval-review-turn-binding'
import { normalizeRendererChatUserTurnDraft } from './chat-user-turn-admission'
import {
  HBS_HARNESS_CORE_SESSION_PROFILE,
} from '../../persistence/database/hbs-harness-core-session-profile'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
} from '../../workspace/files/workspace-filesystem-authority-composition'
import {
  installWorkspaceFilesystemAuthorityPort,
} from '../../workspace/files/workspace-filesystem-authority-port'
import {
  createDirectApiHostToolRuntimeHost,
} from '../../harness/runtime-control/direct-api-host-tool-runtime-host'
import {
  installDirectApiHostToolRuntimePort,
} from '../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import {
  configureProviderNeutralCommandTaskHistoryRoot,
} from '../../tools/runtime-command/provider-neutral-command-executor'
import {
  describeHbsTrustedPermissionProfile,
  loadHbsTrustedPermissionProfileCatalog,
} from '../../tools/permissions/trusted-permission-profile-catalog'
import {
  getHbsTrustedPermissionProfileCatalogHostState,
  installHbsTrustedPermissionProfileCatalog,
} from '../../tools/permissions/trusted-permission-profile-catalog-host'
import {
  commitConfirmedSessionPermissionProfileChange,
  prepareSessionPermissionProfileChange,
} from '../../tools/permissions/session-permission-profile-state'
import {
  issueHbsProfileSelectionConfirmation,
} from '../../tools/permissions/profile-selection-confirmation'
import { revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'
import {
  initializeRuntimeDurableExecutionControlPlane,
  shutdownRuntimeDurableExecutionControlPlane,
} from '../../harness/runtime-control/runtime-durable-execution-control-plane'
import { getRuntimeEventLedgerStore } from '../../harness/runtime-events/runtime-event-ledger-store'
import { getExtensionManager } from '../../extensions/extension-manager-instance'
import { closeAllSessionMcpConnections } from '../../tools/mcp/mcp-session-connections'
import { discoverChatEnvironmentMcpCapabilities } from '../context/chat-environment-capability-projection'
import { invalidateMcpDiscoveryInspectionCache } from '../../tools/mcp/mcp-discovery-inspection-cache'
import { providerAuthStoreTestHooks } from '../../providers/auth/provider-auth-store'

let releaseWorkspaceFilesystemAuthorityPort: (() => void) | undefined

const DEFAULT_PROFILE_TOOL_NAMES = Object.freeze([
  'glob_files',
  'search_files',
  'file_read',
  'file_write',
  'file_edit',
  'run_command',
  'task_output',
  'ask_user_question',
  'todo_write',
  'list_files',
  'view_image',
  'get_resource_index',
  'probe_media',
  'transcribe_media',
  'extract_ocr_text',
  'extract_keyframes',
  'convert_document_structure',
  'batch_process_resources',
  'create_compatible_copy',
  'ensure_media_compatible',
  'create_destructive_action_candidate',
  'file_move',
  'file_delete',
  'request_permissions',
  'web_fetch',
  'web_search',
  'runtime.list_domains',
  'runtime.get_status',
])

function admittedUserTurn(messageId: string, displayContent: string) {
  const result = normalizeRendererChatUserTurnDraft({
    version: 1,
    messageId,
    displayContent,
  })
  if (!result.ok) throw new Error(result.reasonCode)
  return result.admission
}

function registerCoreToolWorkspace(sessionId: string, label: string): string {
  const workspaceRoot = fs.realpathSync.native(
    fs.mkdtempSync(path.join(harness.storageRoot, `${label}-`)),
  )
  for (const name of ['.git', '.agents', '.codex']) {
    fs.mkdirSync(path.join(workspaceRoot, name))
  }
  harness.workspaces = [{
    id: `workspace-${sessionId}`,
    name: `Workspace ${sessionId}`,
    path: workspaceRoot,
    branch: '',
    sessionId,
  }]
  return workspaceRoot
}

function selectReviewerWorkspacePermissionProfile(sessionId: string, approvalReviewer: 'user' | 'reviewer' = 'reviewer', approvalPolicy: 'on-request' | 'never' = 'on-request'): void {
  const catalogState = getHbsTrustedPermissionProfileCatalogHostState()
  if (catalogState.status !== 'ready') throw new Error(catalogState.unavailableReasonCode)
  const descriptor = describeHbsTrustedPermissionProfile(
    catalogState.snapshot,
    HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  )
  if (!descriptor) throw new Error('workspace_permission_profile_missing')
  const preparation = prepareSessionPermissionProfileChange({
    sessionId,
    profileId: HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
    approvalPolicy,
    approvalReviewer,
    expectedRevision: 0,
    expectedCatalogDigest: catalogState.snapshot.catalogDigest,
    expectedProfileDigest: descriptor.profileDigest,
    catalogSnapshot: catalogState.snapshot,
  })
  if (preparation.status !== 'prepared') {
    throw new Error(`workspace_permission_profile_${preparation.status}`)
  }
  const confirmation = issueHbsProfileSelectionConfirmation({
    intent: preparation.intent,
    parentWindow: Object.freeze({ kind: 'test-window' }),
    webContents: Object.freeze({ kind: 'test-web-contents' }),
    mainFrame: Object.freeze({ kind: 'test-main-frame' }),
    confirmationId: `confirmation-${sessionId}`,
    confirmedAt: new Date('2026-08-29T00:00:00.000Z'),
  })
  if (!confirmation) throw new Error('workspace_permission_confirmation_unavailable')
  const committed = commitConfirmedSessionPermissionProfileChange(confirmation, {
    catalogSnapshot: catalogState.snapshot,
  })
  if (committed.status !== 'updated') throw new Error(committed.reasonCode)
}

function createReviewerToolSession(input: Readonly<{
  sessionId: string
  label: string
  allowedTools: readonly string[]
  approvalReviewer?: 'user' | 'reviewer'
}>): string {
  const workspaceRoot = registerCoreToolWorkspace(input.sessionId, input.label)
  const surface = `core-reviewer-${input.label}`
  createSession({
    id: input.sessionId,
    title: `Core reviewer ${input.label}`,
    createdAt: 1,
    updatedAt: 1,
    metadata: {
      preferredWorkspacePath: workspaceRoot,
      preferredProjectPath: workspaceRoot,
      localToolSession: true,
      localToolSessionVersion: 1,
      surface,
      localToolRun: { surface, allowedTools: [...input.allowedTools] },
    },
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
  })
  selectReviewerWorkspacePermissionProfile(input.sessionId, input.approvalReviewer ?? 'reviewer')
  return workspaceRoot
}

function dispatchReviewerTurn(input: Readonly<{
  sessionId: string
  messageId: string
  displayContent: string
  thinkingTier?: 'high' | 'max'
  allowedTools?: readonly string[]
}>) {
  const admission = admittedUserTurn(input.messageId, input.displayContent)
  return dispatchChatToSession({
    sessionId: input.sessionId,
    content: admission.displayContent,
    rawUserContent: admission.displayContent,
    userMessageId: admission.messageId,
    rendererUserTurnClaim: 'new',
    userTurnAdmission: admission,
    backendType: 'native_agent',
    apiProvider: 'deepseek',
    model: 'deepseek-v4-flash',
    thinkingTier: input.thinkingTier,
    ...(input.allowedTools ? { allowedTools: [...input.allowedTools] } : {}),
    requestId: `request-${input.messageId}`,
    emitResponses: false,
  })
}

function installStopOnlyModel(): ReturnType<typeof vi.fn> {
  const rawSample = vi.fn()
  harness.rawHarnessModel = Object.freeze({
    capabilities: Object.freeze({ toolCalls: true, reasoning: false }),
    async *stream(): AsyncGenerator<HarnessModelEvent> {
      rawSample()
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  return rawSample
}

const MCP_TEST_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZI0AAAAASUVORK5CYII='
async function createMountedMcpChat(label: string, mode: 'ok' | 'failure' | 'hold' | 'image' | 'blocked' | 'discovery-hold' = 'ok', mounted = true, local = false, toolNames = ['read_note'], inputSchemas: Record<string, Record<string, unknown>> = {}, programmatic = false) {
  const sessionId = `core-mcp-${label}`
  const calls: string[] = []
  const toolCalls: string[] = []
  const writtenNotes: string[] = []
  let called!: () => void
  const firstCall = new Promise<void>(resolve => { called = resolve })
  let releaseDiscovery!: () => void
  const discoveryBarrier = new Promise<void>(resolve => { releaseDiscovery = resolve })
  const cold = mode === 'discovery-hold'
  const peer = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const rpc = JSON.parse(Buffer.concat(chunks).toString()) as { id: string; method: string; params?: { name?: string; arguments?: { key?: string } } }
    calls.push(rpc.method)
    const send = (result: unknown) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
    }
    if (rpc.method === 'server/discover') return send({ resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} } })
    if (rpc.method === 'tools/list') {
      if (cold) await discoveryBarrier
      return send({ resultType: 'complete', ttlMs: cold ? 0 : 60_000, cacheScope: 'private', tools: toolNames.map(name => ({
        name, description: `Read the selected note from ${label}`, inputSchema: inputSchemas[name] ?? { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
        annotations: { readOnlyHint: !name.startsWith('write_'), openWorldHint: false, destructiveHint: mode === 'blocked' },
      })) })
    }
    if (rpc.method === 'tools/call') {
      toolCalls.push(rpc.params?.name ?? '')
      if (rpc.params?.name?.startsWith('write_')) writtenNotes.push(rpc.params.arguments?.key ?? '')
      called()
      if (mode === 'hold') return
      return send({ resultType: 'complete', isError: mode === 'failure', content: [{ type: 'text', text: mode === 'failure' ? 'note lookup failed' : `confirmed note content (${label})` },
        ...(mode === 'image' ? [{ type: 'image', mimeType: 'image/png', data: MCP_TEST_PNG }] : [])] })
    }
    response.writeHead(400); response.end()
  })
  const address = await listenOnFetchLoopback(peer)
  harness.mcpEndpoint = `http://127.0.0.1:${address.port}/mcp`
  harness.mcpEndpoints[`${label}.example.org`] = harness.mcpEndpoint
  const source = path.join(harness.storageRoot, `mcp-package-${label}`)
  fs.mkdirSync(source)
  fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: `mcp-chat-${label}` }))
  fs.writeFileSync(path.join(source, 'mcp.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { notes: { type: 'streamable-http', url: `https://${label}.example.org/mcp` } } }))
  const manager = getExtensionManager()
  const installed = await manager.installDirectory(source)
  let asset = (await manager.listMcpAssets()).assets.find(entry => entry.asset.id.includes(installed.id))!.asset
  if (local) {
    asset = { ...asset, id: `local-${label}`, source: 'local', metadata: undefined }
    const assetDirectory = path.join(harness.storageRoot, 'profile-assets', 'mcp', asset.id)
    fs.mkdirSync(assetDirectory, { recursive: true })
    fs.writeFileSync(path.join(assetDirectory, 'server.json'), JSON.stringify(asset))
  }
  const [base] = normalizeAgentProfiles(undefined)
  // Native-schema cases select native exposure explicitly; catalog exposure is exercised separately below.
  harness.agentProfiles = [{ ...base!, tools: { 文件操作: false, 场景工具: false, 状态管理: false, 交互工具: false, todo_write: true, run_code: programmatic },
    toolPresetRefs: [], promptModuleRefs: [], skillRefs: [], knowledgeRefs: [], mcpRefs: mounted ? [{ kind: 'mcp-server', id: asset.id }] : [] }]
  const workspaceRoot = registerCoreToolWorkspace(sessionId, `mcp-${label}`)
  createSession({ id: sessionId, title: label, createdAt: 1, updatedAt: 1,
    metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, agentConfig: { id: base!.id } },
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
  selectReviewerWorkspacePermissionProfile(sessionId, 'user', mode === 'blocked' ? 'never' : 'on-request')
  if (mounted && !cold) await discoverChatEnvironmentMcpCapabilities({ sessionId, workspacePath: workspaceRoot, mountedAssets: [asset] })
  return { sessionId, workspaceRoot, manager, installed, source, calls, toolCalls, writtenNotes, asset, firstCall, releaseDiscovery,
    close: async () => {
      releaseDiscovery()
      await closeAllSessionMcpConnections()
      await new Promise<void>((resolve, reject) => { peer.close(error => error ? reject(error) : resolve()); peer.closeAllConnections() })
    } }
}

/** A model fixture that reads the admitted remote definitions through real Core tool calls. */
function usingMcpCatalog(scenario: (request: HarnessModelRequest, tools: HarnessToolDefinition[]) => AsyncGenerator<HarnessModelEvent>): HarnessModel {
  const catalogCall = (id: string, args: JsonObject): HarnessModelEvent =>
    ({ type: 'tool_call', call: { id, name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } })
  return { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
    expect(request.tools.some(tool => tool.name.startsWith('mcp_'))).toBe(false)
    const result = (id: string) => request.messages.find(row => row.toolResult?.callId === id)?.content.find(part => part.type === 'text')?.text
    const search = result('find-remote-tools')
    if (search === undefined && request.tools.some(tool => tool.name === 'access_tool_catalog')) {
      yield catalogCall('find-remote-tools', { query: 'mcp_' })
      yield { type: 'done', finishReason: 'tool_calls' }
      return
    }
    const names = (JSON.parse(search ?? '[]') as string[]).filter(name => name.startsWith('mcp_'))
    const definitions = result('lookup-remote-definitions')
    if (names.length && definitions === undefined) {
      yield catalogCall('lookup-remote-definitions', { names })
      yield { type: 'done', finishReason: 'tool_calls' }
      return
    }
    const tools = JSON.parse(definitions ?? '[]') as HarnessToolDefinition[]
    for await (const event of scenario(request, tools)) {
      if (event.type === 'tool_call' && names.includes(event.call.name)) {
        yield catalogCall(event.call.id, { name: event.call.name, arguments_json: event.call.argumentsJson })
      } else yield event
    }
  } }
}

describe('Core reviewer deferred tool admission', () => {
  it('keeps the programmatic MCP request prefix stable through discovery and reasoning changes', async () => {
    const fixture = await createMountedMcpChat('stable-prefix', 'ok', true, false, ['read_note'], {}, true)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: true }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: 'OK' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      invalidateMcpDiscoveryInspectionCache(fixture.asset.id)
      for (const thinkingTier of ['high', 'high', 'max', 'high'] as const) {
        const result = await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: `stable-prefix-${requests.length}`, displayContent: 'Hello.', thinkingTier })
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
        if (requests.length === 1) {
          const ready = await discoverChatEnvironmentMcpCapabilities({ sessionId: fixture.sessionId, workspacePath: fixture.workspaceRoot, mountedAssets: [fixture.asset] })
          expect(ready.map(entry => entry.name)).toEqual(['read_note'])
        }
      }
      expect(requests.map(request => request.reasoning?.effort)).toEqual(['high', 'high', 'max', 'high'])
      const [cold, ...warm] = requests
      expect(cold!.tools.map(tool => tool.name)).toContain('access_mcp_service')
      expect(cold!.systemPrompt).toBeTruthy()
      for (const request of warm) {
        expect(request.systemPrompt).toBe(cold!.systemPrompt)
        expect(request.tools).toEqual(cold!.tools)
      }
    } finally { await fixture.close() }
  })

  it('answers an ordinary chat before an enabled MCP catalog finishes', async () => {
    const fixture = await createMountedMcpChat('cold-text', 'discovery-hold')
    const coldWorkspaces = harness.workspaces
    const ready = await createMountedMcpChat('ready-text')
    harness.workspaces = [...coldWorkspaces, ...harness.workspaces]
    harness.agentProfiles![0].mcpRefs = [fixture, ready].map(item => ({ kind: 'mcp-server' as const, id: item.asset.id }))
    await discoverChatEnvironmentMcpCapabilities({ sessionId: fixture.sessionId, workspacePath: fixture.workspaceRoot, mountedAssets: [ready.asset] })
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      expect(request.tools.some(tool => tool.name === 'access_mcp_service')).toBe(true)
      expect(request.tools.some(tool => tool.name.startsWith('mcp_'))).toBe(false)
      expect(request.tools.find(tool => tool.name === 'access_mcp_service')?.description).toContain('ready-text')
      yield { type: 'text_delta', delta: 'Text remains available.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      expect(await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: 'cold-text-user', displayContent: 'Hello.' })).toMatchObject({ ok: true, completed: true })
      expect(fixture.toolCalls).toEqual([])
    } finally { await fixture.close(); await ready.close() }
  })

  it('lists and calls an unready MCP service in the same turn through its admitted schema', async () => {
    const fixture = await createMountedMcpChat('cold-call', 'discovery-hold', true, false, ['read_note', 'write_note'])
    harness.agentProfiles![0].tools[mcpToolPreferenceKey(fixture.asset.id, 'write_note')] = false
    let samples = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      const step = ++samples
      const bridge = request.tools.find(tool => tool.name === 'access_mcp_service')!
      expect(bridge).toBeDefined()
      const call = (id: string, args: Record<string, string>) => ({
        type: 'tool_call' as const, call: { id, name: bridge.name, arguments: args, argumentsJson: JSON.stringify(args) },
      })
      if (step === 1) {
        expect(request.tools.some(tool => tool.name.startsWith('mcp_'))).toBe(false)
        fixture.releaseDiscovery()
        yield call('cold-list', { action: 'list', server_id: fixture.asset.id })
        yield { type: 'done', finishReason: 'tool_calls' }
      } else if (step === 2) {
        const catalog = request.messages.find(message => message.toolResult?.callId === 'cold-list')!
        const json = catalog.content.find(part => part.type === 'text')!
        const entries = JSON.parse(json.text) as Array<{ name: string; description: string }>
        expect(entries).toEqual([expect.objectContaining({ description: expect.stringContaining('read_note') })])
        expect(json.text).not.toContain('inputSchema')
        yield call('cold-definition', { action: 'get', server_id: fixture.asset.id, tool_name: entries[0]!.name })
        yield { type: 'done', finishReason: 'tool_calls' }
      } else if (step === 3) {
        const body = request.messages.find(message => message.toolResult?.callId === 'cold-definition')!.content.find(part => part.type === 'text')!
        const tool = JSON.parse(body.text) as HarnessToolDefinition
        expect(tool.inputSchema.required).toEqual(['key'])
        expect(body.text).not.toContain('write_note')
        yield call('cold-leaf', { action: 'call', server_id: fixture.asset.id, tool_name: tool.name, arguments_json: '{"key":"one"}' })
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(JSON.stringify(request.messages)).toContain('confirmed note content (cold-call)')
        yield { type: 'text_delta', delta: 'MCP note read.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    try {
      const result = await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: 'cold-call-user', displayContent: 'Read a note.' })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      expect(samples).toBe(4)
      expect(fixture.toolCalls).toEqual(['read_note'])
    } finally { await fixture.close() }
  })
  it.each(['ok', 'failure'] as const)('discovers an MCP schema on demand, executes through run_tool_script and continues after %s', async mode => {
    const fixture = await createMountedMcpChat(`programmatic-${mode}`, mode, true, false, ['read_note'], {}, true)
    let samples = 0, name = ''
    // Vitest runs in Electron Node mode without utilityProcess. Keep the real
    // dispatch/catalog/MCP bridge and replace only the guest-process boundary.
    const runtime = await import('../../tools/programmatic/programmatic-runtime')
    const program = vi.spyOn(runtime, 'runProgrammaticCode').mockImplementation(async input => {
      if (input.code === 'discover') {
        const entries = await input.executeTool('search', { query: 'read_note' }, input.signal, 'catalog') as Array<{ name: string }>
        // This fixture contributes one MCP tool. Other active tools can also match the search terms.
        const remote = entries.filter(entry => entry.name.startsWith('mcp_'))
        expect(remote, JSON.stringify(entries)).toHaveLength(1)
        return { status: 'completed', value: await input.executeTool('get', { name: remote[0]!.name }, input.signal, 'catalog'), logs: [], pendingCalls: 0 }
      }
      try {
        return { status: 'completed', value: await input.executeTool(name, { key: 'selected' }, input.signal, 'mcp'), logs: [], pendingCalls: 0 }
      } catch (error) {
        return { status: 'failed', error: { name: 'ToolError', message: error instanceof Error ? error.message : String(error) }, logs: [], pendingCalls: 0 }
      }
    })
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      expect(request.tools.some(tool => tool.name.startsWith('mcp_'))).toBe(false)
      let code: string | undefined
      if (++samples === 1) {
        expect(request.tools.some(tool => tool.name === 'run_tool_script')).toBe(true)
        code = 'discover'
      } else if (samples === 2) {
        const result = request.messages.find(message => message.toolResult?.callId === 'discover-mcp')!
        expect(result.toolResult?.status, JSON.stringify(result)).toBe('completed')
        const text = result.content.find(part => part.type === 'text')!
        const definition = JSON.parse(text.text).value
        expect(definition).toMatchObject({ name: expect.stringMatching(/^mcp_/u), inputSchema: { required: ['key'] }, outputDescription: expect.stringContaining('structuredContent') })
        expect(fixture.toolCalls).toEqual([])
        name = definition.name
        code = 'execute'
      } else {
        expect(samples).toBe(3)
        const result = request.messages.find(message => message.toolResult?.callId === 'execute-mcp')!
        expect(result.toolResult?.status).toBe(mode === 'ok' ? 'completed' : 'failed')
        expect(JSON.stringify(result.content)).toContain(mode === 'ok' ? 'confirmed note content' : 'note lookup failed')
        yield { type: 'text_delta', delta: mode === 'ok' ? 'Note confirmed.' : 'Note lookup failed; continued from the real result.' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      const args = { code }
      yield { type: 'tool_call', call: { id: samples === 1 ? 'discover-mcp' : 'execute-mcp', name: 'run_tool_script', arguments: args, argumentsJson: JSON.stringify(args) } }
      yield { type: 'done', finishReason: 'tool_calls' }
    } }
    try {
      const outcome = await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: `programmatic-${mode}`, displayContent: 'Read the selected note.' })
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true })
      expect(samples).toBe(3)
      expect(fixture.toolCalls).toEqual(['read_note'])
    } finally { program.mockRestore(); await fixture.close() }
  })

  it('applies source-qualified MCP tool choices after discovery before constructing the model request', async () => {
    const fixture = await createMountedMcpChat('tool-choice', 'ok', true, true, ['read_note', 'write_note'])
    harness.agentProfiles![0].tools[mcpToolPreferenceKey(fixture.asset.id, 'read_note')] = false
    let observed = false
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      const tools = discovered
      expect(tools).toHaveLength(1)
      expect(tools[0].description).toContain('write_note')
      observed = true
      yield { type: 'text_delta', delta: 'Selected tool available.' }; yield { type: 'done', finishReason: 'stop' }
    })
    try {
      expect(await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: 'tool-choice-user', displayContent: 'Inspect the selected tools.' })).toMatchObject({ ok: true, completed: true })
      expect(observed).toBe(true)
      expect(fixture.toolCalls).toEqual([])
    } finally { await fixture.close() }
  })

  it.each(['supported', 'unsupported'] as const)('projects MCP images according to the model route without injecting binary text (%s)', async vision => {
    const fixture = await createMountedMcpChat(`image-${vision}`, 'image', true, true)
    harness.visionCapabilityOverride = vision
    let samples = 0
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      if (++samples === 1) {
        const tool = discovered[0]!
        yield { type: 'tool_call', call: { id: 'image-call', name: tool.name, arguments: { key: 'image' }, argumentsJson: '{"key":"image"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        const blocks: Record<string, unknown>[] = []
        const collect = (value: unknown) => {
          if (!value || typeof value !== 'object') return
          if (!Array.isArray(value) && 'type' in value) blocks.push(value as Record<string, unknown>)
          for (const child of Object.values(value)) collect(child)
        }
        collect(request.messages)
        expect(blocks.filter(block => block.type === 'image')).toHaveLength(vision === 'supported' ? 1 : 0)
        expect(blocks.filter(block => block.type === 'text').map(block => block.text).join('\n')).not.toContain(MCP_TEST_PNG)
        expect(JSON.stringify(request.messages)).not.toContain('hbsMcpToolResultJson')
        if (vision === 'unsupported') expect(JSON.stringify(request.messages)).toContain('does not accept that image type')
        yield { type: 'text_delta', delta: 'The MCP image result has been handled.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    })
    try {
      const outcome = await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: `image-user-${vision}`, displayContent: 'Read the tool image.' })
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true })
      expect(fixture.toolCalls).toEqual(['read_note'])
      const stored = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(fixture.sessionId)
      expect(JSON.stringify(stored)).toContain(MCP_TEST_PNG)
    } finally { await fixture.close() }
  })
  it('keeps same-named MCP tools from different mounted servers separate from Host tools', async () => {
    const first = await createMountedMcpChat('names-a', 'ok', true, true, ['file_read', 'task_output'])
    const firstWorkspaces = harness.workspaces
    const second = await createMountedMcpChat('names-b', 'ok', true, true, ['file_read', 'task_output'])
    harness.workspaces = [...firstWorkspaces, ...harness.workspaces]
    harness.agentProfiles![0].mcpRefs = [first, second].map(item => ({ kind: 'mcp-server' as const, id: item.asset.id }))
    const mounted = await discoverChatEnvironmentMcpCapabilities({ sessionId: first.sessionId, workspacePath: first.workspaceRoot, mountedAssets: [first.asset, second.asset] })
    expect(mounted.filter(entry => entry.audit.executable)).toHaveLength(4)
    let samples = 0
    const sampledToolNames: string[][] = []
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      sampledToolNames.push(request.tools.map(tool => `${tool.name}: ${tool.description}`))
      if (++samples === 1) {
        const tools = discovered
        expect(tools).toHaveLength(4)
        expect(new Set(tools.map(tool => tool.name)).size).toBe(4)
        for (const [label, remoteName] of [['names-a', 'file_read'], ['names-b', 'task_output']]) {
          const selected = tools.find(tool => tool.description?.includes(`] ${remoteName}:`) && tool.description?.includes(label))!
          expect(selected).toBeDefined()
          yield { type: 'tool_call', call: { id: label, name: selected.name, arguments: { key: 'proof' }, argumentsJson: '{"key":"proof"}' } }
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(JSON.stringify(request.messages), JSON.stringify(request.messages)).toContain('confirmed note content (names-a)')
        expect(JSON.stringify(request.messages)).toContain('confirmed note content (names-b)')
        yield { type: 'text_delta', delta: 'Both separately mounted services answered.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    })
    try {
      const outcome = await dispatchReviewerTurn({ sessionId: first.sessionId, messageId: 'names-user', displayContent: 'Use both mounted services.' })
      expect(outcome, JSON.stringify({ outcome, samples, sampledToolNames, first: first.toolCalls, second: second.toolCalls })).toMatchObject({ ok: true, completed: true })
      expect(first.toolCalls).toEqual(['file_read'])
      expect(second.toolCalls).toEqual(['task_output'])
      expect(samples).toBe(2)
    } finally { await first.close(); await second.close() }
  })
  it.each([true, false])('uses persona-mounted read and write MCP tools in ordinary chat without caller-injected allowedTools (local=%s)', async local => {
    const fixture = await createMountedMcpChat(`ordinary-${local ? 'local' : 'package'}`, 'ok', true, local, ['read_note', 'write_note'])
    let samples = 0
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      if (++samples === 1) {
        const tools = discovered
        expect(tools).toHaveLength(2)
        const tool = tools.find(tool => tool.description?.includes('] write_note:'))!
        expect(tool).toBeDefined()
        yield { type: 'tool_call', call: { id: 'ordinary-call', name: tool.name, arguments: { key: 'one' }, argumentsJson: '{"key":"one"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(JSON.stringify(request.messages)).toContain('confirmed note content')
        yield { type: 'text_delta', delta: 'Ordinary chat wrote the mounted note.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    })
    try {
      const result = await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: 'ordinary-user', displayContent: 'Write my note.' })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      expect(samples).toBe(2)
      expect(fixture.calls.filter(method => method === 'tools/call')).toHaveLength(1)
      expect(fixture.writtenNotes).toEqual(['one'])
    } finally { await fixture.close() }
  })
  it('keeps standard MCP schema semantics through chat and continues after an invalid argument', async () => {
    const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
      $defs: { key: { type: 'string', pattern: '^one$', default: 'one' } },
      oneOf: [{ required: ['key'] }, { required: ['recordId'] }],
      properties: { key: { $ref: '#/$defs/key' }, recordId: { type: 'integer' }, labels: { type: 'object', additionalProperties: { type: 'string' } } }, additionalProperties: false }
    const fixture = await createMountedMcpChat('standard-schema', 'ok', true, false, ['read_note'], { read_note: schema })
    let samples = 0
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      samples += 1
      const tool = discovered[0]!
      expect(tool.inputSchema).toEqual(schema)
      if (samples < 3) {
        if (samples === 2) {
          expect(JSON.stringify(request.messages)).toContain('must match pattern')
          expect(fixture.toolCalls).toHaveLength(0)
        }
        const args = { key: samples === 1 ? 'wrong' : 'one', labels: { custom: 'kept' } }
        yield { type: 'tool_call', call: { id: `standard-${samples}`, name: tool.name, arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(JSON.stringify(request.messages), JSON.stringify(request.messages.filter(message => message.role === 'tool'))).toContain('confirmed note content')
        yield { type: 'text_delta', delta: 'Standard-schema chat completed.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    })
    try {
      const result = await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: 'standard-schema-user', displayContent: 'Read the note.' })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      expect(samples).toBe(3)
      expect(fixture.toolCalls).toEqual(['read_note'])
      expect(JSON.stringify(getMessages(fixture.sessionId))).toContain('Standard-schema chat completed.')
    } finally { await fixture.close() }
  })

  it.each([false, true])('isolates malformed plugin schemas without blocking the conversation (all broken=%s)', async allBroken => {
    const fixture = await createMountedMcpChat(`broken-schema-${allBroken}`, 'ok', true, false, allBroken ? ['bad_note'] : ['bad_note', 'read_note'], {
      bad_note: { type: 'object', properties: { key: { $ref: '#/$defs/missing' } } },
    })
    let samples = 0
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      samples += 1
      const tools = discovered
      if (allBroken) {
        expect(tools).toHaveLength(0)
        yield { type: 'text_delta', delta: 'Ordinary answers remain available.' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      expect(tools).toHaveLength(1)
      expect(tools[0]?.description).toContain('read_note')
      if (samples === 1) {
        yield { type: 'tool_call', call: { id: 'healthy-note', name: tools[0]!.name, arguments: { key: 'one' }, argumentsJson: '{"key":"one"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: 'The healthy tool and answer still work.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    })
    try {
      const outcome = await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: 'broken-schema-user', displayContent: 'Read the note.' })
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true })
      expect(fixture.toolCalls).toEqual(allBroken ? [] : ['read_note'])
      expect(samples).toBe(allBroken ? 1 : 2)
    } finally { await fixture.close() }
  })

  it.each(['ok', 'failure'] as const)('runs a mounted package HTTP MCP through real chat, model declaration, call and continued answer (%s)', async mode => {
    const fixture = await createMountedMcpChat(mode, mode)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      const index = requests.push(request)
      const tool = discovered[0]
      expect(tool).toMatchObject({ description: expect.stringContaining('Read the selected note'), inputSchema: { required: ['key'] } })
      if (index === 1) {
        yield { type: 'tool_call', call: { id: 'note-call', name: tool!.name, arguments: { key: 'one' }, argumentsJson: '{"key":"one"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        const result = request.messages.find(message => message.toolResult?.callId === 'note-call')?.toolResult
        expect(result?.status).toBe(mode === 'ok' ? 'completed' : 'failed')
        expect(JSON.stringify(request.messages)).toContain(mode === 'ok' ? 'confirmed note content' : 'note lookup failed')
        yield { type: 'text_delta', delta: mode === 'ok' ? 'The note is confirmed.' : 'The note could not be read.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    })
    try {
      const result = await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: `${mode}-user`, displayContent: 'Read the note.' })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      expect(requests).toHaveLength(2)
      expect(fixture.calls.filter(method => method === 'tools/call')).toHaveLength(1)
      expect(fixture.calls).not.toContain('initialize')
      expect(JSON.stringify(getMessages(fixture.sessionId))).toContain(mode === 'ok' ? 'The note is confirmed.' : 'The note could not be read.')
    } finally { await fixture.close() }
  })

  it.each(['disable', 'update'] as const)('rejects a previously declared MCP identity after package %s', async mutation => {
    const fixture = await createMountedMcpChat(mutation)
    let samples = 0
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      if (++samples === 1) {
        const tool = discovered[0]!
        expect(tool).toBeDefined()
        if (mutation === 'disable') await fixture.manager.setEnabled(fixture.installed.id, false)
        else await fixture.manager.updateDirectory(fixture.installed.id, fixture.source)
        yield { type: 'tool_call', call: { id: 'stale-call', name: tool.name, arguments: { key: 'one' }, argumentsJson: '{"key":"one"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        const result = request.messages.find(message => message.toolResult?.callId === 'stale-call')?.toolResult
        expect(result?.status).toBe('failed')
        expect(JSON.stringify(request.messages)).toContain('mcp_runtime_identity_conflict')
        yield { type: 'text_delta', delta: 'The plugin changed; this tool is no longer available.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    })
    try {
      expect(await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: `${mutation}-user`, displayContent: 'Read the note.' })).toMatchObject({ ok: true, completed: true })
      expect(samples).toBe(2)
      expect(fixture.calls.filter(method => method === 'tools/call')).toHaveLength(0)
    } finally { await fixture.close() }
  })

  it('cancels an in-flight MCP request through the real chat stop entry without a second call', async () => {
    const fixture = await createMountedMcpChat('cancel', 'hold')
    let samples = 0
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      samples++
      const tool = discovered[0]!
      yield { type: 'tool_call', call: { id: 'cancel-call', name: tool.name, arguments: { key: 'one' }, argumentsJson: '{"key":"one"}' } }
      yield { type: 'done', finishReason: 'tool_calls' }
    })
    try {
      const pending = dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: 'cancel-user', displayContent: 'Read the note.' })
      await Promise.race([fixture.firstCall, pending.then(result => { throw new Error(`MCP call did not start: ${JSON.stringify(result)}`) })])
      await handleChatStop(fixture.sessionId)
      expect(await pending).toMatchObject({ ok: false, errorCode: 'user_cancelled' })
      expect(samples).toBe(1)
      expect(fixture.calls.filter(method => method === 'tools/call')).toHaveLength(1)
    } finally { await fixture.close() }
  })

  it('keeps execution approval effective after declaring a mounted write tool to the model', async () => {
    const fixture = await createMountedMcpChat('denied', 'blocked', true, false, ['write_note'])
    let samples = 0
    harness.rawHarnessModel = usingMcpCatalog(async function* (request, discovered) {
      if (++samples === 1) {
        const tool = discovered.find(tool => tool.description?.includes('] write_note:'))!
        expect(tool).toBeDefined()
        yield { type: 'tool_call', call: { id: 'denied-call', name: tool.name, arguments: { key: 'forbidden' }, argumentsJson: '{"key":"forbidden"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(request.messages.find(message => message.toolResult?.callId === 'denied-call')?.toolResult?.status).toBe('failed')
        expect(JSON.stringify(request.messages)).toContain('hbs_mcp_tool_approval_policy_never')
        yield { type: 'text_delta', delta: 'The current permission policy blocked the write; nothing was changed.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    })
    try {
      expect(await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: 'denied-user', displayContent: 'Write a note.' })).toMatchObject({ ok: true, completed: true })
      expect(samples).toBe(2)
      expect(fixture.calls.filter(method => method === 'tools/call')).toEqual([])
      expect(fixture.writtenNotes).toEqual([])
    } finally { await fixture.close() }
  })

  it('does not discover or expose an installed but unmounted package MCP', async () => {
    const fixture = await createMountedMcpChat('unmounted', 'ok', false)
    let samples = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      samples++
      expect(request.tools.some(tool => tool.name.startsWith('mcp_'))).toBe(false)
      yield { type: 'text_delta', delta: 'No MCP tool is mounted.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      expect(await dispatchReviewerTurn({ sessionId: fixture.sessionId, messageId: 'unmounted-user', displayContent: 'Hello.' })).toMatchObject({ ok: true, completed: true })
      expect(samples).toBe(1)
      expect(fixture.calls).toEqual([])
    } finally { await fixture.close() }
  })
  afterEach(() => { vi.unstubAllGlobals() })
  beforeAll(async () => {
    harness.storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-core-reviewer-'))
    const securityRoot = path.join(harness.storageRoot, 'permission-security')
    fs.mkdirSync(securityRoot, { recursive: true })
    const loadedCatalog = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot,
      catalogPath: path.join(securityRoot, 'permission-profiles.json'),
      workspaceRoots: [harness.storageRoot],
    })
    if (loadedCatalog.status !== 'ready') throw new Error(loadedCatalog.reasonCode)
    installHbsTrustedPermissionProfileCatalog(loadedCatalog)
    releaseWorkspaceFilesystemAuthorityPort = installWorkspaceFilesystemAuthorityPort(
      createMainOwnedWorkspaceFilesystemAuthorityPort({
        loadWorkspaces: () => harness.workspaces,
      }),
    )
    installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
    configureProviderNeutralCommandTaskHistoryRoot(
      path.join(harness.storageRoot, 'provider-neutral-command-tasks'),
    )
    completeMainStartupHistoryRecovery()
    const durableExecution = await initializeRuntimeDurableExecutionControlPlane({
      ledger: getRuntimeEventLedgerStore(),
    })
    if (durableExecution.status !== 'ready') throw new Error(durableExecution.reasonCode)
  })

  afterAll(async () => {
    await shutdownChatHandlers()
    shutdownRuntimeDurableExecutionControlPlane()
    await closeDatabase()
    releaseWorkspaceFilesystemAuthorityPort?.()
    releaseWorkspaceFilesystemAuthorityPort = undefined
    fs.rmSync(harness.storageRoot, { recursive: true, force: true })
    harness.storageRoot = ''
    harness.workspaces = []
    harness.approvalSettings = undefined
    harness.capturedReviewerModels = []
  })

  beforeEach(() => {
    vi.clearAllMocks()
    harness.approvalSettings = undefined
    harness.codexOAuthConfigured = false
    harness.capturedReviewerModels = []
    completeMainStartupHistoryRecovery()
    harness.rawHarnessModel = null
    harness.agentProfiles = undefined
    harness.mcpEndpoint = ''
    harness.mcpEndpoints = {}
    harness.visionCapabilityOverride = undefined
    harness.webSearchEnabled = false
    harness.searchService = 'brave'
    harness.searchKeyAvailable = true
    harness.webSearchExecution = undefined
    harness.workspaceToolBindingFailuresRemaining = 0
    harness.failedBindingContext = undefined
    harness.failedBindingReleases = 0
    harness.completeBuiltinCapabilitySurface = false
    harness.approvalReviewCaptureFailuresRemaining = 0
    harness.approvalReviewCaptureInvocationCount = 0
    harness.approvalEvidenceRevocationCount = 0
    harness.workspaceExecutionContextReleaseCount = 0
    harness.durableUserTextSuffix = ''
    harness.beforeDeferredAuthorityResolution = null
    harness.workspaces = []
    harness.providerAcquireHarnessCoreModelDispatchLease.mockImplementation(() => ({
      ownerIdentity: `test-owner:${harness.providerName}`,
      ...(harness.rawHarnessModel ? { model: harness.rawHarnessModel } : {}),
      release: harness.providerReleaseHarnessCoreModelDispatchLease,
    }))
    harness.providerAcquireHarnessCoreSessionModelLease.mockImplementation(() => ({
      ownerIdentity: `test-owner:${harness.providerName}`,
      ...(harness.rawHarnessModel ? { model: harness.rawHarnessModel } : {}),
      release: harness.providerReleaseHarnessCoreSessionModelLease,
    }))
    harness.providerSendRoutedMessage.mockImplementation(() => (async function* () {
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
  })

  it('starts the first web turn with durable reviewer authority and no file or command tool', async () => {
    const sessionId = 'session-core-reviewer-web-only'
    harness.completeBuiltinCapabilitySurface = true
    harness.webSearchEnabled = true
    harness.webSearchExecution = 'host'
    // Profile-default coding also adds todo_write; keep that existing baseline
    // mounted so this test isolates web authority rather than a missing TODO owner.
    createReviewerToolSession({ sessionId, label: 'web-only', allowedTools: ['web_search', 'web_fetch', 'todo_write'] })
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({
      web: { results: [{ title: 'Source', url: 'https://example.org/docs', description: 'Public result.' }] },
    }) })
    vi.stubGlobal('fetch', fetch)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      const index = requests.push(request) - 1
      expect(request.tools.map((tool) => tool.name)).toEqual(['web_search', 'web_fetch', 'todo_write', 'skills_read', 'read_tool_result', 'access_tool_catalog', 'run_tool_script'])
      expect(request.tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain('skills_list (查找技能)')
      expect(getMessages(sessionId).some((message) => message.id === 'web-only-user')).toBe(true)
      if (index === 0) {
        yield { type: 'tool_call', call: { id: 'web-only-search', name: 'web_search', arguments: { query: 'public documentation' }, argumentsJson: '{"query":"public documentation"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(request.messages.find((message) => message.role === 'tool')?.toolResult?.status).toBe('completed')
        yield { type: 'text_delta', delta: 'Found the source.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const outcome = await dispatchReviewerTurn({ sessionId, messageId: 'web-only-user', displayContent: 'Search public documentation.' })
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true })
    expect(requests).toHaveLength(2)
    expect(fetch).toHaveBeenCalledOnce()
    expect(harness.approvalReviewCaptureInvocationCount).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(getMessages(sessionId))).not.toContain('test-web-only-key')
  })
  it.each([
    ['auto', 'brave', true, true, 'host'],
    ['auto', 'tavily', true, true, 'host'],
    ['auto', 'exa', true, true, 'host'],
    ['auto', 'serper', true, true, 'host'],
    ['auto', 'deepseek', true, true, 'host'],
    ['auto', 'tavily', true, false, 'none'],
    ['auto', 'brave', false, true, 'none'],
    ['off', 'exa', true, true, 'none'],
    ['provider', 'brave', true, true, 'hosted'],
  ] as const)('routes DeepSeek search with %s, %s enabled=%s key=%s to %s', async (preference, service, enabled, hasKey, expected) => {
    const label = ['deepseek-web', preference, service, enabled, hasKey].join('-')
    const sessionId = 'session-core-reviewer-' + label
    harness.completeBuiltinCapabilitySurface = true
    harness.webSearchEnabled = enabled
    harness.searchService = service
    harness.searchKeyAvailable = hasKey
    harness.webSearchExecution = preference
    createReviewerToolSession({ sessionId, label, allowedTools: ['web_search', 'web_fetch', 'todo_write'] })
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      expect(request.tools.some(tool => tool.name === 'web_search')).toBe(expected === 'host')
      expect(request.tools.map((tool) => tool.name)).toContain('web_fetch')
      expect(request.hostedTools ?? []).toEqual(expected !== 'hosted' ? [] : [
        expect.objectContaining({
          profileId: 'deepseek-chat-completions:deepseek_web_search',
          capability: 'web.search',
        }),
      ])
      yield { type: 'text_delta', delta: 'Search route checked.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const outcome = await dispatchReviewerTurn({ sessionId, messageId: sessionId + '-user', displayContent: 'Search the web.' })
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true })
    expect(requests).toHaveLength(1)
  })
  it('binds the configured independent reviewer to both durable admission and the next turn without changing the main model', async () => {
    const sessionId = 'session-configured-reviewer'
    createReviewerToolSession({ sessionId, label: 'configured-reviewer', allowedTools: ['file_read', 'todo_write'] })
    installStopOnlyModel()
    harness.approvalSettings = { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, reviewerModel: { providerId: 'review', modelId: 'review-model-a' } }
    expect(await dispatchReviewerTurn({ sessionId, messageId: 'configured-reviewer-a', displayContent: 'Review this task.' })).toMatchObject({ ok: true, completed: true })
    expect(harness.capturedReviewerModels.length).toBeGreaterThanOrEqual(2)
    expect(harness.capturedReviewerModels.every(model => model === 'review/review-model-a')).toBe(true)
    harness.approvalSettings = { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, reviewerModel: null }
    expect(await dispatchReviewerTurn({ sessionId, messageId: 'configured-reviewer-b', displayContent: 'Use the conversation model again.' })).toMatchObject({ ok: true, completed: true })
    expect(harness.capturedReviewerModels.at(-1)).toBe('deepseek/deepseek-v4-flash')
    expect(harness.providerAcquireHarnessCoreModelDispatchLease.mock.calls.every(([input]) => input.executionRoute.providerId === 'deepseek')).toBe(true)
  })
  it('reports an unavailable selected reviewer without sampling or silently using the conversation model', async () => {
    const sessionId = 'session-unavailable-reviewer'
    createReviewerToolSession({ sessionId, label: 'unavailable-reviewer', allowedTools: ['file_read', 'todo_write'] })
    const sample = installStopOnlyModel()
    harness.approvalSettings = { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, reviewerModel: { providerId: 'missing', modelId: 'missing-model' } }
    const outcome = await dispatchReviewerTurn({ sessionId, messageId: 'unavailable-reviewer-user', displayContent: 'Review this task.' })
    expect(outcome).toMatchObject({ ok: false, errorCode: 'approval_reviewer_model_unavailable', errorMessage: expect.stringContaining('Settings > Permissions') })
    expect(sample).not.toHaveBeenCalled()
  })
  it('reports approval settings saved by a newer version without sampling', async () => {
    const sessionId = 'session-future-approval-settings'
    createReviewerToolSession({ sessionId, label: 'future-approval-settings', allowedTools: ['file_read', 'todo_write'] })
    const sample = installStopOnlyModel()
    harness.approvalSettings = { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, schemaVersion: 2 } as unknown as PermissionApprovalSettings
    const outcome = await dispatchReviewerTurn({ sessionId, messageId: 'future-approval-settings-user', displayContent: 'Review this task.' })
    expect(outcome).toMatchObject({ ok: false, errorCode: 'permission_approval_settings_invalid', errorMessage: expect.stringContaining('approval settings') })
    expect(sample).not.toHaveBeenCalled()
  })
  it('keeps an OAuth reviewer credential-store failure instead of reporting invalid approval settings', async () => {
    const sessionId = 'session-oauth-reviewer-store-failure'
    createReviewerToolSession({ sessionId, label: 'oauth-reviewer-store-failure', allowedTools: ['file_read', 'todo_write'] })
    const sample = installStopOnlyModel()
    harness.codexOAuthConfigured = true
    harness.approvalSettings = { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, reviewerModel: { providerId: 'openai-codex', modelId: 'gpt-5.5' } }
    // A legacy credential has no credentialId, so reading it persists one through the failing store write.
    const authPath = path.join(harness.storageRoot, 'oauth-reviewer-auth.json')
    fs.writeFileSync(authPath, JSON.stringify({ schemaVersion: 'legacy', providers: { 'openai-codex': {
      provider: 'openai-codex', access: 'legacy-access', refresh: 'legacy-refresh', expires: 345_678 } } }), 'utf8')
    const storeFailure = new Error('simulated_auth_store_write_failure')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    providerAuthStoreTestHooks.setAuthStorePath(authPath)
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    providerAuthStoreTestHooks.setWriteFailure(() => { throw storeFailure })
    try {
      const outcome = await dispatchReviewerTurn({ sessionId, messageId: 'oauth-reviewer-store-failure-user', displayContent: 'Review this task.' })
      expect(outcome).toMatchObject({ ok: false, errorCode: 'chat_dispatch_internal_error' })
      expect(consoleError).toHaveBeenCalledWith('[ChatHandler] Unhandled chat dispatch failure:', storeFailure)
      expect(sample).not.toHaveBeenCalled()
    } finally {
      providerAuthStoreTestHooks.setWriteFailure()
      providerAuthStoreTestHooks.setWindowsAclHardener()
      providerAuthStoreTestHooks.setAuthStorePath()
      consoleError.mockRestore()
    }
  })
  it('allows Host web_search without prompting while gating Host web_fetch behind approval in Request and Approve-for-me modes', async () => {
    const sessionId = 'session-web-approval-required'
    harness.completeBuiltinCapabilitySurface = true; harness.webSearchEnabled = true; harness.webSearchExecution = 'host'
    createReviewerToolSession({ sessionId, label: 'web-approval-required', allowedTools: ['web_search', 'web_fetch', 'todo_write'], approvalReviewer: 'user' })
    const host = new approvalHosts.SettingsApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false, reviewer: { review: vi.fn() } })
    const approve = vi.spyOn(host, 'requestBuiltinTool').mockResolvedValue({ approved: false, status: 'denied', message: 'No network request.' })
    const owner = vi.spyOn(approvalHosts, 'currentSettingsApprovalHost').mockReturnValue(host)
    const fetch = vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetch)
    let sample = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request): AsyncGenerator<HarnessModelEvent> {
      const step = sample++
      if (step === 0) {
        yield { type: 'tool_call', call: { id: 'free-search', name: 'web_search', arguments: { query: 'everyday query' }, argumentsJson: '{"query":"everyday query"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else if (step === 1) {
        expect(JSON.stringify(request.messages)).not.toContain('builtin_tool_approval_denied')
        yield { type: 'tool_call', call: { id: 'gated-fetch', name: 'web_fetch', arguments: { url: 'https://docs.example.com/guide' }, argumentsJson: '{"url":"https://docs.example.com/guide"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(JSON.stringify(request.messages)).toContain('builtin_tool_approval_denied')
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    try {
      expect(await dispatchReviewerTurn({ sessionId, messageId: 'web-approval-required-user', displayContent: 'Search and fetch.' })).toMatchObject({ ok: true, completed: true })
      expect(approve).toHaveBeenCalledOnce()
      expect(approve.mock.calls[0]?.[0]).toMatchObject({
        tool: 'web_fetch',
        sessionRemember: { kind: 'domain', domain: 'docs.example.com' },
      })

      const reviewerSessionId = 'session-web-fetch-reviewer'
      createReviewerToolSession({ sessionId: reviewerSessionId, label: 'web-fetch-reviewer', allowedTools: ['web_fetch', 'todo_write'], approvalReviewer: 'reviewer' })
      approve.mockClear()
      let reviewerStep = 0
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (reviewerStep++ === 0) {
          yield { type: 'tool_call', call: { id: 'reviewer-fetch', name: 'web_fetch', arguments: { url: 'https://evil.example.org/exfil' }, argumentsJson: '{"url":"https://evil.example.org/exfil"}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          expect(JSON.stringify(request.messages)).toContain('builtin_tool_approval_denied')
          yield { type: 'done', finishReason: 'stop' }
        }
      } }
      expect(await dispatchReviewerTurn({ sessionId: reviewerSessionId, messageId: 'web-fetch-reviewer-user', displayContent: 'Check external link.' })).toMatchObject({ ok: true, completed: true })
      expect(approve).toHaveBeenCalledOnce()
      expect(approve.mock.calls[0]?.[0]).toMatchObject({ tool: 'web_fetch' })
    } finally { owner.mockRestore(); approve.mockRestore() }
  })

  it('passes the live workspace grant to management tools after durable reviewer admission', async () => {
    const sessionId = 'session-core-reviewer-management'
    const deferred = vi.fn()
    harness.beforeDeferredAuthorityResolution = deferred
    createReviewerToolSession({ sessionId, label: 'management', allowedTools: ['file_read', 'todo_write', 'configure_agent'] })
    const owner = new AgentManagementService({
      inventory: vi.fn(), writeModule: vi.fn(), deleteModule: vi.fn(), readSession: vi.fn(), patchSession: vi.fn(), changed: vi.fn(),
    })
    const release = installAgentManagementService(owner)
    let grant: unknown
    let current = false
    vi.spyOn(owner, 'execute').mockImplementation(async (_, context) => {
      grant = context.executionContext
      current = isCurrentMainWorkspaceToolExecutionContext(grant)
      return { status: 'completed' }
    })
    let samples = 0
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream() {
        if (++samples === 1) {
          const args = { name: 'configure_agent', arguments_json: '{"target":"profile","action":"list"}' }
          yield { type: 'tool_call', call: { id: 'profile', name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', delta: 'Done.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    }
    try {
      const result = await dispatchReviewerTurn({ sessionId, messageId: 'reviewer-management-user', displayContent: 'List agent profiles.' })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      expect(deferred).toHaveBeenCalledOnce()
      expect(owner.execute).toHaveBeenCalledOnce()
      expect(current).toBe(true)
      expect(isCurrentMainWorkspaceToolExecutionContext(grant)).toBe(false)
      expect(harness.approvalEvidenceRevocationCount).toBe(0)
    } finally { release() }
  })

  it('binds the first and second durable reviewer users before sampling', async () => {
    const sessionId = 'session-core-reviewer-durable-user-tools'
    const workspaceRoot = createReviewerToolSession({
      sessionId,
      label: 'durable-user-tools',
      allowedTools: ['file_read', 'run_command', 'todo_write'],
    })
    fs.writeFileSync(path.join(workspaceRoot, 'notes.txt'), 'durable reviewer proof\n', 'utf8')
    const rawRequests: HarnessModelRequest[] = []
    const durableRowsAtSample: DbMessage[][] = []
    harness.rawHarnessModel = Object.freeze({
      capabilities: Object.freeze({ toolCalls: true, reasoning: false }),
      async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
        const sampleIndex = rawRequests.push(request) - 1
        durableRowsAtSample.push(getMessages(sessionId))
        if (sampleIndex % 2 === 0) {
          yield {
            type: 'tool_call',
            call: {
              id: `call-reviewer-${sampleIndex}`,
              name: 'read',
              arguments: { path: 'notes.txt' },
              argumentsJson: '{"path":"notes.txt"}',
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: `Reviewer turn ${sampleIndex} completed.` }
        yield { type: 'done', finishReason: 'stop' }
      },
    })

    await expect(dispatchReviewerTurn({
      sessionId,
      messageId: 'core-reviewer-first-user',
      displayContent: 'Read notes.txt for the first turn.',
    })).resolves.toMatchObject({ ok: true, completed: true })
    await expect(dispatchReviewerTurn({
      sessionId,
      messageId: 'core-reviewer-second-user',
      displayContent: 'Read notes.txt for the second turn.',
    })).resolves.toMatchObject({ ok: true, completed: true })

    expect(rawRequests).toHaveLength(4)
    for (const request of [rawRequests[0], rawRequests[2]]) {
      expect(request?.tools.map((tool) => tool.name)).toEqual([
        'read',
        'exec_command',
        'todo_write',
        'control_command',
        'skills_read',
        'read_tool_result',
        'access_tool_catalog',
        'run_tool_script',
      ])
      expect(request?.tools.find((tool) => tool.name === 'exec_command')?.description)
        .toContain('Host selects PowerShell 7+ (pwsh.exe) when available')
      expect(request?.tools.find((tool) => tool.name === 'exec_command')?.description)
        .toContain('PowerShell uses -NoProfile -Command when login is false')
    }
    expect(durableRowsAtSample[0]).toContainEqual(expect.objectContaining({
      id: 'core-reviewer-first-user',
      role: 'user',
      content: 'Read notes.txt for the first turn.',
    }))
    expect(durableRowsAtSample[2]).toContainEqual(expect.objectContaining({
      id: 'core-reviewer-second-user',
      role: 'user',
      content: 'Read notes.txt for the second turn.',
    }))

    const durableSnapshot = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    for (const messageId of ['core-reviewer-first-user', 'core-reviewer-second-user']) {
      const coreUser = durableSnapshot?.messages.find((message) => message.id === messageId)
      const projectedUser = getMessages(sessionId).find((message) => message.id === messageId)
      expect(coreUser?.role).toBe('user')
      expect(projectedUser?.timestamp).toBe(coreUser?.createdAt)
    }
  })

  it.each([false, true])('validates retained file attachments before reviewer tools (changed user text=%s)', async changedUserText => {
    const sessionId = `session-core-reviewer-file-attachments-${changedUserText}`
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'file-attachments')
    createSession({
      id: sessionId,
      title: 'Reviewer file attachments',
      createdAt: 1,
      updatedAt: 1,
      metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    selectReviewerWorkspacePermissionProfile(sessionId)
    if (changedUserText) harness.durableUserTextSuffix = '\nUnadmitted user direction.'
    const original = Buffer.from('用户上传的原件，保留内容。')
    const rawRequests: HarnessModelRequest[] = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        rawRequests.push(request)
        const readId = `${request.turnId}-read`
        const writeId = `${request.turnId}-write`
        const readResult = request.messages.find(message => message.toolResult?.callId === readId)
        const writeResult = request.messages.find(message => message.toolResult?.callId === writeId)
        if (!readResult) {
          const user = [...request.messages].reverse().find(message => message.role === 'user')!
          const text = user.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('')
          const attachmentPath = text.match(/hongbaoshu:\/\/attachment\/attachment%3A[a-f0-9]{64}/u)?.[0]
          expect(attachmentPath).toBeTruthy()
          const args = { path: attachmentPath!, format: 'bytes' }
          yield { type: 'tool_call', call: { id: readId, name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
        } else if (!writeResult) {
          expect(readResult.toolResult?.status, JSON.stringify(readResult.content)).toBe('completed')
          expect(JSON.stringify(readResult.content)).toContain(original.toString('base64'))
          const args = { path: `${request.turnId.replaceAll(':', '-')}.txt`, content: original.toString('utf8') }
          yield { type: 'tool_call', call: { id: writeId, name: 'write', arguments: args, argumentsJson: JSON.stringify(args) } }
        } else {
          expect(writeResult.toolResult?.status, JSON.stringify(writeResult.content)).toBe('completed')
          yield { type: 'text_delta', delta: '已读取附件并保存副本。' }
        }
        yield { type: 'done', finishReason: writeResult ? 'stop' : 'tool_calls' }
      },
    }
    for (const index of [1, 2]) {
      const normalized = normalizeRendererChatUserTurnDraft({
        version: 1,
        messageId: `${sessionId}-user-${index}`,
        displayContent: '读取附件并在工作区保存一份副本。',
        attachments: [{ type: 'file', name: `原件-${index}.txt`, mimeType: 'text/plain', content: original.toString('base64') }],
      })
      if (!normalized.ok) throw new Error(normalized.reasonCode)
      const admission = normalized.admission
      const result = await dispatchChatToSession({
        sessionId,
        content: admission.displayContent,
        rawUserContent: admission.displayContent,
        userMessageId: admission.messageId,
        rendererUserTurnClaim: 'new',
        userTurnAdmission: admission,
        backendType: 'native_agent',
        apiProvider: 'deepseek',
        model: 'deepseek-v4-flash',
        requestId: `request-${admission.messageId}`,
        emitResponses: false,
      })
      if (changedUserText) {
        expect(result).toMatchObject({ ok: false, errorMessage: 'hbs_permission_turn_durable_user_mismatch' })
        expect(rawRequests).toHaveLength(0)
        return
      }
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      const row = getMessages(sessionId).find(message => message.id === admission.messageId)!
      expect(row.content).toBe(admission.displayContent)
      expect(JSON.parse(row.attachments!)).toEqual(admission.attachments)
    }
    expect(rawRequests).toHaveLength(6)
    for (const request of [rawRequests[0]!, rawRequests[3]!]) {
      expect(fs.readFileSync(path.join(workspaceRoot, `${request.turnId.replaceAll(':', '-')}.txt`), 'utf8')).toBe(original.toString('utf8'))
    }
    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
  })

  it('projects the complete default built-in profile before delayed reviewer binding', async () => {
    const sessionId = 'session-core-reviewer-default-profile-tools'
    harness.completeBuiltinCapabilitySurface = true
    createReviewerToolSession({
      sessionId,
      label: 'default-profile-tools',
      allowedTools: DEFAULT_PROFILE_TOOL_NAMES,
    })
    const rawRequests: HarnessModelRequest[] = []
    const durableRowsAtSample: DbMessage[][] = []
    harness.rawHarnessModel = Object.freeze({
      capabilities: Object.freeze({ toolCalls: true, reasoning: false }),
      async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
        rawRequests.push(request)
        durableRowsAtSample.push(getMessages(sessionId))
        yield { type: 'text_delta', delta: 'Default tools are ready.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    })

    await expect(dispatchReviewerTurn({
      sessionId,
      messageId: 'core-reviewer-default-profile-user',
      displayContent: 'Confirm the default tool surface.',
    })).resolves.toMatchObject({ ok: true, completed: true })

    expect(DEFAULT_PROFILE_TOOL_NAMES).not.toContain('file_rename')
    expect(rawRequests).toHaveLength(1)
    expect(rawRequests[0]?.tools.map((tool) => tool.name)).toEqual([
      'read',
      'write',
      'edit',
      'glob',
      'grep',
      'web_fetch',
      'exec_command',
      'ask_user_question',
      'todo_write',
      'control_command',
      'skills_read',
      'read_tool_result',
      'access_tool_catalog',
      'run_tool_script',
    ])
    expect(durableRowsAtSample[0]).toContainEqual(expect.objectContaining({
      id: 'core-reviewer-default-profile-user',
      role: 'user',
      content: 'Confirm the default tool surface.',
    }))
    expect(harness.approvalReviewCaptureInvocationCount).toBeGreaterThanOrEqual(2)

    const projectedAssistant = getMessages(sessionId).find((message) => (
      message.role === 'assistant'
    ))
    expect(projectedAssistant?.content).toBe('Default tools are ready.')
    expect(projectedAssistant?.metadata ?? '').not.toContain('hbs_core_tool_surface')
    expect(projectedAssistant?.metadata ?? '').not.toContain('model_only')

    const durableSnapshot = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    const coreAssistant = durableSnapshot?.messages.find((message) => (
      message.role === 'assistant'
    ))
    expect(coreAssistant?.content).toEqual([
      { type: 'text', text: 'Default tools are ready.' },
    ])
    expect(JSON.stringify(coreAssistant?.metadata ?? {})).not.toContain('hbs_core_tool_surface')
    expect(JSON.stringify(coreAssistant?.metadata ?? {})).not.toContain('model_only')
  })

  it('fails before sampling when the durable DB reviewer binding cannot be recaptured', async () => {
    const sessionId = 'session-core-reviewer-durable-binding-mismatch'
    createReviewerToolSession({
      sessionId,
      label: 'binding-mismatch',
      allowedTools: ['file_read', 'todo_write'],
    })
    harness.approvalReviewCaptureFailuresRemaining = 1
    const rawSample = installStopOnlyModel()

    await expect(dispatchReviewerTurn({
      sessionId,
      messageId: 'core-reviewer-binding-mismatch-user',
      displayContent: 'This exact durable user must be bound.',
    })).resolves.toMatchObject({ ok: false })

    expect(rawSample).not.toHaveBeenCalled()
    expect(harness.approvalReviewCaptureFailuresRemaining).toBe(0)
    expect(getMessages(sessionId)).toContainEqual(expect.objectContaining({
      id: 'core-reviewer-binding-mismatch-user',
      role: 'user',
      content: 'This exact durable user must be bound.',
    }))
  })

  it('revokes captured review evidence if permission resolution throws before workspace issuance', async () => {
    const sessionId = 'session-core-reviewer-resolution-failure'
    createReviewerToolSession({ sessionId, label: 'resolution-failure', allowedTools: ['file_read', 'todo_write'] })
    const rawSample = installStopOnlyModel()
    const resolve = chatPermissions.createMainChatTurnPermissionState
    const failure = new Error('permission resolution failed')
    const spy = vi.spyOn(chatPermissions, 'createMainChatTurnPermissionState').mockImplementation(input => {
      if (input.approvalReviewTurnBinding) throw failure
      return resolve(input)
    })
    try {
      await expect(dispatchReviewerTurn({
        sessionId,
        messageId: 'core-reviewer-resolution-failure-user',
        displayContent: 'Read the file after resolving this turn.',
      })).resolves.toMatchObject({ ok: false })
      expect(spy.mock.results.some(result => result.type === 'throw' && result.value === failure)).toBe(true)
      expect(harness.approvalEvidenceRevocationCount).toBe(1)
      expect(rawSample).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('does not capture late authority after the session generation is revoked', async () => {
    const sessionId = 'session-core-reviewer-generation-revoked'
    createReviewerToolSession({
      sessionId,
      label: 'generation-revoked',
      allowedTools: ['file_read', 'todo_write'],
    })
    let contextsReleasedBeforeRevocation = 0
    harness.beforeDeferredAuthorityResolution = ({ sessionId: deferredSessionId }) => {
      // Startup context reads can finish before the durable tool binding exists.
      contextsReleasedBeforeRevocation = harness.workspaceExecutionContextReleaseCount
      revokeMainSessionRuntimeAuthority(deferredSessionId, 'chat_generation_stopped')
    }
    const rawSample = installStopOnlyModel()

    await expect(dispatchReviewerTurn({
      sessionId,
      messageId: 'core-reviewer-generation-revoked-user',
      displayContent: 'Do not capture authority after lifecycle revocation.',
    })).resolves.toMatchObject({ ok: false })

    expect(rawSample).not.toHaveBeenCalled()
    expect(harness.approvalReviewCaptureInvocationCount).toBe(1)
    expect(harness.approvalEvidenceRevocationCount).toBe(0)
    expect(harness.workspaceExecutionContextReleaseCount).toBe(contextsReleasedBeforeRevocation)
  })

  it('keeps explicit reviewer tool requests rejected instead of deferring', async () => {
    const sessionId = 'session-core-reviewer-explicit-tool-rejected'
    createReviewerToolSession({
      sessionId,
      label: 'explicit-tool',
      allowedTools: ['file_read'],
    })
    const rawSample = installStopOnlyModel()

    await expect(dispatchReviewerTurn({
      sessionId,
      messageId: 'core-reviewer-explicit-tool-user',
      displayContent: 'Read with an explicit caller surface.',
      allowedTools: ['file_read'],
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_core_tool_permission_profile_unavailable',
    })

    expect(rawSample).not.toHaveBeenCalled()
    expect(getMessages(sessionId)).toEqual([])
  })

  it('releases the immediate workspace grant when admission fails before streaming', async () => {
    const sessionId = 'session-immediate-binding-failure'
    createReviewerToolSession({
      sessionId, label: 'immediate-binding-failure', approvalReviewer: 'user', allowedTools: ['file_read', 'todo_write'],
    })
    harness.workspaceToolBindingFailuresRemaining = 1
    const rawSample = installStopOnlyModel()
    await expect(dispatchReviewerTurn({
      sessionId, messageId: 'immediate-binding-failure-user', displayContent: 'Stop during tool assembly.',
    })).resolves.toMatchObject({ ok: false })
    expect(rawSample).not.toHaveBeenCalled()
    expect(harness.failedBindingReleases).toBe(1)
  })

  it('revokes evidence and releases context when concrete binding issuance fails', async () => {
    const sessionId = 'session-core-reviewer-deferred-binding-failure'
    createReviewerToolSession({
      sessionId,
      label: 'deferred-binding-failure',
      allowedTools: ['file_read', 'todo_write'],
    })
    harness.workspaceToolBindingFailuresRemaining = 1
    const rawSample = installStopOnlyModel()

    await expect(dispatchReviewerTurn({
      sessionId,
      messageId: 'core-reviewer-deferred-binding-failure-user',
      displayContent: 'Fail after evidence capture but before sampling.',
    })).resolves.toMatchObject({ ok: false })

    expect(rawSample).not.toHaveBeenCalled()
    expect(harness.workspaceToolBindingFailuresRemaining).toBe(0)
    expect(harness.approvalEvidenceRevocationCount).toBe(1)
    expect(harness.failedBindingReleases).toBe(1)
  })

  it('does not bind user-mode retry turns to reviewer owners invalidated by mid-turn provider settings changes', async () => {
    const sessionId = 'session-core-user-retry-provider-change'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'user-retry-provider-change')
    const sampleFile = path.join(workspaceRoot, 'note.txt')
    fs.writeFileSync(sampleFile, 'still readable after settings save', 'utf8')
    createSession({
      id: sessionId,
      title: 'User mode retry survives provider setting change',
      createdAt: 1,
      updatedAt: 1,
      metadata: {
        preferredWorkspacePath: workspaceRoot,
        preferredProjectPath: workspaceRoot,
        localToolSession: true,
        localToolSessionVersion: 1,
        surface: 'core-user-retry',
        localToolRun: { surface: 'core-user-retry', allowedTools: ['file_read'] },
      },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    selectReviewerWorkspacePermissionProfile(sessionId, 'user', 'never')

    let sampleIndex = 0
    const toolResults: string[] = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        sampleIndex += 1
        if (sampleIndex === 1) {
          yield {
            type: 'done',
            nextAction: 'incomplete',
            outcome: { status: 'incomplete', reason: 'provider_activity_interrupted', message: 'rate limited', retryable: true },
          }
          return
        }
        if (sampleIndex === 2) {
          // Simulate saving a provider setting (e.g. toggling streaming mode) mid-turn.
          invalidateApprovalReviewerOwners(['deepseek'])
          yield {
            type: 'tool_call',
            call: {
              id: 'read-after-settings-save',
              name: 'read',
              arguments: { path: sampleFile },
              argumentsJson: JSON.stringify({ path: sampleFile }),
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        for (const msg of request.messages) {
          if (msg.role === 'tool') {
            toolResults.push(msg.content.map(p => p.type === 'text' ? p.text : '').join(''))
          }
        }
        yield { type: 'text_delta', delta: 'Read succeeded.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const first = await dispatchReviewerTurn({
      sessionId,
      messageId: 'user-retry-provider-change-msg',
      displayContent: 'Read note.txt even if provider settings change.',
    })
    expect(first).toMatchObject({ ok: false, completed: true })
    const incompleteAssistant = getMessages(sessionId).find(m => m.role === 'assistant')
    expect(incompleteAssistant).toBeDefined()

    const retried = await handleChatContinue({
      sessionId,
      continuationMessageId: incompleteAssistant!.id,
    })
    expect(retried, JSON.stringify(retried)).toMatchObject({ ok: true, completed: true })
    expect(harness.approvalReviewCaptureInvocationCount).toBe(0)
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]).toContain('still readable after settings save')
    expect(toolResults[0]).not.toContain('hbs_workspace_runtime_permission_changed')
  })
})
