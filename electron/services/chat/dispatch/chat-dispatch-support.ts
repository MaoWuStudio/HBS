// SPDX-License-Identifier: MPL-2.0
/** Pure chat-dispatch projection, compaction, and capability helpers. */
import { randomUUID } from 'node:crypto'
import type { HarnessTurnInput } from '@hongbaoshu/harness-core'
import type { ChatOrchestratorContinuation } from '../../harness/chat/hbs-harness-orchestrator-tools'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { resolveMainSessionExecutionDirectory, inheritMainSessionExecutionDirectory, isMainSessionExecutionDirectory } from '../../tools/permissions/session-execution-directory'

import type { McpServerAsset } from '@shared/assets/assetContracts'
import type { RendererChatContinueRequest, RendererChatResponseRouting } from '@shared/chat/chatTurnCommand'
import type { ConversationContextMetadata } from '@shared/chat/conversationContext'
import type { RuntimeCapabilityExecutionRequest, RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import {
  type RuntimeHarnessToolResult,
} from '@shared/runtime/runtimeHarnessToolResult'
import type { RuntimePromptSnapshot } from '@shared/runtime/runtimeTrace'
import type { ExternalAgentRuntimeConfig } from '@shared/providers/externalAgentRuntimeConfig'
import {
  normalizeProviderMessageMetadata,
  type ProviderContextAccountingMetadata,
  type ProviderDispatchRecordMetadata,
  type ProviderMessageMetadata
} from '@shared/providers/messageMetadata'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import type {
  RuntimeCapabilityDiagnosticOrderAnchor,
  RuntimeCapabilityExecutionLiveBridgePayload,
} from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'
import {
  buildRuntimeCapabilitySystemDiagnostic,
} from '@shared/runtime/capabilities/runtimeCapabilitySystemDiagnostic'
import {
  estimateProviderVisibleContext,
} from '@shared/runtime/context/providerVisibleContextAccounting'
import {
  providerUsageMatchesContextWindowIdentity,
  resolveProviderUsageAnchorTokens,
} from '@shared/runtime/context/providerVisibleContextAnchor'
import { resolveModelAwareRuntimeContextBudget } from '@shared/runtime/context/runtimeContextBudget'
import type { RuntimePromptMessage } from '@shared/runtime/context/runtimePromptTokenEstimate'
import { estimateModelJsonTokens, estimateModelSystemTokens, resolveTextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import {
  type RuntimeTurnCheckpointSnapshot
} from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import {
  type ReasoningRuntimeConfigPayload,
  type ReasoningTier,
} from '@shared/runtime/reasoningRuntime'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { resolveRuntimeCapabilitySchemaSignature } from '@shared/runtime/runtimeCapabilitySchemaSignature'
import {
  isRuntimeContextSourceActive,
  type RuntimeContextPolicy,
} from '@shared/runtime/runtimeContextPolicy'
import { sanitizeRuntimeCommandSurfaceCapabilityEntry } from '@shared/tools/runtimeCommandSurface'
import type { RuntimeToolSurfaceCompilerResult } from '@shared/tools/runtimeToolSurfaceCompiler'
import type { ToolExecutionPlan, ToolExecutionPlanIdentityInput } from '@shared/tools/toolExecutionPlan'
import type { BrowserWindow } from 'electron'
import { emitProtocolMessage } from '../../../main/protocol-message-emitter'
import { getCapabilityBroker } from '../../ai/capability-broker'
import {
  loadConfig
} from '../../config/config-store'
import { resolveSessionRuntimeAssembly } from '../../harness/agents/agent-runtime-assembly'
import { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import { HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES } from '../../harness/chat/hbs-harness-workspace-runtime-tool-contract'
import {
  type ChatDispatchSystemPromptMirrorSnapshot
} from '../../harness/chat/chat-dispatch-system-prompt-inventory'
import {
  buildSessionExecutionRouteMetadata
} from '../../harness/chat/chat-route-and-provider-state'
import {
  persistRuntimeTurnCheckpoint,
  recordRuntimeTurnCheckpointTombstone,
} from '../../harness/chat/runtime-turn-checkpoint-store'
import {
  type RuntimeLongTaskAuthorityEvidenceTurnSamplerEventInput
} from '../../harness/long-tasks/runtime-long-task-authority-evidence-turn-sampler'
import {
  bindRuntimeCapabilityExecutionToHost,
  runtimeCapabilityIdentityMatches,
} from '../../harness/runtime-control/runtime-capability-host-binding'
import {
  isRuntimeCapabilityExecutionAppendRenderable,
  isRuntimeCapabilityExecutionCarrierPublishable,
  recordRuntimeCapabilityExecution,
} from '../../harness/runtime-events/runtime-capability-execution-recorder'
import {
  shouldEmitRuntimeCapabilityExecutionBridge,
  shouldPersistRuntimeCapabilityExecution,
} from '../../harness/runtime-events/runtime-capability-trace-policy'
import { getRuntimeTraceSnapshotStore } from '../../harness/runtime-events/runtime-trace-snapshot-store'
import {
  getSessionMetadata,
  patchMainSessionMetadataFields
} from '../../persistence/database/app-database'
import { commitRuntimeCapabilitySystemDiagnostic } from '../../persistence/database/runtime-capability-system-diagnostic-commit'
import { projectRendererSessionHistoryCommit } from '../../persistence/session-history-commit-read-model'
import {
  getMainSessionRuntimeAuthorityGeneration
} from '../../persistence/session-runtime-authority-lifecycle'
import type { ProviderRequestProtocol } from '../../providers/protocol/provider-request-manifest'
import { runJsonVcrSync } from '../../providers/testing/provider-vcr-harness'
import {
  bindMainHbsRunCommandCapability,
} from '../../tools/permissions/run-command-capability'
import {
  resolveMainHbsWorkspaceBinding,
  revalidateMainHbsWorkspaceBinding,
  type HbsMainWorkspaceBinding,
} from '../../tools/permissions/main-workspace-binding'
import {
  bindMainProvisionedSessionWorktree,
  resolveCurrentMainProvisionedSessionWorktreeBinding,
  resolveMainHbsSessionWorkspaceBinding,
  resolveMainWorkspaceConfigurationId,
} from '../../tools/permissions/session-workspace-root-selection'
import { buildCommandExecutionDiagnosticSnapshotForCapabilityResult } from '../../tools/runtime-command/diagnostics/command-execution-diagnostic-snapshot'
import {
  type RuntimeTaskNotificationClaim
} from '../../tools/runtime-command/runtime-task-notification-queue'
import type { ChatCoreToolAuthorityAdmissionErrorCode } from './chat-core-tool-surface-authority'
import { deriveChatDispatchProviderCacheUsage } from './chat-dispatch-provider-cache-usage'
import {
  type ChatDispatchProviderPayloadFirstDiff,
  type ChatDispatchProviderPayloadManifest
} from './chat-dispatch-provider-payload-signature'
import type {
  CapturedConversationContextFingerprintProjection,
  RendererChatUserTurnAdmission,
} from './chat-user-turn-admission'
import {
  type DispatchHistorySegment,
  type DispatchHistoryToolCall
} from '../history/provider-history-normalizer'
import { resolveRuntimeCapabilityDiagnosticPersistencePlan } from '../context/runtime-capability-diagnostic-policy'
import { projectRuntimeCapabilityExecutionForRenderer } from '../../runtime-events/runtime-capability-execution-renderer-projection'
export { emitProtocolMessage } from '../../../main/protocol-message-emitter'
export { bindMainOwnedReasoningRuntime } from '../providers/main-reasoning-runtime-config'

export type RendererUserTurnDispatchClaim = 'new' | 'existing'


export function rememberSessionExecutionRoute(params: {
  sessionId: string
  backendType?: string
  apiProvider?: string
  model?: string
  modelLabel?: string
  providerLabel?: string
  thinkingTier?: string
}) {
  if (!buildSessionExecutionRouteMetadata(params)) {
    return
  }

  try {
    const metadata = getSessionMetadata(params.sessionId) ?? {}
    const nextMetadata = buildSessionExecutionRouteMetadata({
      ...params,
      existingMetadata: metadata,
    })
    if (!nextMetadata) {
      return
    }
    const set: Record<string, unknown> = {}
    const remove: string[] = []
    for (const key of new Set([...Object.keys(metadata), ...Object.keys(nextMetadata)])) {
      if (!Object.prototype.hasOwnProperty.call(nextMetadata, key)) remove.push(key)
      else if (!Object.is(metadata[key], nextMetadata[key])) set[key] = nextMetadata[key]
    }
    patchMainSessionMetadataFields(params.sessionId, {
      updatedAt: Date.now(),
      ...(Object.keys(set).length > 0 ? { set } : {}),
      ...(remove.length > 0 ? { remove } : {}),
    })
  } catch (error) {
    console.warn('[ChatHandler] Failed to persist session execution route:', error)
  }
}

export type ToolBridgeStrategy = 'native-tools' | 'cli-bridge' | 'none'

export function resolveToolBridgeStrategy(input: {
  backendType?: string | null
  apiProvider?: string | null
}): ToolBridgeStrategy {
  if (input.backendType && input.backendType !== 'native_agent') {
    return 'cli-bridge'
  }

  if (input.backendType === 'native_agent') {
    return 'native-tools'
  }

  return 'none'
}

export function isUserCancelledChunk(content: string): boolean {
  // 停止按钮已经在前端本地完成收尾，这里不再额外抛一条错误消息污染消息流。
  return content.includes('生成已停止')
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export const LONG_TASK_SAMPLER_SIDE_EFFECT_ACTION_PATTERN = /(?:^|[:._-])(?:add|append|apply|assign|commit|create|delegate|delete|edit|extend|modify|patch|promote|remove|replace|report|run|save|start|stop|sync|update|write)(?:$|[:._-])/iu
export const LONG_TASK_SAMPLER_READ_ONLY_ACTION_PATTERN = /(?:^|[:._-])(?:get|list|read|search|inspect|observe|preview)(?:$|[:._-])/iu

export type LongTaskSamplerStateVersionEvent = NonNullable<RuntimeLongTaskAuthorityEvidenceTurnSamplerEventInput['stateVersionEvent']>
export type LongTaskSamplerStateVersionSource = NonNullable<LongTaskSamplerStateVersionEvent['source']>
export type LongTaskSamplerSideEffectState = NonNullable<LongTaskSamplerStateVersionEvent['sideEffectState']>
export type LongTaskSamplerEventKind = NonNullable<LongTaskSamplerStateVersionEvent['eventKind']>

export function mapHarnessToolResultToAuthorityEvidenceSamplerEvent(
  result: RuntimeHarnessToolResult,
): RuntimeLongTaskAuthorityEvidenceTurnSamplerEventInput {
  const action = selectLongTaskSamplerAction(result)
  const sideEffectState = inferLongTaskSamplerSideEffectState(result, action)
  return {
    stateVersionEvent: {
      eventId: result.id,
      toolCallRef: result.hostToolIntentRef,
      ...(action ? { action } : {}),
      source: mapLongTaskSamplerSource(result.source),
      executed: result.executed,
      sideEffectState,
      eventKind: inferLongTaskSamplerEventKind({ executed: result.executed, action, sideEffectState }),
      ...(result.idempotencyKey ? { idempotencyKey: result.idempotencyKey } : {}),
      ...(result.executed && sideEffectState !== 'none'
        ? { sideEffectRef: result.idempotencyKey ?? result.hostToolIntentRef }
        : {}),
    },
  }
}

export function mapLongTaskSamplerSource(
  source: RuntimeHarnessToolResult['source'],
): LongTaskSamplerStateVersionSource {
  switch (source) {
    case 'runtime-capability':
      return 'runtime_capability'
    // Legacy persisted-result compatibility only.
    case 'hbs-text-tool':
      return 'hbs_text_tool'
    case 'browser-workbench':
      return 'native_tool'
    case 'synthetic':
    case 'unknown':
    default:
      return 'unknown'
  }
}

export function inferLongTaskSamplerEventKind(input: {
  executed: boolean
  action?: string
  sideEffectState: LongTaskSamplerSideEffectState
}): LongTaskSamplerEventKind {
  if (!input.executed) {
    return 'read_only_observation'
  }
  if (input.sideEffectState !== 'none') {
    return 'mutation'
  }
  if (input.action && isLongTaskSamplerReadOnlyAction(input.action)) {
    return 'read_only_observation'
  }
  return 'unknown'
}

export function inferLongTaskSamplerSideEffectState(
  result: RuntimeHarnessToolResult,
  action?: string,
): LongTaskSamplerSideEffectState {
  if (!result.executed) {
    return 'none'
  }
  if (action && isLongTaskSamplerReadOnlyAction(action)) {
    return 'none'
  }
  if (action && LONG_TASK_SAMPLER_SIDE_EFFECT_ACTION_PATTERN.test(action)) {
    return result.status === 'success' ? 'completed' : 'attempted'
  }
  return 'unknown'
}

export function isLongTaskSamplerReadOnlyAction(action: string) {
  return LONG_TASK_SAMPLER_READ_ONLY_ACTION_PATTERN.test(action)
    && !LONG_TASK_SAMPLER_SIDE_EFFECT_ACTION_PATTERN.test(action)
}

export function selectLongTaskSamplerAction(result: RuntimeHarnessToolResult) {
  const aliases = result.hostToolIntentAliases ?? []
  const idempotencyAction = result.idempotencyKey?.split(':')[0]
  const candidates = [
    idempotencyAction,
    ...aliases.slice(1),
    ...aliases,
    result.hostToolIntentRef,
    result.id,
  ].filter((value): value is string => Boolean(value && value.trim()))

  return candidates.find((candidate) => (
    LONG_TASK_SAMPLER_SIDE_EFFECT_ACTION_PATTERN.test(candidate)
    || LONG_TASK_SAMPLER_READ_ONLY_ACTION_PATTERN.test(candidate)
  )) ?? idempotencyAction ?? aliases[0] ?? result.hostToolIntentRef
}

export function emitMessageMetadataChunk(
  win: BrowserWindow | null,
  input: {
    sessionId?: string
    meta: ProviderMessageMetadata
    responseRoutingMeta: RendererChatResponseRouting
    emitResponses: boolean
    projectionOnly?: boolean
  },
) {
  const meta = normalizeProviderMessageMetadata(input.meta)
  if (!meta) {
    return
  }
  if (!input.emitResponses || !win) {
    return meta
  }
  emitProtocolMessage(win, {
    type: 'message_metadata',
    meta,
    isComplete: false,
    ...(input.projectionOnly ? { projectionOnly: true } : {}),
    sessionId: input.sessionId,
    ...input.responseRoutingMeta,
  })
  return meta
}

export const CHAT_RESPONSE_PROJECTION_FLUSH_MS = 16

export type ChatResponseProjectionKind = 'text' | 'thinking'
export type ChatResponseProjectionTimer = ReturnType<typeof setTimeout>

export type ChatResponseProjectionCoalescer = {
  enqueue: (kind: ChatResponseProjectionKind, content: string) => void
  enqueueToolArguments: (identity: string, delta: string, emit: (joined: string) => void) => void
  flushToolArguments: () => void
  flush: () => void
  resetHop: (discard?: boolean) => void
  dispose: (flushPending?: boolean) => void
}

export function shouldFlushProjectionBeforeMetadata(meta: ProviderMessageMetadata): boolean {
  return Boolean(
    meta.providerWebCitations
    || meta.providerActivities
    || meta.contextCompactionFold
    || meta.contextCompactionFolds
    || meta.providerRecovery !== undefined
    || meta.turnOutcome,
  )
}

export function createChatResponseProjectionCoalescer(input: {
  emit: (kind: ChatResponseProjectionKind, content: string) => void
  flushIntervalMs?: number
  setTimer?: (callback: () => void, delayMs: number) => ChatResponseProjectionTimer
  clearTimer?: (timer: ChatResponseProjectionTimer) => void
}): ChatResponseProjectionCoalescer {
  const flushIntervalMs = input.flushIntervalMs ?? CHAT_RESPONSE_PROJECTION_FLUSH_MS
  const setTimer = input.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
  const clearTimer = input.clearTimer ?? ((timer) => clearTimeout(timer))
  let pendingKind: ChatResponseProjectionKind | null = null
  let pendingParts: string[] = []
  let toolBatch: { identity: string; parts: string[]; emit: (joined: string) => void } | undefined
  let lastTool: string | undefined
  let timer: ChatResponseProjectionTimer | undefined
  let emittedFirstText = false
  let emittedFirstThinking = false
  let disposed = false

  const clearScheduledFlush = () => {
    if (timer === undefined) {
      return
    }
    clearTimer(timer)
    timer = undefined
  }

  const flush = () => {
    clearScheduledFlush()
    if (toolBatch) {
      const pending = toolBatch
      toolBatch = undefined
      pending.emit(pending.parts.join(''))
    }
    if (!pendingKind || pendingParts.length === 0) {
      return
    }
    const kind = pendingKind
    const content = pendingParts.join('')
    pendingKind = null
    pendingParts = []
    if (content) {
      input.emit(kind, content)
    }
  }

  const resetHop = (discard = false) => {
    if (discard) {
      clearScheduledFlush()
      pendingParts = []
      pendingKind = null
      toolBatch = undefined
    } else flush()
    emittedFirstText = false
    emittedFirstThinking = false
    lastTool = undefined
  }

  const scheduleFlush = () => {
    if (timer === undefined) timer = setTimer(flush, flushIntervalMs)
  }

  const flushToolArguments = () => {
    if (toolBatch) flush()
    lastTool = undefined
  }

  const enqueueToolArguments: ChatResponseProjectionCoalescer['enqueueToolArguments'] = (identity, delta, emit) => {
    if (disposed) return
    if (pendingKind || (toolBatch && toolBatch.identity !== identity)) flush()
    emittedFirstText = false
    emittedFirstThinking = false
    if (lastTool !== identity) {
      lastTool = identity
      emit(delta)
      return
    }
    toolBatch ??= { identity, parts: [], emit }
    toolBatch.parts.push(delta)
    scheduleFlush()
  }

  const enqueue = (kind: ChatResponseProjectionKind, content: string) => {
    if (disposed || !content) {
      return
    }
    flushToolArguments()
    // A reasoning/text boundary must be observable in the same order at the renderer.
    if (pendingKind && pendingKind !== kind) {
      flush()
    }
    pendingKind = kind
    pendingParts.push(content)
    if (kind === 'text' && !emittedFirstText && /\S/u.test(content)) {
      emittedFirstText = true
      flush()
      return
    }
    if (kind === 'thinking' && !emittedFirstThinking && /\S/u.test(content)) {
      emittedFirstThinking = true
      flush()
      return
    }
    scheduleFlush()
  }

  const dispose = (flushPending = true) => {
    if (disposed) {
      return
    }
    if (flushPending) {
      flush()
    } else {
      clearScheduledFlush()
      pendingKind = null
      pendingParts = []
      toolBatch = undefined
    }
    disposed = true
  }

  return { enqueue, enqueueToolArguments, flushToolArguments, flush, resetHop, dispose }
}

export const __chatHandlerStreamProjectionTestHooks = {
  createChatResponseProjectionCoalescer,
  flushIntervalMs: CHAT_RESPONSE_PROJECTION_FLUSH_MS,
}

export function readMetadataNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function readMetadataString(value: unknown, maxLength = 1024): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

export function createAssistantMessageIdForDispatch(): string {
  return `assistant-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
}

export function attachProviderStatsRequestIdentity(
  meta: ProviderMessageMetadata,
  params: DispatchChatParams,
): ProviderMessageMetadata {
  if (!isRecord(meta.providerStats)) {
    return meta
  }
  const requestId = readMetadataString(params.requestId)
  if (!requestId) {
    return meta
  }
  const provider = readMetadataString(params.apiProvider)
    ?? readMetadataString(params.backendType)
  const model = readMetadataString(params.model)
  const backendType = readMetadataString(params.backendType)
  return {
    ...meta,
    providerStats: {
      ...meta.providerStats,
      ...(provider ? { requestedProvider: provider } : {}),
      ...(model ? { requestedModel: model } : {}),
      ...(backendType ? { requestedBackendType: backendType } : {}),
      requestId,
    },
  }
}

export function buildContextAccountingIdentity(
  params: DispatchChatParams,
  contextWindowIdentity?: ContextWindowCapability['identity'],
): Partial<ProviderContextAccountingMetadata> {
  const requestId = readMetadataString(params.requestId)
  const provider = readMetadataString(params.apiProvider)
    ?? readMetadataString(params.backendType)
  const model = readMetadataString(params.model)
  const backendType = readMetadataString(params.backendType)
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(backendType ? { backendType } : {}),
    ...(requestId ? { requestId } : {}),
    ...(contextWindowIdentity ? { contextWindowIdentity } : {}),
  }
}

export function buildProviderUsageContextAccounting(
  meta: ProviderMessageMetadata,
  params: DispatchChatParams,
  contextWindowCapability: ContextWindowCapability,
  assistantDeltaCoverage: ProviderContextAccountingMetadata['assistantDeltaCoverage'],
): ProviderContextAccountingMetadata | undefined {
  const anchorTokens = resolveProviderUsageAnchorTokens(meta.providerUsage)
  if (anchorTokens === undefined) {
    return undefined
  }
  if (!providerUsageMatchesContextWindowIdentity(meta.providerUsage, contextWindowCapability.identity)) {
    return undefined
  }
  return {
    source: 'chat_handler',
    stage: 'usage',
    observedAt: Date.now(),
    ...buildContextAccountingIdentity(params, contextWindowCapability.identity),
    anchorTokens,
    tokenCountSource: 'provider_usage',
    contextWindowTokens: contextWindowCapability.tokens,
    ...(assistantDeltaCoverage ? { assistantDeltaCoverage } : {}),
  }
}

export function attachProviderContextAccountingMetadata(
  meta: ProviderMessageMetadata,
  params: DispatchChatParams,
  contextWindowCapability: ContextWindowCapability,
  assistantDeltaCoverage: ProviderContextAccountingMetadata['assistantDeltaCoverage'],
): ProviderMessageMetadata {
  const contextAccounting = buildProviderUsageContextAccounting(
    meta,
    params,
    contextWindowCapability,
    assistantDeltaCoverage,
  )
  return contextAccounting
    ? { ...meta, contextAccounting }
    : meta
}

export function buildChatDispatchCacheAttributionMetadata(
  meta: ProviderMessageMetadata,
  mirrorSnapshot: ChatDispatchSystemPromptMirrorSnapshot,
  providerPayloadFirstDiff?: ChatDispatchProviderPayloadFirstDiff,
  providerWireCacheHashes?: Pick<
    NonNullable<ProviderMessageMetadata['providerCacheAttribution']>,
    'promptCacheKeyHash' | 'wireOptionsHash' | 'websocket' | 'previousWireRequestObserved' | 'changedWireOptionKeys' | 'wireOptionsChanged' | 'promptCacheKeyChanged'
    | 'previousRouteRequestIntervalMs' | 'previousRouteInputTokens' | 'unreusedPreviousInputTokens'
  >,
): ProviderMessageMetadata {
  const cacheUsage = deriveChatDispatchProviderCacheUsage(meta)
  if (!cacheUsage) return meta

  const projection = mirrorSnapshot.cacheProjection
  const blockHashes = projection.blockHashes
  const changedSystemPromptBlockIds = projection.lastTurnDeltaBlocks
    .map((blockIndex) => blockHashes[blockIndex]?.sourceSegments?.[0])
    .filter((blockId): blockId is string => typeof blockId === 'string' && blockId.length > 0)
  const stablePrefixBlockIds = projection.expectedStableThrough >= 0
    ? blockHashes
      .slice(0, projection.expectedStableThrough + 1)
      .map((block) => block.sourceSegments?.[0])
      .filter((blockId): blockId is string => typeof blockId === 'string' && blockId.length > 0)
    : []

  const attribution: NonNullable<ProviderMessageMetadata['providerCacheAttribution']> = {
    source: 'chat_dispatch_provider_payload',
    ...cacheUsage,
    expectedStableThrough: projection.expectedStableThrough,
    ...(changedSystemPromptBlockIds.length > 0 ? { changedSystemPromptBlockIds } : {}),
    ...(stablePrefixBlockIds.length > 0 ? { stablePrefixBlockIds } : {}),
    ...(providerPayloadFirstDiff ? providerPayloadFirstDiff : {}),
    ...providerWireCacheHashes,
  }
  const usage = meta.providerUsage
  return {
    ...meta,
    providerCacheAttribution: attribution,
    ...(usage?.requests ? { providerUsage: {
      ...usage,
      requests: usage.requests.map((request) => request.requestSequence === usage.requestSequence
        ? { ...request, cacheAttribution: attribution }
        : request),
    } } : {}),
  }
}

export function emitRuntimeCapabilityExecutionChunk(
  win: BrowserWindow | null,
  request: RuntimeCapabilityExecutionRequest,
  result: RuntimeCapabilityExecutionResult,
  providerReferenceInput: Readonly<{ providerToolCallRef?: unknown }>,
  hostCapabilityEntries: readonly RuntimeCapabilityEntry[] = [],
  currentSessionId?: string,
  assistantMessageId?: string,
  promptSnapshot?: RuntimePromptSnapshot,
  orderAnchor?: RuntimeCapabilityDiagnosticOrderAnchor,
) {
  const effectiveExecution = bindRuntimeCapabilityExecutionToHost({
    request,
    result,
    hostEntries: hostCapabilityEntries,
    currentSessionId,
  })
  if (!effectiveExecution) {
    return
  }
  const effectiveRequest = effectiveExecution.request
  const effectiveResult = effectiveExecution.result
  if (effectiveRequest.sessionId) {
    try {
      getCapabilityBroker().recordCommandExecutionDiagnosticSnapshot(
        effectiveRequest.sessionId,
        buildCommandExecutionDiagnosticSnapshotForCapabilityResult(effectiveRequest, effectiveResult),
      )
    } catch (error) {
      console.warn('[ChatHandler] Failed to record command execution diagnostic snapshot:', error)
    }
  }
  const shouldEmitDiagnostic = shouldEmitRuntimeCapabilityExecutionBridge(effectiveRequest)
  const shouldPersistDiagnostic = shouldPersistRuntimeCapabilityExecution(effectiveRequest)
  const diagnosticAttachmentTarget = assistantMessageId?.trim() || undefined
  const diagnosticPlan = resolveRuntimeCapabilityDiagnosticPersistencePlan({
    shouldPersist: shouldPersistDiagnostic,
    shouldEmitBridge: shouldEmitDiagnostic,
    sessionId: effectiveRequest.sessionId,
    attachmentTarget: diagnosticAttachmentTarget,
  })
  let diagnosticCommit: ReturnType<typeof commitRuntimeCapabilitySystemDiagnostic> | undefined
  const recorded = diagnosticPlan.status === 'record'
    ? recordRuntimeCapabilityExecution({
        source: 'chat-provider-runtime-capability-chunk',
        request: effectiveRequest,
        result: effectiveResult,
        ...(Object.prototype.hasOwnProperty.call(providerReferenceInput, 'providerToolCallRef') ? { providerToolCallRef: providerReferenceInput.providerToolCallRef } : {}),
        timestamp: effectiveResult.completedAt,
        ...(diagnosticPlan.persistCarrier && effectiveRequest.sessionId
          ? {
              persistLineageCarrier: ({ payload, lineageMessageId }) => {
                const message = buildRuntimeCapabilitySystemDiagnostic({
                  payload,
                  messageId: lineageMessageId,
                  ...(diagnosticAttachmentTarget
                    ? { attachedToMessageId: diagnosticAttachmentTarget }
                    : {}),
                  ...(promptSnapshot ? { promptSnapshot } : {}),
                  ...(diagnosticAttachmentTarget && orderAnchor ? { orderAnchor } : {}),
                })
                diagnosticCommit = commitRuntimeCapabilitySystemDiagnostic({
                  sessionId: effectiveRequest.sessionId!,
                  message,
                })
                try {
                  getRuntimeTraceSnapshotStore().syncRuntimeTraceSnapshotMessage(
                    diagnosticCommit.message,
                  )
                } catch (error) {
                  console.warn('[ChatHandler] Failed to mirror runtime capability trace:', error)
                }
              },
            }
          : {}),
      })
    : null
  if (
    !recorded?.payload
    || !recorded.lineageMessageId
  ) {
    return
  }
  if (!win) {
    return
  }
  if (diagnosticCommit && isRuntimeCapabilityExecutionCarrierPublishable(recorded.append)) {
    emitProtocolMessage(
      win,
      { ...projectRendererSessionHistoryCommit('runtime_capability_diagnostic', diagnosticCommit) },
    )
  }
  if (
    recorded.append.state === 'denied' || recorded.append.state === 'invalid_result'
  ) {
    console.warn('[ChatHandler] Rejected runtime capability history promotion.', {
      lineageMessageId: recorded.lineageMessageId,
      state: recorded.append.state,
      reasonCodes: recorded.append.reasonCodes,
    })
  }
  if (diagnosticPlan.emitBridge && isRuntimeCapabilityExecutionAppendRenderable(recorded.append)) {
    const rendererPayload = projectRuntimeCapabilityExecutionForRenderer(recorded.payload)
    emitProtocolMessage(win, {
      ...rendererPayload,
      lineage_message_id: recorded.lineageMessageId,
      ...(diagnosticAttachmentTarget
        ? { attached_to_message_id: diagnosticAttachmentTarget }
        : {}),
      ...(diagnosticAttachmentTarget && orderAnchor
        ? { order_anchor: orderAnchor }
        : {}),
      execution_timestamp: recorded.payload.timestamp,
    } satisfies RuntimeCapabilityExecutionLiveBridgePayload)
  }
}

export function estimateLiveToolSchemaTokens(input: {
  model?: string
  allowedTools: readonly string[]
  capabilityEntries: readonly RuntimeCapabilityEntry[]
  compiledSurface: RuntimeToolSurfaceCompilerResult
}) {
  if (input.allowedTools.length === 0 && input.capabilityEntries.length === 0) {
    return 0
  }
  const payload = {
    allowedTools: input.allowedTools,
    visibleToolNames: input.compiledSurface.visibleToolNames,
    executableToolNames: input.compiledSurface.executableToolNames,
    capabilityEntries: input.capabilityEntries.map((entry) => ({
      name: entry.name,
      description: entry.description,
      inputSchema: entry.inputSchema,
    })),
  }
  return estimateRuntimePromptTokensWithVcr(JSON.stringify(payload), 'chat_live_tools_schema', input.model, 'json')
}

export function persistRuntimeTurnCheckpointSafely(
  checkpoint: RuntimeTurnCheckpointSnapshot,
  workspacePath?: string,
  expectedRuntimeAuthorityGeneration?: number,
): boolean {
  try {
    if (
      expectedRuntimeAuthorityGeneration !== undefined
      && getMainSessionRuntimeAuthorityGeneration(checkpoint.sessionId)
        !== expectedRuntimeAuthorityGeneration
    ) {
      return false
    }
    persistRuntimeTurnCheckpoint(checkpoint, workspacePath)
    return true
  } catch (error) {
    console.warn('[ChatHandler] Failed to persist runtime turn checkpoint:', error)
    return false
  }
}

export function recordRuntimeTurnCheckpointTombstoneSafely(input: {
  checkpoint: RuntimeTurnCheckpointSnapshot | null
  workspacePath?: string
  supersededByCheckpointId?: string
  reason?: string
}) {
  if (!input.checkpoint || !input.supersededByCheckpointId) {
    return
  }
  try {
    recordRuntimeTurnCheckpointTombstone(input.checkpoint, {
      workspacePath: input.workspacePath,
      supersededByCheckpointId: input.supersededByCheckpointId,
      reason: input.reason,
    })
  } catch (error) {
    console.warn('[ChatHandler] Failed to record runtime turn checkpoint tombstone:', error)
  }
}

export function resolveHostBoundWorkspaceBinding(
  sessionId: string,
  cwd: string | undefined,
  metadata: Record<string, unknown> | null | undefined,
  ancestors: ReadonlySet<string> = new Set(),
): Readonly<HbsMainWorkspaceBinding> | undefined {
  if (hasSecretaryProfile(metadata) || hasExtensionAgentProfile(metadata)) return resolveMainSessionExecutionDirectory(sessionId)
  if (ancestors.has(sessionId)) throw new Error('agent_task_lineage_cycle')
  const task = currentAgentTaskService()?.documentForChild(sessionId)
  if (task) {
    const parent = resolveHostBoundWorkspaceBinding(task.parentSessionId, undefined, getSessionMetadata(task.parentSessionId), new Set([...ancestors, sessionId]))
    if (!parent) return undefined
    if (!revalidateMainHbsWorkspaceBinding(parent)) throw new Error('agent_task_parent_workspace_changed')
    if (task.isolation === 'worktree') {
      if (isMainSessionExecutionDirectory(parent) || parent.roots.length !== 1
        || getSessionMetadata(task.parentSessionId)?.preferredExecEnvironment === 'remote') {
        throw new Error('agent_task_worktree_requires_single_git_workspace')
      }
      let provisioned = resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId)
      if (!provisioned) {
        const saved = (loadConfig().workspaces ?? []).find(entry => entry.kind === 'worktree' && entry.sessionId === sessionId)
        if (saved) provisioned = bindMainProvisionedSessionWorktree({ sessionId, workspace: saved })
      }
      return provisioned
    }
    if (isMainSessionExecutionDirectory(parent)) return inheritMainSessionExecutionDirectory(parent, sessionId)
    if (resolveCurrentMainProvisionedSessionWorktreeBinding(task.parentSessionId) === parent && parent.roots.length === 1) {
      const inheritedWorktree = bindMainProvisionedSessionWorktree({
        sessionId,
        workspace: {
          id: parent.workspaceId,
          name: parent.workspaceId,
          path: parent.roots[0]!.registeredPath,
          branch: '',
          kind: 'worktree',
          baseWorkspaceId: resolveMainWorkspaceConfigurationId(parent) ?? parent.workspaceId,
          sessionId,
        },
      })
      if (!inheritedWorktree) throw new Error('workspace_session_worktree_binding_unavailable')
      return inheritedWorktree
    }
    const delegated = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [], rootSelectorTokens: parent.roots.map(root => root.workspaceId),
      registeredWorkspaces: parent.roots.map(root => ({ id: root.workspaceId, path: root.registeredPath, sessionId })) })
    if (delegated.status !== 'ready') throw new Error(delegated.reasonCode)
    return delegated.binding
  }
  const config = loadConfig()
  return resolveMainHbsSessionWorkspaceBinding({
    sessionId,
    allowSessionDirectory: metadata?.preferredExecEnvironment !== 'remote',
    preferProvisionedSessionWorktree: metadata?.preferredUseWorktree === true
      && metadata?.preferredExecEnvironment !== 'remote',
    legacyRootSelectorToken: metadata?.preferredWorkspaceId,
    workspaceCollectionId: metadata?.preferredWorkspaceCollectionId,
    workspaceCollections: config.workspaceCollections,
    legacyPathSelectors: [
      cwd,
      metadata?.preferredWorkspacePath,
      metadata?.preferredProjectPath,
    ],
    registeredWorkspaces: config.workspaces ?? [],
  })
}

export type DispatchHistoryMessage = {
  id?: unknown
  role: string
  content: string
  toolCalls?: DispatchHistoryToolCall[]
  segments?: DispatchHistorySegment[]
}

export type DispatchChatParams = {
  /** Durable Main queue provenance, independent of the task's latest delivery. */
  scheduledDelivery?: true
  inheritSessionSpeed?: boolean
  /** Main snapshots this at turn start; never accepted from a Renderer request. */
  contextInputPolicy?: import('@shared/chat/conversationContextPolicy').ConversationInputBudgetPolicy
  /** Main-issued child execution; never accepted from Renderer/Provider envelopes. */
  agentTaskWork?: import('../../harness/agents/agent-task-authority').AgentTaskWork
  /** Main-issued goal work; never accepted from Renderer or Provider payloads. */
  goalWork?: import('../../harness/chat/chat-goal-controller').ChatGoalWorkRef
  goalContinuation?: { goalId: string; fromTurnId?: string; allowInterrupted: boolean; approvalSourceMessageId?: string }
  content: string
  rawUserContent?: string
  requestId?: string
  userMessageId?: string
  interruptedContinuation?: { fromTurnId: string; assistantMessageId: string }
  /** Main-resolved failed Provider request; never accepted from a Renderer send envelope. */
  samplingRetry?: {
    requestId: string
    assistantMessageId: string
    automaticFallback?: {
      previousPlan: ToolExecutionPlan
      identity: ToolExecutionPlanIdentityInput
      providerIdentity: { principalIdentity: string; transportIdentity: string | null }
    }
  }
  runtimeTaskNotificationClaim?: RuntimeTaskNotificationClaim
  /** Main-owned runtime event; never a Renderer-authored user message. */
  runtimeTaskContinuation?: {
    fromTurnId: string
    notificationId: string
    workspacePath: string
  }
  /** Main-owned session inbox wake continuation; never a Renderer-authored user message. */
  inboxContinuation?: {
    fromTurnId: string
    eventIds: readonly string[]
  }
  /** Main-owned two-model orchestrator phase relay; never accepted from Renderer IPC. */
  orchestratorContinuation?: ChatOrchestratorContinuation
  /** Main-owned structured output contract for delegated turns; never accepted from Renderer IPC. */
  finalOutput?: HarnessTurnInput['finalOutput']
  sessionId: string
  history?: DispatchHistoryMessage[]
  providerHistorySource?: ProviderDispatchRecordMetadata['providerHistorySource']
  backendType?: string
  apiProvider?: string
  cwd?: string
  allowedTools?: string[]
  mcpServerAssets?: McpServerAsset[]
  capabilityEntries?: RuntimeCapabilityEntry[]
  toolSurfaceContext?: unknown
  model?: string
  modelLabel?: string
  providerLabel?: string
  thinkingTier?: ReasoningTier
  reasoningConfig?: ReasoningRuntimeConfigPayload
  speedTier?: HarnessTurnInput['speedTier']
  mcpRequest?: import('@shared/extensions/composerMcp').ComposerMcpTurnRequest
  astra?: import('@shared/providers/openaiAstra').AstraTurnOptions
  externalAgentConfig?: ExternalAgentRuntimeConfig
  capturedContext?: ConversationContextMetadata
  capturedContextFingerprintProjection?: CapturedConversationContextFingerprintProjection
  /** Main-normalized admission bytes; never accepted directly from Renderer IPC. */
  userTurnAdmission?: RendererChatUserTurnAdmission
  /** Main-only proof obligation attached by the Host-pinned chat:send proxy. */
  rendererUserTurnClaim?: RendererUserTurnDispatchClaim
  emitResponses?: boolean
  continuation?: {
    messageId: string
    reason?: 'length' | 'user_stopped' | 'error_recover' | 'manual'
    mode?: 'append' | 'new_assistant_message'
  }
}

export function readDispatchMessageId(message: unknown): string | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return undefined
  }
  const value = (message as { id?: unknown }).id
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, 128) : undefined
}

export function readProviderHistorySource(value: unknown): ProviderDispatchRecordMetadata['providerHistorySource'] | undefined {
  return value === 'persisted-merged'
    || value === 'store-only'
    || value === 'store-page-fallback'
    ? value
    : undefined
}

export function resolveProviderDispatchRecordSourceFromManifestProtocol(
  protocol: ProviderRequestProtocol,
): ProviderDispatchRecordMetadata['source'] {
  if (protocol === 'anthropic-messages') return 'anthropic_messages'
  if (protocol === 'google-generate-content') return 'google_generate_content'
  if (protocol === 'google-interactions') return 'google_interactions'
  if (protocol === 'openai-responses' || protocol === 'openai-codex-responses') {
    return 'openai_responses'
  }
  return 'openai_compatible'
}

export function buildChatDispatchProviderDispatchRecord(input: {
  params: DispatchChatParams
  runtimeMessages: RuntimePromptMessage[]
  sourceMessageCount: number
  retainedMessageCount: number
  compacted: boolean
  providerPayloadManifest: ChatDispatchProviderPayloadManifest
  providerVisibleContextEstimate: ReturnType<typeof estimateProviderVisibleContext>
  runtimeContextBudget: ReturnType<typeof resolveModelAwareRuntimeContextBudget>
}): ProviderDispatchRecordMetadata {
  const firstMessageId = readDispatchMessageId(input.params.history?.[0])
  const lastMessageId = input.params.userMessageId?.trim()
    || readDispatchMessageId(input.params.history?.[input.params.history.length - 1])
  const providerHistorySource = readProviderHistorySource(input.params.providerHistorySource)
  return {
    source: 'chat_dispatch',
    stage: 'request',
    ...(providerHistorySource ? { providerHistorySource } : {}),
    ...(input.params.model ? { model: input.params.model } : {}),
    ...(input.params.apiProvider ? { provider: input.params.apiProvider } : {}),
    ...(input.params.backendType ? { backendType: input.params.backendType } : {}),
    ...(input.runtimeContextBudget.contextWindowIdentity
      ? { contextWindowIdentity: input.runtimeContextBudget.contextWindowIdentity }
      : {}),
    estimatedPromptTokens: input.providerVisibleContextEstimate.estimatedProviderPromptTokens,
    systemPromptTokens: input.providerVisibleContextEstimate.systemPromptTokens,
    toolsSchemaTokens: input.providerVisibleContextEstimate.liveToolsSchemaTokens,
    visibleMessageTokens: input.providerVisibleContextEstimate.visibleMessageTokens,
    contextWindowTokens: input.runtimeContextBudget.contextWindowTokens,
    historyMessageCount: input.runtimeMessages.length,
    retainedMessageCount: input.retainedMessageCount,
    omittedMessageCount: Math.max(0, input.sourceMessageCount - input.runtimeMessages.length),
    requestSerializedMessageChars: input.providerPayloadManifest.serializedMessageChars,
    requestToolCallCount: input.providerPayloadManifest.toolCallCount,
    ...(input.providerPayloadManifest.hostedItemCount === undefined ? {} : { requestHostedItemCount: input.providerPayloadManifest.hostedItemCount }),
    ...(input.providerPayloadManifest.declaredHostedToolCount === undefined ? {} : { requestDeclaredHostedToolCount: input.providerPayloadManifest.declaredHostedToolCount }),
    requestMessagesHash: input.providerPayloadManifest.messagesHash,
    compacted: input.compacted,
    ...(firstMessageId ? { firstMessageId } : {}),
    ...(lastMessageId ? { lastMessageId } : {}),
  }
}

export function buildChatDispatchContextAccountingRequest(input: {
  params: DispatchChatParams
  runtimeMessages: RuntimePromptMessage[]
  retainedMessageCount: number
  compacted: boolean
  providerVisibleContextEstimate: ReturnType<typeof estimateProviderVisibleContext>
  runtimeContextBudget: ReturnType<typeof resolveModelAwareRuntimeContextBudget>
}): ProviderContextAccountingMetadata {
  const providerHistorySource = readProviderHistorySource(input.params.providerHistorySource)
  return {
    source: 'chat_handler',
    stage: 'request',
    observedAt: Date.now(),
    ...buildContextAccountingIdentity(input.params, input.runtimeContextBudget.contextWindowIdentity),
    ...(providerHistorySource ? { providerHistorySource } : {}),
    estimatedPromptTokens: input.providerVisibleContextEstimate.estimatedProviderPromptTokens,
    systemPromptTokens: input.providerVisibleContextEstimate.systemPromptTokens,
    toolsSchemaTokens: input.providerVisibleContextEstimate.liveToolsSchemaTokens,
    visibleMessageTokens: input.providerVisibleContextEstimate.visibleMessageTokens,
    contextWindowTokens: input.runtimeContextBudget.contextWindowTokens,
    historyMessageCount: input.runtimeMessages.length,
    retainedMessageCount: input.retainedMessageCount,
    compacted: input.compacted,
  }
}

export type ChatContinueParams = {
  sessionId: string
  continuationMessageId: string
  speedSelection?: RendererChatContinueRequest['speedSelection']
  waitFor?: 'admission'
  continuationReason?: 'length' | 'user_stopped' | 'error_recover' | 'manual'
  continuationMode?: 'append' | 'new_assistant_message'
}

export function estimateRuntimePromptTokensWithVcr(value: string | undefined, label: string, model?: string, kind: 'system' | 'json' = 'system'): number {
  const family = resolveTextTokenFamily(model)
  return runJsonVcrSync<number>({
    namespace: 'token-count',
    provider: 'hongbaoshu-token-estimator',
    operation: 'estimate_runtime_prompt_tokens_v2',
    request: {
      label,
      family, kind,
      value: value ?? '',
    },
    create: () => kind === 'json' ? estimateModelJsonTokens(value ?? '', family) : estimateModelSystemTokens(value, family),
  })
}

export function buildContinuationSystemPrompt(reason?: string) {
  return [
    '[HongBaoShu Continuation]',
    'Continue the previous assistant response from exactly where it stopped.',
    'Do not repeat or summarize the content that is already present.',
    'Preserve the same language, formatting style, and task context.',
    'Only call tools if new external state is genuinely required to continue correctly.',
    reason ? `Continuation reason: ${reason}.` : undefined,
  ].filter((line): line is string => Boolean(line)).join('\n')
}

export { buildAgentPresetSystemPrompt } from '../../harness/chat/runtime-instruction-guidance'

export function bindCapabilityEntriesToHost(
  hostEntries: RuntimeCapabilityEntry[],
  rendererEntries: unknown,
): RuntimeCapabilityEntry[] {
  if (rendererEntries === undefined) return [...hostEntries]
  if (!Array.isArray(rendererEntries)) return []
  if (rendererEntries.length === 0) return [...hostEntries]
  const hostById = new Map(hostEntries.map((entry) => [entry.id, entry]))
  const conflictedHostIds = new Set<string>()
  for (const candidate of rendererEntries) {
    if (!isRecord(candidate) || typeof candidate.id !== 'string') {
      continue
    }
    const host = hostById.get(candidate.id)
    if (host && !runtimeCapabilityIdentityMatches(host, candidate)) {
      conflictedHostIds.add(host.id)
    }
  }
  return hostEntries.filter((entry) => !conflictedHostIds.has(entry.id))
}

export function readHostCapabilityEntriesFromSessionRegistry(value: unknown): RuntimeCapabilityEntry[] {
  const registry = isRecord(value) ? value : null
  if (
    registry?.version !== 1
    || typeof registry.generatedAt !== 'string'
    || !Array.isArray(registry.entries)
  ) {
    return []
  }
  return registry.entries.flatMap((value) => {
    const record = isRecord(value) ? value : null
    const sanitized = sanitizeRuntimeCommandSurfaceCapabilityEntry(value)
    if (!record || !sanitized) return []
    if (record.inputSchema !== undefined && !isRecord(record.inputSchema)) return []
    const sourceRef = isRecord(record.sourceRef) && typeof record.sourceRef.manifestPath === 'string'
      ? { ...sanitized.sourceRef, manifestPath: record.sourceRef.manifestPath }
      : sanitized.sourceRef
    const restored: RuntimeCapabilityEntry = {
      ...sanitized,
      sourceRef,
      ...(isRecord(record.inputSchema) ? { inputSchema: record.inputSchema } : {}),
    }
    return [{
      ...restored,
      schemaSignature: resolveRuntimeCapabilitySchemaSignature({
        ...restored,
        schemaSignature: record.schemaSignature,
      }),
    }]
  })
}

export function resolveCapabilityEntries(
  params: DispatchChatParams,
  runtimeAssembly?: ReturnType<typeof resolveSessionRuntimeAssembly> | null,
  sessionMetadata?: Record<string, unknown> | null,
  options?: Readonly<{ projectCoreToolPresetSelections: boolean }>,
) {
  const assembly = runtimeAssembly ?? resolveSessionRuntimeAssembly(params.sessionId, {
    workspacePath: params.cwd,
    metadata: sessionMetadata ?? getSessionMetadata(params.sessionId),
  })
  const hostEntries = Array.isArray(assembly?.capabilityEntries)
    ? assembly.capabilityEntries
    : readHostCapabilityEntriesFromSessionRegistry(
        (sessionMetadata ?? getSessionMetadata(params.sessionId))?.agentCapabilityRegistry,
      )
  const mainBoundEntries = params.backendType === 'native_agent'
    ? bindMainHbsRunCommandCapability(hostEntries)
    : hostEntries
  const boundEntries = bindCapabilityEntriesToHost([...mainBoundEntries], params.capabilityEntries)
  if (!options?.projectCoreToolPresetSelections || !Array.isArray(assembly?.capabilityEntries)) return boundEntries

  // A resolved preset selects built-ins by name. Only the live Main assembly
  // can select them here. Core still receives the canonical schema and enforces
  // the turn's tool and workspace authority when it invokes the Host executor.
  const selectedTools = new Set(assembly.permittedTools.filter(name => (
    HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES.some(tool => tool === name)
  )))
  const projectedNames = new Set<string>()
  return boundEntries.flatMap(entry => {
    if (entry.kind !== 'tool-preset.tool' || entry.sourceRef.kind !== 'tool-preset'
      || !entry.enabled || !entry.mounted || !entry.audit.executable || !selectedTools.has(entry.name)) return [entry]
    if (projectedNames.has(entry.name)) return []
    projectedNames.add(entry.name)
    return [createBuiltinCapability(entry.name)]
  })
}

export function resolveMcpServerAssets(
  params: DispatchChatParams,
  runtimeAssembly?: ReturnType<typeof resolveSessionRuntimeAssembly> | null,
) {
  const assembly = runtimeAssembly ?? resolveSessionRuntimeAssembly(params.sessionId, {
    workspacePath: params.cwd,
    metadata: getSessionMetadata(params.sessionId),
  })
  // Process definitions are Host-owned asset assembly output. Renderer-sent
  // assets are never merged into executable authority, even under a new id.
  const disabled = assembly?.capabilityPolicy?.mcpDisabled
  return disabled?.length
    ? assembly?.mcpServerAssets?.filter(asset => !disabled.includes(asset.id))
    : assembly?.mcpServerAssets
}

export function isChatRuntimeContextSourceActive(
  runtimeContextPolicy: RuntimeContextPolicy | null | undefined,
  sourceId: Parameters<typeof isRuntimeContextSourceActive>[1],
) {
  return isRuntimeContextSourceActive(runtimeContextPolicy, sourceId)
}

export function filterAllowedToolsByRuntimeContextPolicy(
  allowedTools: string[] | undefined,
  runtimeContextPolicy: RuntimeContextPolicy | null | undefined,
): string[] {
  const toolsEnabled = isChatRuntimeContextSourceActive(runtimeContextPolicy, 'tools')
  if (!toolsEnabled) {
    return []
  }
  if (!Array.isArray(allowedTools)) {
    return []
  }
  return allowedTools
}

export function filterCapabilityEntriesByRuntimeContextPolicy(
  capabilityEntries: RuntimeCapabilityEntry[] | undefined,
  runtimeContextPolicy: RuntimeContextPolicy | null | undefined,
) {
  if (!capabilityEntries?.length) {
    return capabilityEntries
  }
  const toolsEnabled = isChatRuntimeContextSourceActive(runtimeContextPolicy, 'tools')
  if (!toolsEnabled) {
    return []
  }

  return capabilityEntries
}

export { buildNarrationGuidance } from '../../harness/chat/runtime-instruction-guidance'

export type ChatDispatchAdmissionErrorCode =
  | 'chat_dispatch_runtime_shutting_down'
  | 'chat_dispatch_history_recovery_unavailable'
  | 'chat_dispatch_invalid_request'
  | 'chat_dispatch_direct_model_required'
  | 'chat_dispatch_internal_error'
  | 'runtime_task_notification_claim_rejected'
  | 'chat_session_dispatch_cancelled'
  | 'chat_session_dispatch_in_progress'
  | 'chat_session_dispatch_replay_diverged'
  | 'chat_session_transcript_owner_unavailable'
  | 'chat_session_core_route_unsupported'
  | 'assistant_turn_terminal_commit_failed'
  | ChatCoreToolAuthorityAdmissionErrorCode

export type ChatDispatchAdmissionFailure = {
  ok: false
  errorCode: ChatDispatchAdmissionErrorCode
  errorMessage: string
  assistantResponseText: string
}

export const chatDispatchTerminalProjectionResults = new WeakSet<object>()

export function markChatDispatchTerminalProjection<T extends object>(result: T, emitted: boolean): T {
  if (emitted) chatDispatchTerminalProjectionResults.add(result)
  return result
}

export function wasChatDispatchTerminalProjected(result: unknown) {
  return !!result && typeof result === 'object' && chatDispatchTerminalProjectionResults.has(result)
}

export function cancelledChatDispatchResult(
  assistantResponseText = '',
): ChatDispatchAdmissionFailure {
  return {
    ok: false,
    errorCode: 'chat_session_dispatch_cancelled',
    errorMessage: 'The provider dispatch was cancelled before completion.',
    assistantResponseText,
  }
}

export function rejectedRuntimeTaskNotificationClaimResult(): ChatDispatchAdmissionFailure {
  return {
    ok: false,
    errorCode: 'runtime_task_notification_claim_rejected',
    errorMessage: 'The runtime task notification claim is missing, expired, or outside this chat scope.',
    assistantResponseText: '',
  }
}

export function awaitAbortableChatDispatchStep<T>(
  operation: PromiseLike<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (!signal) return Promise.resolve(operation)
  if (signal.aborted) return Promise.resolve(undefined)

  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false
    const cleanup = () => signal.removeEventListener('abort', handleAbort)
    const settle = (callback: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      callback()
    }
    const handleAbort = () => settle(() => resolve(undefined))

    signal.addEventListener('abort', handleAbort, { once: true })
    Promise.resolve(operation).then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    )
  })
}
