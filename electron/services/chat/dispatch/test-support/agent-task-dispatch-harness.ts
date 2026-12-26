// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest'
import type {
  HarnessModel,
  HarnessModelEvent,
  HarnessModelRequest,
  JsonObject,
} from '@hongbaoshu/harness-core'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import type { RuntimeContextCompactionPolicy } from '@shared/runtime/runtimeContextPolicy'
import type { ResolvedHbsApprovalReviewTurnBinding } from '../../../tools/permissions/approval-review-turn-binding'

const fixture = vi.hoisted(() => ({
  root: '',
  workspaceRoot: '',
  workspaceTools: false,
  workflowEnabled: false,
  customWorkspaces: undefined as Array<{ id: string; name: string; path: string; branch: string }> | undefined,
  unavailableProvider: '',
  model: undefined as HarnessModel | undefined,
  samples: [] as HarnessModelRequest[],
  releases: 0,
  hostedSearch: false,
  subagents: undefined as unknown,
  personas: undefined as AgentProfile[] | undefined,
  agentDefaultsVersion: undefined as number | undefined,
  compaction: undefined as RuntimeContextCompactionPolicy | undefined,
  childCompaction: undefined as RuntimeContextCompactionPolicy | undefined,
  reviewBindings: [] as Array<{
    sessionId: string
    sourceId: string
    userId: string
    userTask: string
    binding: ResolvedHbsApprovalReviewTurnBinding
  }>,
}))
export { fixture }

vi.mock('../../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => fixture.root,
}))

vi.mock('../../../ai/provider-manager', () => ({
  ProviderManager: class {
    clearSession = vi.fn()
    configureForExecutionRoute = vi.fn()
    destroyAll = vi.fn()
    stop = vi.fn()
    getSessionContextHistoryOwnership = () => 'host_full'
    getSessionProviderName = () => (fixture.hostedSearch ? 'xai-responses' : 'openai-compatible-deepseek')
    hasSessionHarnessCoreModel = () => Boolean(fixture.model)
    hasSessionHarnessCoreToolModel = () => true
    getSessionHarnessCoreModelOwnerIdentity = () => 'native-agent-test-owner'
    getSessionState = () => null
    acquireHarnessCoreModelDispatchLease = () => ({
      ownerIdentity: 'native-agent-test-owner',
      model: fixture.model,
      release: () => { fixture.releases++ },
    })
    acquireHarnessCoreSessionModelLease = this.acquireHarnessCoreModelDispatchLease
    sendRoutedMessage = () => { throw new Error('legacy_agent_route_used') }
  },
}))

vi.mock('../../../config/config-store', async (original) => ({
  ...await original<typeof import('../../../config/config-store')>(),
  loadConfig: () => ({
    activeMode: 'api',
    providers: {
      deepseek: { baseUrl: 'https://api.deepseek.com', defaultModel: 'deepseek-v4-flash' },
      ...(fixture.hostedSearch ? { xai: { baseUrl: 'https://api.x.ai/v1', defaultModel: 'grok-4.6' } } : {}),
    },
    localSpace: { rootPath: path.join(fixture.root, 'space') },
    workspaces: fixture.customWorkspaces
      ?? (fixture.workspaceTools
        ? [{ id: 'native-tool-workspace', name: 'Native tool workspace', path: fixture.workspaceRoot, branch: '' }]
        : []),
    runtimeContextPolicy: fixture.compaction ? { compaction: fixture.compaction } : null,
    webSearchSettings: { activeProviderId: 'disabled', providerConfigs: [] },
    subagentProfiles: fixture.subagents,
    agentDefaultsVersion: fixture.agentDefaultsVersion,
    agentProfiles: fixture.personas ?? [
      {
        id: 'master',
        name: 'Test coordinator',
        kind: 'coordinator',
        role: 'coordinate',
        defaultForChat: true,
        active: true,
        channel: 'general',
        model: 'deepseek-v4-flash',
        apiProvider: 'deepseek',
        backendType: 'native_agent',
        systemPrompt: 'Use delegated tasks when useful.',
        tools: {
          '文件操作': false,
          '场景工具': false,
          '状态管理': false,
          file_read: fixture.workspaceTools,
          todo_write: fixture.workspaceTools,
          ...(fixture.hostedSearch ? { web_search: true } : {}),
          ...(fixture.workflowEnabled ? { start_workflow: true } : {}),
        },
        toolPresetRefs: [],
        skillRefs: [],
        mcpRefs: [],
        knowledgeRefs: [],
        promptModuleRefs: [],
      },
      ...['coder', 'reviewer'].map((id) => ({
        id,
        name: id,
        kind: id === 'reviewer' ? 'reviewer' : 'implementer',
        active: true,
        backendType: 'native_agent',
        apiProvider: 'anthropic',
        model: 'sonnet',
        systemPrompt: `PROFILE_INSTRUCTIONS_${id}`,
        tools: {
          '文件操作': fixture.workspaceTools,
          '场景工具': false,
          '状态管理': false,
          ...(fixture.workflowEnabled ? { start_workflow: true } : {}),
        },
        toolPresetRefs: [],
        skillRefs: [],
        mcpRefs: [],
        knowledgeRefs: [],
        promptModuleRefs: [],
        futureProfileField: { retained: true },
        ...(id === 'reviewer' && fixture.childCompaction
          ? { runtimeContextPolicy: { compaction: fixture.childCompaction } }
          : {}),
      })),
      {
        id: 'external-cli',
        name: 'Existing CLI profile',
        kind: 'implementer',
        active: true,
        backendType: 'claude_code',
        apiProvider: 'anthropic',
        model: 'sonnet',
      },
    ],
  }),
  loadRuntimeWebSearchProviderSettingsFromConfig: () => ({
    schemaVersion: '2026-06-15.runtime-web-search-provider-settings.v1',
    activeProviderId: 'disabled',
    providerConfigs: [],
  }),
}))

vi.mock('../../../routing/api-provider-config', async (original) => ({
  ...await original<typeof import('../../../routing/api-provider-config')>(),
  resolveApiProviderConfig: (provider: string, model: string) => (
    provider === fixture.unavailableProvider
      ? null
      : {
          provider,
          apiKey: 'test-key',
          baseUrl: fixture.hostedSearch ? 'https://api.x.ai/v1' : 'https://api.deepseek.com',
          model,
          maxTokens: 4096,
        }
  ),
}))

vi.mock('../../../tools/permissions/approval-review-turn-binding', async (original) => {
  const impl = await original<typeof import('../../../tools/permissions/approval-review-turn-binding')>()
  return {
    ...impl,
    captureHbsApprovalReviewTurnBinding: (
      input: Parameters<typeof impl.captureHbsApprovalReviewTurnBinding>[0],
    ) => {
      const binding = impl.captureHbsApprovalReviewTurnBinding(input)
      const claims = binding
        && impl.resolveHbsApprovalReviewTurnBinding(binding, {
          sessionId: String(input.sessionId),
          turnId: String(input.turnId),
        })
      if (claims) {
        fixture.reviewBindings.push({
          sessionId: claims.sessionId,
          sourceId: claims.reviewBoundarySource.messageId,
          userId: claims.authorizationContext.authorizationAnchor.userMessageId,
          userTask: claims.authorizationContext.authorizationAnchor.currentUserTask,
          binding: claims,
        })
      }
      return binding
    },
  }
})

vi.mock('../../../providers/capabilities/main-context-capability-resolution', () => ({
  resolveMainDispatchContextWindowCapability: () => ({
    status: 'known',
    tokens: 128000,
    source: 'maintained_catalog',
    identity: {
      provider: 'openai-compatible-deepseek',
      backendType: 'native_agent',
      productRoute: 'direct_model',
      endpointFingerprint: 'ep_0123456789abcdef',
      model: 'deepseek-v4-flash',
      modelVersion: 'deepseek-v4-flash',
    },
  }),
}))

import { loadConfig } from '../../../config/config-store'
import { createDirectApiHostToolRuntimeHost } from '../../../harness/runtime-control/direct-api-host-tool-runtime-host'
import {
  initializeRuntimeDurableExecutionControlPlane,
  shutdownRuntimeDurableExecutionControlPlane,
} from '../../../harness/runtime-control/runtime-durable-execution-control-plane'
import { installRuntimeLocaleGuardHostPorts } from '../../../harness/runtime-control/runtime-locale-guard'
import { closeDatabase, getDb } from '../../../persistence/database/app-database'
import { completeMainStartupHistoryRecovery } from '../../../persistence/startup-history-recovery-lifecycle'
import { createAnthropicHarnessModelRequest } from '../../../providers/anthropic/anthropic-harness-model'
import { installDirectApiHostToolRuntimePort } from '../../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { projectHarnessModelRequestToOpenAICompatible } from '../../../providers/openai-compatible/openai-compatible-harness-model'
import { createResponsesHarnessModelRequest } from '../../../providers/openai-responses/harness-model'
import { issueHbsProfileSelectionConfirmation } from '../../../tools/permissions/profile-selection-confirmation'
import {
  commitConfirmedSessionPermissionProfileChange,
  prepareSessionPermissionProfileChange,
} from '../../../tools/permissions/session-permission-profile-state'
import {
  describeHbsTrustedPermissionProfile,
  loadHbsTrustedPermissionProfileCatalog,
} from '../../../tools/permissions/trusted-permission-profile-catalog'
import {
  getHbsTrustedPermissionProfileCatalogHostState,
  installHbsTrustedPermissionProfileCatalog,
} from '../../../tools/permissions/trusted-permission-profile-catalog-host'
import { configureProviderNeutralCommandTaskHistoryRoot } from '../../../tools/runtime-command/provider-neutral-command-executor'
import { createMainOwnedWorkspaceFilesystemAuthorityPort } from '../../../workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../../workspace/files/workspace-filesystem-authority-port'
import { dispatchChatToSession, initializeChatRuntime, shutdownChatHandlers } from '../chat-runtime'
import { projectRendererChatSendParams } from '../chat-user-turn-admission'

export function codexRequest(request: HarnessModelRequest) {
  const config = { provider: 'openai-codex', model: 'gpt-5.5' }
  return createResponsesHarnessModelRequest(config, { ...request, modelId: config.model })
}

export const providerProjections = [
  {
    name: 'DeepSeek API',
    project: (request: HarnessModelRequest) =>
      projectHarnessModelRequestToOpenAICompatible(request, {
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
      }).tools.map((tool) => tool.function.name),
  },
  {
    name: 'Gemini API',
    project: (request: HarnessModelRequest) =>
      projectHarnessModelRequestToOpenAICompatible(
        { ...request, modelId: 'gemini-2.5-flash' },
        {
          provider: 'google',
          model: 'gemini-2.5-flash',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        },
      ).tools.map((tool) => tool.function.name),
  },
  {
    name: 'OpenAI Codex',
    project: (request: HarnessModelRequest) =>
      codexRequest(request).tools?.flatMap((tool) => (tool.type === 'function' ? [tool.name] : [])),
  },
  {
    name: 'xAI Responses',
    project: (request: HarnessModelRequest) =>
      createResponsesHarnessModelRequest(
        { provider: 'xai', model: 'grok-4.5' },
        { ...request, modelId: 'grok-4.5' },
      ).tools?.flatMap((tool) => (tool.type === 'function' ? [tool.name] : [])),
  },
  {
    name: 'Anthropic',
    project: (request: HarnessModelRequest) =>
      createAnthropicHarnessModelRequest(
        { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 4096 },
        { ...request, modelId: 'claude-sonnet-4-6' },
      ).tools?.flatMap((tool) => ('name' in tool ? [tool.name] : [])),
  },
]

export function text(request: HarnessModelRequest): string {
  return [...request.messages]
    .reverse()
    .find((message) => message.role === 'user')
    ?.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('') ?? ''
}

export function call(
  request: HarnessModelRequest,
  id: string,
  name: string,
  args: JsonObject,
): HarnessModelEvent {
  const directory = request.tools.find((tool) => tool.name === 'access_tool_catalog')
  if (!request.tools.some((tool) => tool.name === name) && directory?.description?.includes(`${name} (`)) {
    args = { name, arguments_json: JSON.stringify(args) }
    name = directory.name
  }
  return { type: 'tool_call', call: { id, name, arguments: args, argumentsJson: JSON.stringify(args) } }
}

export function results(request: HarnessModelRequest): Array<Record<string, unknown>> {
  return request.messages.flatMap((message) => {
    if (message.role !== 'tool' || !message.toolResult) return []
    const body = message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
    try {
      return [JSON.parse(body) as Record<string, unknown>]
    } catch {
      return []
    }
  })
}

export async function send(
  sessionId: string,
  content: string,
  apiProvider = 'deepseek',
  model = 'deepseek-v4-flash',
  options?: { requestId?: string; messageId?: string; omitThinkingTier?: boolean },
) {
  const projected = projectRendererChatSendParams({
    sessionId,
    requestId: options?.requestId ?? `request-${sessionId}`,
    backendType: 'native_agent',
    apiProvider,
    model,
    ...(options?.omitThinkingTier ? {} : { thinkingTier: 'off' as const }),
    content,
    userTurn: {
      version: 1,
      messageId: options?.messageId ?? `user-${sessionId}`,
      displayContent: content,
      attachments: [],
      quotes: [],
    },
  })
  if (!projected.ok) throw new Error('fixture_admission_invalid')
  return await dispatchChatToSession({ ...projected.params, emitResponses: false })
}

export function grantWorkspacePermissionProfile(
  sessionId: string,
  approvalReviewer: 'user' | 'reviewer',
  confirmationId = `confirm-${sessionId}`,
): void {
  const catalog = getHbsTrustedPermissionProfileCatalogHostState()
  if (catalog.status !== 'ready') throw new Error('test_catalog_missing')
  const profile = describeHbsTrustedPermissionProfile(catalog.snapshot, ':workspace')!
  const prepared = prepareSessionPermissionProfileChange({
    sessionId,
    profileId: ':workspace',
    approvalPolicy: 'on-request',
    approvalReviewer,
    expectedRevision: 0,
    expectedCatalogDigest: catalog.snapshot.catalogDigest,
    expectedProfileDigest: profile.profileDigest,
    catalogSnapshot: catalog.snapshot,
  })
  if (prepared.status !== 'prepared') throw new Error(`test_permission_${prepared.status}`)
  const confirmation = issueHbsProfileSelectionConfirmation({
    intent: prepared.intent,
    parentWindow: Object.freeze({}),
    webContents: Object.freeze({}),
    mainFrame: Object.freeze({}),
    confirmationId,
    confirmedAt: new Date(),
  })!
  expect(commitConfirmedSessionPermissionProfileChange(confirmation, { catalogSnapshot: catalog.snapshot }).status).toBe('updated')
}

export function makeTreeDeletableAndRemove(targetPath: string): void {
  if (!fs.existsSync(targetPath)) return
  const makeWritableRecursive = (current: string) => {
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(current)
    } catch {
      return
    }
    if (stat.isSymbolicLink()) return
    if (stat.isDirectory()) {
      try { fs.chmodSync(current, 0o700) } catch { /* ignore */ }
      let entries: fs.Dirent[] = []
      try {
        entries = fs.readdirSync(current, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        makeWritableRecursive(path.join(current, entry.name))
      }
      return
    }
    try { fs.chmodSync(current, 0o600) } catch { /* ignore */ }
  }
  makeWritableRecursive(targetPath)
  fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

export function installAgentTaskDispatchHarnessLifecycle(prefix = 'dispatch-'): void {
  let releaseWorkspaceFilesystemAuthorityPort: (() => void) | undefined
  // Git adds both a worktree admin directory and a generated branch name.
  const ownedRoot = path.resolve('.tmp/test-artifacts/agents')

  beforeAll(async () => {
    fs.mkdirSync(ownedRoot, { recursive: true })
    fixture.root = fs.mkdtempSync(path.join(ownedRoot, prefix))
    fixture.workspaceRoot = path.join(fixture.root, 'workspace')
    fs.mkdirSync(fixture.workspaceRoot)
    configureProviderNeutralCommandTaskHistoryRoot(path.join(fixture.root, 'command-history'))
    const securityRoot = path.join(fixture.root, 'security')
    fs.mkdirSync(securityRoot)
    const catalog = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot,
      catalogPath: path.join(securityRoot, 'permission-profiles.json'),
      workspaceRoots: [fixture.root],
    })
    if (catalog.status !== 'ready') throw new Error(catalog.reasonCode)
    installHbsTrustedPermissionProfileCatalog(catalog)
    releaseWorkspaceFilesystemAuthorityPort = installWorkspaceFilesystemAuthorityPort(
      createMainOwnedWorkspaceFilesystemAuthorityPort({
        loadWorkspaces: () => loadConfig().workspaces ?? [],
      }),
    )
    installRuntimeLocaleGuardHostPorts()
    installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
    getDb()
    completeMainStartupHistoryRecovery()
    await initializeRuntimeDurableExecutionControlPlane({
      ledger: {
        appendRuntimeDurableExecutionRecord: () => ({
          accepted: [{}],
          duplicates: [],
          denied: [],
          skipped: [],
        }),
      },
    })
    initializeChatRuntime(() => null)
  })

  afterAll(async () => {
    await shutdownChatHandlers()
    shutdownRuntimeDurableExecutionControlPlane()
    await closeDatabase()
    releaseWorkspaceFilesystemAuthorityPort?.()
    releaseWorkspaceFilesystemAuthorityPort = undefined
    if (path.dirname(fixture.root) === ownedRoot) makeTreeDeletableAndRemove(fixture.root)
  })

  afterEach(() => {
    fixture.workspaceTools = false
    fixture.workflowEnabled = false
    fixture.customWorkspaces = undefined
    fixture.reviewBindings = []
    fixture.unavailableProvider = ''
    fixture.hostedSearch = false
    fixture.subagents = undefined
    fixture.personas = undefined
    fixture.agentDefaultsVersion = undefined
    fixture.compaction = undefined
    fixture.childCompaction = undefined
    fixture.samples = []
  })
}
