// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, vi } from 'vitest'
import type {
  HarnessMessage,
  HarnessModel,
  HarnessModelEvent,
  HarnessModelRequest,
  JsonObject,
} from '@hongbaoshu/harness-core'

import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { OrchestratorSettings } from '@shared/agents/orchestratorSettings'
import type { ChatChunk, DirectModelChatParams } from '../../../ai/types'
import type { ResolvedHbsApprovalReviewTurnBinding } from '../../../tools/permissions/approval-review-turn-binding'

export const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

export function imageAttachment(name: string): string {
  return JSON.stringify([{
    type: 'image',
    name,
    mimeType: 'image/png',
    content: ONE_PIXEL_PNG_BASE64,
  }])
}

export function createChunkBackedRawHarnessModel(
  send: (params: DirectModelChatParams) => AsyncIterable<ChatChunk>,
  toolCalls = false,
): HarnessModel {
  return Object.freeze({
    capabilities: Object.freeze({ toolCalls, reasoning: false }),
    async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
      const systemParts = request.systemPrompt ? [request.systemPrompt] : []
      const messages = request.messages.flatMap((message) => {
        if (message.role === 'tool' || message.toolCalls?.length || message.toolResult) return []
        const content = message.content
          .filter((part) => part.type === 'text')
          .map((part) => (part.type === 'text' ? part.text : ''))
          .join('')
        if (message.role === 'system') {
          if (content) systemParts.push(content)
          return []
        }
        const images = message.content.flatMap((part) => (
          part.type === 'image' && part.source.type === 'base64'
            ? [{
                type: 'image' as const,
                mediaType: part.source.mediaType,
                data: part.source.data,
                detail: part.detail ?? ('auto' as const),
                ...(part.name === undefined ? {} : { name: part.name }),
              }]
            : []
        ))
        return [{
          role: message.role,
          content,
          ...(images.length === 0 ? {} : { images }),
        }]
      })
      const source = send({
        messages,
        sessionId: request.sessionId,
        model: request.modelId,
        systemPrompt: systemParts.filter(Boolean).join('\n\n') || undefined,
        signal: request.signal,
        hostExecutionRoute: {
          kind: 'direct_model',
          backendType: 'native_agent',
          providerId: 'test-provider',
          ...(request.modelId ? { modelId: request.modelId } : {}),
          authOwner: 'host',
        },
        allowedTools: [],
        capabilityEntries: [],
        mcpServerAssets: [],
      } as DirectModelChatParams)
      for await (const chunk of source) {
        if (chunk.type === 'text') {
          yield { type: 'text_delta', delta: chunk.content }
        } else if (chunk.type === 'thinking') {
          yield { type: 'reasoning_delta', delta: chunk.content }
        } else if (chunk.type === 'metadata') {
          yield {
            type: 'metadata',
            metadata: {
              kind: 'hbs_provider_metadata',
              value: chunk.meta as unknown as JsonObject,
            },
          }
          const usage = chunk.meta.providerUsage
          if (usage) {
            yield {
              type: 'usage',
              usage: {
                ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
                ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
                ...(usage.cacheReadInputTokens === undefined ? {} : { cachedInputTokens: usage.cacheReadInputTokens }),
                ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
              },
            }
          }
        } else if (chunk.type === 'error') {
          yield {
            type: 'error',
            ...(chunk.code ? { code: chunk.code } : {}),
            message: chunk.content,
            retryable: chunk.recoveryPolicy?.retryable === true,
          }
          return
        } else if (chunk.type === 'done') {
          yield {
            type: 'done',
            ...(chunk.finishReason === undefined ? {} : { finishReason: chunk.finishReason }),
          }
          return
        }
      }
    },
  })
}

const harness = vi.hoisted(() => ({
  storageRoot: '',
  providerName: 'deepseek',
  requestedModel: undefined as string | undefined,
  hostSearchEnabled: false,
  imageChannelEnabled: false,
  speechEndpoint: undefined as string | undefined,
  discoveryMode: undefined as string | undefined,
  capabilityRules: undefined as import('@shared/workspace/capabilityPolicy').CapabilityRule[] | undefined,
  workspaceCollections: undefined as import('@shared/workspace/workspaceCollections').WorkspaceCollectionsSnapshot | undefined,
  xaiApiKey: 'test-key',
  anthropicEndpoint: 'https://api.anthropic.com',
  anthropicVisionOverride: false,
  contextWindowTokens: 128_000,
  autoCompactTriggerTokens: undefined as number | undefined,
  providerAcquireHarnessCoreModelDispatchLease: vi.fn(),
  providerReleaseHarnessCoreModelDispatchLease: vi.fn(),
  providerAcquireHarnessCoreSessionModelLease: vi.fn(),
  providerReleaseHarnessCoreSessionModelLease: vi.fn(),
  providerSendHarnessCoreModelMessage: vi.fn(),
  providerSendRoutedMessage: vi.fn(),
  providerStop: vi.fn(),
  providerDestroyAll: vi.fn(),
  reviewerDestroyAll: vi.fn(),
  coreHistoryProjectionFailuresRemaining: 0,
  coreTerminalMetadataFailure: undefined as 'throw' | 'invalid' | undefined,
  coreBoundAssistantMessageId: undefined as string | undefined,
  rawHarnessModel: null as HarnessModel | null,
  backgroundDispatchResults: [] as unknown[],
  workspaceToolBindingFailuresRemaining: 0,
  workspaceAuthorityPathResolutionCount: 0,
  workspaceAuthorityWriteCount: 0,
  workspaceAssetReadFailure: false,
  projectMemoryPreferences: {} as Record<string, { enabled: boolean }>,
  agentProfiles: undefined as Array<Record<string, unknown>> | undefined,
  orchestratorSettings: undefined as OrchestratorSettings | undefined,
  reviewerBindings: [] as Array<{ messageId: string; binding: ResolvedHbsApprovalReviewTurnBinding }>,
  workspaces: [] as Array<{
    id: string
    name: string
    path: string
    branch: string
    sessionId?: string
  }>,
}))
export { harness }

vi.mock('../../../tools/programmatic/programmatic-runtime', () => ({ runProgrammaticCode: vi.fn() }))

vi.mock('../../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => harness.storageRoot,
}))

vi.mock('../chat-background-command-resume', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../chat-background-command-resume')>()
  return {
    ...actual,
    createChatBackgroundCommandResumeController: (
      options: Parameters<typeof actual.createChatBackgroundCommandResumeController>[0],
    ) => actual.createChatBackgroundCommandResumeController({
      ...options,
      dispatch: async (request) => {
        const result = await options.dispatch(request)
        harness.backgroundDispatchResults.push(result)
        return result
      },
    }),
  }
})

vi.mock('../../../workspace/assets/workspace-asset-scan-authority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../workspace/assets/workspace-asset-scan-authority')>()
  return {
    ...actual,
    createMainOwnedWorkspaceAssetScanLease: (
      ...args: Parameters<typeof actual.createMainOwnedWorkspaceAssetScanLease>
    ) => {
      if (harness.workspaceAssetReadFailure) throw new Error('workspace_asset_read_unavailable_for_test')
      return actual.createMainOwnedWorkspaceAssetScanLease(...args)
    },
  }
})

vi.mock('../../../harness/chat/durable-hbs-harness-core-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../harness/chat/durable-hbs-harness-core-runtime')>()
  return {
    ...actual,
    bindDurableHbsHarnessCoreRuntime: (
      input: Parameters<typeof actual.bindDurableHbsHarnessCoreRuntime>[0],
    ) => {
      harness.coreBoundAssistantMessageId = input.assistantMessageId
      const failure = harness.coreTerminalMetadataFailure
      return actual.bindDurableHbsHarnessCoreRuntime(failure === undefined ? input : {
        ...input,
        resolveTerminalAssistantMetadata: () => {
          if (failure === 'throw') throw new Error('terminal metadata unavailable')
          return { diagnostic: Number.NaN }
        },
      })
    },
  }
})

vi.mock('../../../tools/permissions/approval-review-turn-binding', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/permissions/approval-review-turn-binding')>()
  return {
    ...actual,
    captureHbsApprovalReviewTurnBinding: (
      input: Parameters<typeof actual.captureHbsApprovalReviewTurnBinding>[0],
    ) => {
      const token = actual.captureHbsApprovalReviewTurnBinding(input)
      const binding = token
        ? actual.resolveHbsApprovalReviewTurnBinding(token, {
            sessionId: String(input.sessionId),
            turnId: String(input.turnId),
          })
        : null
      if (binding) harness.reviewerBindings.push({ messageId: input.source.messageId, binding })
      return token
    },
  }
})

vi.mock('../../../ai/provider-manager', () => ({
  ProviderManager: class {
    constructor(options?: { approvalReviewerProviderTransportPolicy?: unknown }) {
      if (options?.approvalReviewerProviderTransportPolicy) this.destroyAll = harness.reviewerDestroyAll
    }
    clearSession = vi.fn()
    configureForExecutionRoute = vi.fn()
    destroyAll = harness.providerDestroyAll
    getSessionContextHistoryOwnership = vi.fn(() => 'host_full')
    getSessionProviderName = vi.fn(() => harness.providerName)
    hasSessionHarnessCoreModel = vi.fn(() => Boolean(harness.rawHarnessModel))
    supportsSessionFinalOutputSchema = () => harness.rawHarnessModel?.capabilities?.finalOutputJsonSchema === true
    hasSessionHarnessCoreToolModel = vi.fn(() => harness.rawHarnessModel?.capabilities?.toolCalls === true)
    getSessionHarnessCoreModelOwnerIdentity = vi.fn(() => `test-owner:${harness.providerName}:${harness.anthropicEndpoint}`)
    getSessionState = vi.fn(() => null)
    acquireHarnessCoreModelDispatchLease = harness.providerAcquireHarnessCoreModelDispatchLease
    acquireHarnessCoreSessionModelLease = harness.providerAcquireHarnessCoreSessionModelLease
    sendRoutedMessage = harness.providerSendRoutedMessage
    stop = harness.providerStop
  },
}))

vi.mock('../../../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../config/config-store')>(),
  loadConfig: vi.fn(() => ({
    activeMode: 'api',
    pluginDiscovery: { mode: harness.discoveryMode },
    capabilityRules: harness.capabilityRules,
    workspaceCollections: harness.workspaceCollections,
    ...(harness.speechEndpoint && { voiceSettings: { speechToText: { execution: 'api_local', channelId: 'api_local', openaiModel: 'local' } } }),
    providers: {
      ...(harness.speechEndpoint && { api_local: { baseUrl: harness.speechEndpoint } }),
      ...(harness.imageChannelEnabled ? { openai: { baseUrl: 'https://api.openai.com/v1', apiKey: 'fixture-image-key' } } : {}),
      deepseek: {
        apiKey: 'fixture-deepseek-key',
        baseUrl: 'https://api.deepseek.com',
        defaultModel: 'deepseek-v4-flash',
      },
      'openai-codex': {
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        defaultModel: 'gpt-5.6',
      },
    },
    runtimeContextPolicy: null,
    webSearchSettings: { activeProviderId: 'disabled', providerConfigs: [] },
    workspaces: harness.workspaces,
    projectMemoryPreferences: harness.projectMemoryPreferences,
    agentProfiles: harness.agentProfiles,
    ...(harness.orchestratorSettings ? { orchestratorSettings: harness.orchestratorSettings } : {}),
  })),
  loadRuntimeWebSearchProviderSettingsFromConfig: vi.fn(() => ({
    activeProviderId: harness.hostSearchEnabled ? 'brave' : 'disabled',
    providerConfigs: harness.hostSearchEnabled
      ? [{ providerId: 'brave', status: 'enabled', apiKeyRef: 'secret:web-search:brave:main-key' }]
      : [],
  })),
}))

vi.mock('../../providers/api-provider-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../providers/api-provider-config')>(),
  resolveApiProviderConfig: vi.fn((_provider?: string, requestedModel?: string) => {
    if (harness.providerName === 'google-generate-content') {
      return {
        provider: 'google',
        apiKey: 'test-key',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: requestedModel ?? harness.requestedModel ?? 'gemini-3-pro-preview',
        maxTokens: 4096,
      }
    }
    if (harness.providerName === 'xai-responses') {
      return { provider: 'xai', apiKey: harness.xaiApiKey, baseUrl: 'https://api.x.ai/v1', model: 'grok-4.6', maxTokens: 4_096 }
    }
    if (harness.providerName === 'anthropic-messages') {
      return {
        provider: 'anthropic',
        apiKey: 'test-key',
        baseUrl: harness.anthropicEndpoint,
        model: 'claude-sonnet-4-5',
        maxTokens: 4_096,
        ...(harness.anthropicVisionOverride
          ? { visionCapabilityOverride: 'supported' as const, visionMediaTypesOverride: ['image/png'] as const }
          : {}),
      }
    }
    if (harness.providerName === 'openai-codex-oauth') {
      return {
        provider: 'openai-codex',
        authToken: 'test-only-subscription-token',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        model: requestedModel ?? harness.requestedModel ?? 'gpt-5.6',
        maxTokens: 4_096,
      }
    }
    if (harness.providerName === 'openai-responses' || harness.providerName === 'openai-compatible-openai') {
      return {
        provider: 'openai',
        apiKey: 'test-key',
        model: harness.requestedModel ?? 'gpt-5.6',
        maxTokens: 4096,
        baseUrl: harness.providerName === 'openai-responses' ? 'https://api.openai.com/v1' : 'https://compatible.example/v1',
      }
    }
    return {
      provider: 'deepseek',
      apiKey: 'test-key',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-v4-flash',
      maxTokens: 4_096,
    }
  }),
}))

vi.mock('../../../harness/chat/hbs-harness-workspace-runtime-tools', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../harness/chat/hbs-harness-workspace-runtime-tools')>()
  return {
    ...original,
    createHbsHarnessWorkspaceRuntimeToolBinding: (
      ...args: Parameters<typeof original.createHbsHarnessWorkspaceRuntimeToolBinding>
    ) => {
      if (harness.workspaceToolBindingFailuresRemaining > 0) {
        harness.workspaceToolBindingFailuresRemaining -= 1
        throw new Error('synthetic Host tool binding issuance failure')
      }
      return original.createHbsHarnessWorkspaceRuntimeToolBinding(...args)
    },
  }
})

vi.mock('../../../persistence/database/hbs-harness-core-session-history-read', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../persistence/database/hbs-harness-core-session-history-read')>()
  return {
    ...original,
    readHbsHarnessCoreSessionHistory: (
      ...args: Parameters<typeof original.readHbsHarnessCoreSessionHistory>
    ) => {
      if (harness.coreHistoryProjectionFailuresRemaining > 0) {
        harness.coreHistoryProjectionFailuresRemaining -= 1
        throw new Error('synthetic Core admission history projection failure')
      }
      return original.readHbsHarnessCoreSessionHistory(...args)
    },
    readHbsHarnessCoreTurnHistoryCommit: (
      ...args: Parameters<typeof original.readHbsHarnessCoreTurnHistoryCommit>
    ) => {
      if (harness.coreHistoryProjectionFailuresRemaining > 0) {
        harness.coreHistoryProjectionFailuresRemaining -= 1
        throw new Error('synthetic Core admission history projection failure')
      }
      return original.readHbsHarnessCoreTurnHistoryCommit(...args)
    },
  }
})

vi.mock('../../../providers/capabilities/main-context-capability-resolution', () => ({
  resolveMainDispatchContextWindowCapability: vi.fn((input?: { modelId?: string }) => ({
    status: 'known',
    tokens: harness.contextWindowTokens,
    ...(harness.autoCompactTriggerTokens === undefined ? {} : { autoCompactTriggerTokens: harness.autoCompactTriggerTokens }),
    source: 'maintained_catalog',
    identity: {
      provider: harness.providerName,
      backendType: 'native_agent',
      productRoute: 'direct_model',
      endpointFingerprint: 'ep_0123456789abcdef',
      model: input?.modelId ?? harness.requestedModel ?? (harness.providerName === 'anthropic-messages'
        ? 'claude-sonnet-4-5'
        : harness.providerName === 'openai-codex-oauth'
          ? 'gpt-5.6'
          : 'deepseek-v4-flash'),
      modelVersion: input?.modelId ?? harness.requestedModel ?? (harness.providerName === 'anthropic-messages'
        ? 'claude-sonnet-4-5'
        : harness.providerName === 'openai-codex-oauth'
          ? 'gpt-5.6'
          : 'deepseek-v4-flash'),
    },
  })),
}))

import { runHeadlessLifecycle } from '../../../../headless/lifecycle'
import { createNativeUsageSummary, openNativeEventLog, writeNativeRunResult } from '../../../../headless/native-output'
import { createHeadlessChatTurns } from '../../../harness/host/headless-chat-turns'
import { createDirectApiHostToolRuntimeHost } from '../../../harness/runtime-control/direct-api-host-tool-runtime-host'
import {
  initializeRuntimeDurableExecutionControlPlane,
  shutdownRuntimeDurableExecutionControlPlane,
} from '../../../harness/runtime-control/runtime-durable-execution-control-plane'
import { getRuntimeEventLedgerStore } from '../../../harness/runtime-events/runtime-event-ledger-store'
import { clearAgentUsageInDatabase } from '../../../persistence/agent-usage-ledger'
import { closeDatabase, createSession, getDb } from '../../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../../persistence/database/hbs-harness-core-session-profile'
import * as coreStorage from '../../../persistence/database/hbs-harness-storage'
import { completeMainStartupHistoryRecovery } from '../../../persistence/startup-history-recovery-lifecycle'
import { installDirectApiHostToolRuntimePort } from '../../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { installNativeRuntimeObserver } from '../../../providers/diagnostics/native-runtime-observer'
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
import { initializeChatRuntime, shutdownChatHandlers } from '../chat-runtime'
import { normalizeRendererChatUserTurnDraft } from '../chat-user-turn-admission'

const testArtifactParent = path.resolve('.tmp/test-artifacts')

export function catalogCall(id: string, name: string, toolArgs: JsonObject): HarnessModelEvent {
  const args = { name, arguments_json: JSON.stringify(toolArgs) }
  return { type: 'tool_call', call: { id, name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } }
}

export function admittedUserTurn(input: Readonly<{
  messageId: string
  displayContent: string
  attachments?: readonly Readonly<{
    type: 'image' | 'file'
    name: string
    mimeType: string
    content: string
    source?: ChatAttachmentSource
  }>[]
}>) {
  const result = normalizeRendererChatUserTurnDraft({
    version: 1,
    messageId: input.messageId,
    displayContent: input.displayContent,
    ...(input.attachments ? { attachments: input.attachments } : {}),
  })
  if (!result.ok) throw new Error(result.reasonCode)
  return result.admission
}

export function createCoreProfileSession(id: string, title: string): void {
  createSession({
    id,
    title,
    createdAt: 1,
    updatedAt: 1,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
  })
}

export function completedHistoryTurns(messages: HarnessMessage[]) {
  return messages.filter((message) => message.role === 'assistant').map((assistant, index) => ({
    id: 'old-turn-' + index,
    status: 'completed' as const,
    inputMessageId: messages[index * 2]!.id,
    assistantMessageId: assistant.id,
    outputMessageIds: [assistant.id],
    startedAt: assistant.createdAt - 1,
    completedAt: assistant.createdAt,
  }))
}

export function registerCoreToolWorkspace(sessionId: string, label: string): string {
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

export async function runTestHeadlessTurn(sessionId: string, workdir: string) {
  const outputDir = fs.mkdtempSync(path.join(harness.storageRoot, 'headless-output-'))
  const outputTrajectoryPath = path.join(outputDir, 'run-result.json')
  const eventsPath = path.join(outputDir, 'native-events.jsonl')
  const eventLog = openNativeEventLog(eventsPath)
  const usage = createNativeUsageSummary()
  const provider = 'xai'
  const model = 'grok-4.6'
  const driver = createHeadlessChatTurns({ sessionId, apiProvider: provider, model, thinkingTier: 'high' })
  try {
    const outcome = await runHeadlessLifecycle({
      workdir,
      outputTrajectoryPath,
      stateDir: path.join(outputDir, 'state'),
      signalSource: null,
      readPrompt: () => 'Complete the task in this workspace.',
      createHost: async () => ({
        sessionId,
        ...driver,
        async stop() {},
        async close() {},
      }),
      captureWorkspaceEvidence: () => fs.readdirSync(workdir),
      installObserver: () => installNativeRuntimeObserver(sessionId, {
        record(observation) { usage.record(observation); eventLog.record(observation) },
        failed(error) { throw error },
      }),
      writeTrajectory: (_host, state) => writeNativeRunResult(outputTrajectoryPath, {
        provider,
        model,
        thinkingLevel: 'high',
        sessionId,
        ...state,
        session: getDb().transaction(() => coreStorage.loadHbsHarnessCoreSnapshotInDatabase(getDb(), sessionId))(),
        workspaceAfter: state.workspaceAfter ?? null,
      }, usage, null),
    })
    return { outcome, outputTrajectoryPath, eventsPath }
  } finally {
    eventLog.close()
  }
}

export function durableCoreWorkspaceToolMetadata(
  workspaceRoot: string,
  allowedTools: readonly string[],
  surface: string,
): Record<string, unknown> {
  return {
    preferredWorkspacePath: workspaceRoot,
    preferredProjectPath: workspaceRoot,
    localToolSession: true,
    localToolSessionVersion: 1,
    surface,
    localToolRun: { surface, allowedTools: [...allowedTools] },
  }
}

export function selectWorkspacePermissionProfile(
  sessionId: string,
  approvalReviewer: 'user' | 'reviewer' = 'user',
  profileId: ':workspace' | ':danger-full-access' = ':workspace',
  expectedRevision = 0,
): void {
  const catalogState = getHbsTrustedPermissionProfileCatalogHostState()
  if (catalogState.status !== 'ready') throw new Error(catalogState.unavailableReasonCode)
  const descriptor = describeHbsTrustedPermissionProfile(catalogState.snapshot, profileId)
  if (!descriptor) throw new Error('workspace_permission_profile_missing')
  const preparation = prepareSessionPermissionProfileChange({
    sessionId,
    profileId,
    approvalPolicy: profileId === ':danger-full-access' ? 'never' : 'on-request',
    approvalReviewer,
    expectedRevision,
    expectedCatalogDigest: catalogState.snapshot.catalogDigest,
    expectedProfileDigest: descriptor.profileDigest,
    catalogSnapshot: catalogState.snapshot,
  })
  if (preparation.status !== 'prepared') throw new Error(`workspace_permission_profile_${preparation.status}`)
  const confirmation = issueHbsProfileSelectionConfirmation({
    intent: preparation.intent,
    parentWindow: Object.freeze({ kind: 'test-window' }),
    webContents: Object.freeze({ kind: 'test-web-contents' }),
    mainFrame: Object.freeze({ kind: 'test-main-frame' }),
    confirmationId: `confirmation-${sessionId}-${expectedRevision}`,
    confirmedAt: new Date('2026-08-29T00:00:00.000Z'),
  })
  if (!confirmation) throw new Error('workspace_permission_confirmation_unavailable')
  const committed = commitConfirmedSessionPermissionProfileChange(confirmation, { catalogSnapshot: catalogState.snapshot })
  if (committed.status !== 'updated') throw new Error(committed.reasonCode)
}

export function installChatDispatchHarnessLifecycle(prefix = 'chat-dispatch-'): void {
  let releaseWorkspaceFilesystemAuthorityPort: (() => void) | undefined

  beforeAll(async () => {
    fs.mkdirSync(testArtifactParent, { recursive: true })
    harness.storageRoot = fs.mkdtempSync(path.join(testArtifactParent, prefix))
    const securityRoot = path.join(harness.storageRoot, 'permission-security')
    const loadedCatalog = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot,
      catalogPath: path.join(securityRoot, 'permission-profiles.json'),
      workspaceRoots: [harness.storageRoot],
    })
    if (loadedCatalog.status !== 'ready') throw new Error(loadedCatalog.reasonCode)
    installHbsTrustedPermissionProfileCatalog(loadedCatalog)
    const baseFilesystemAuthority = createMainOwnedWorkspaceFilesystemAuthorityPort({
      loadWorkspaces: () => harness.workspaces,
    })
    releaseWorkspaceFilesystemAuthorityPort = installWorkspaceFilesystemAuthorityPort({
      ...baseFilesystemAuthority,
      resolvePathWithinToolExecutionContext(context, requestedPath, mode) {
        harness.workspaceAuthorityPathResolutionCount += 1
        return baseFilesystemAuthority.resolvePathWithinToolExecutionContext(context, requestedPath, mode)
      },
      writeHostAuthorizedFileAsync(input) {
        harness.workspaceAuthorityWriteCount += 1
        return baseFilesystemAuthority.writeHostAuthorizedFileAsync(input)
      },
    })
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
    if (path.dirname(harness.storageRoot) === testArtifactParent) {
      await fs.promises.rm(harness.storageRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    }
    harness.storageRoot = ''
    harness.workspaces = []
  })

  beforeEach(() => {
    vi.clearAllMocks()
    completeMainStartupHistoryRecovery()
    clearAgentUsageInDatabase(getDb())
    initializeChatRuntime(() => null)
    harness.providerName = 'deepseek'
    harness.requestedModel = undefined
    harness.hostSearchEnabled = false
    harness.xaiApiKey = 'test-key'
    harness.anthropicEndpoint = 'https://api.anthropic.com'
    harness.anthropicVisionOverride = false
    harness.contextWindowTokens = 128_000
    harness.autoCompactTriggerTokens = undefined
    harness.coreHistoryProjectionFailuresRemaining = 0
    harness.coreTerminalMetadataFailure = undefined
    harness.coreBoundAssistantMessageId = undefined
    harness.rawHarnessModel = createChunkBackedRawHarnessModel(
      (params) => harness.providerSendHarnessCoreModelMessage(params),
      true,
    )
    harness.workspaceToolBindingFailuresRemaining = 0
    harness.backgroundDispatchResults = []
    harness.workspaceAuthorityPathResolutionCount = 0
    harness.workspaceAuthorityWriteCount = 0
    harness.workspaceAssetReadFailure = false
    harness.projectMemoryPreferences = {}
    harness.agentProfiles = undefined
    harness.orchestratorSettings = undefined
    harness.imageChannelEnabled = false
    harness.speechEndpoint = undefined
    harness.discoveryMode = undefined
    harness.capabilityRules = undefined
    harness.workspaceCollections = undefined
    harness.reviewerBindings = []
    harness.workspaces = []
    harness.providerAcquireHarnessCoreModelDispatchLease.mockImplementation(() => ({
      ownerIdentity: `test-owner:${harness.providerName}:${harness.anthropicEndpoint}`,
      ...(harness.rawHarnessModel ? { model: harness.rawHarnessModel } : {}),
      release: harness.providerReleaseHarnessCoreModelDispatchLease,
    }))
    harness.providerAcquireHarnessCoreSessionModelLease.mockImplementation(() => ({
      ownerIdentity: `test-owner:${harness.providerName}:${harness.anthropicEndpoint}`,
      ...(harness.rawHarnessModel ? { model: harness.rawHarnessModel } : {}),
      release: harness.providerReleaseHarnessCoreSessionModelLease,
    }))
    harness.providerSendHarnessCoreModelMessage.mockImplementation(() => (async function* () {
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    harness.providerSendRoutedMessage.mockImplementation(() => (async function* () {
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
  })
}
