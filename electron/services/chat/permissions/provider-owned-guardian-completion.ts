// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'

import {
  createHarnessCore,
  InMemoryHarnessStorage,
  createHarnessSessionBranchSnapshot,
  type HarnessCore,
  type HarnessInputTokenEstimator,
  type HarnessToolResolver,
  type HarnessTurnInput,
  type HarnessStorage,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { providerVisionCapabilityAllowsImageAttempt } from '@shared/providers/providerVisionCapability'
import {
  createReasoningRuntimeConfig,
  type ReasoningRuntimeConfigPayload,
} from '@shared/runtime/reasoningRuntime'
import {
  isRetryableApprovalReviewerProviderCompletion,
  issueApprovalReviewerProviderTransportPolicy,
  normalizeApprovalReviewerProviderFailureCode,
  resolveApprovalReviewerProviderRuntimeOptions,
} from '../../providers/protocol/approval-reviewer-provider-transport-policy'
import {
  isIssuedHbsApprovalReviewerFinalOutputSchema,
} from '../../providers/protocol/provider-final-output-schema'
import { ProviderManager } from '../../ai/provider-manager'
import { resolveProviderPromptImageSupport } from '../../providers/capabilities/provider-vision-capability'
import type { ChatChunk, ChatMessage } from '../../ai/types'
import {
  createHbsHarnessApprovalReviewerToolResolver,
} from '../../harness/tool-bindings/approval-reviewer-tools'
import { projectHbsHarnessReasoningOptions } from '../../harness/model-adapters/harness-reasoning'
import {
  resolveHbsHarnessCoreInputTokenEstimator,
} from '../../harness/model-adapters/harness-model-adapter'
import { resolveMainDispatchContextWindowCapability } from '../../providers/capabilities/main-context-capability-resolution'
import {
  OPENAI_CODEX_PROVIDER,
  sameOpenAICodexModelId,
} from '../../providers/openai-codex/openai-codex-model-runtime'
import { defaultOpenAIChatToolReasoning } from '../../providers/openai-responses/model-policy'
import type { HbsApprovalReviewerOwnerSnapshot } from '../../tools/permissions/approval-review-turn-binding'
import type { ApprovalReviewPreparation } from '../../tools/permissions/approval-review-preparation'
import {
  issueHbsApprovalReviewerCompletionError,
  isHbsApprovalReviewerDecisionText,
  type HbsApprovalReviewerCompletionRequest,
} from '../../tools/permissions/approval-reviewer'

const APPROVAL_REVIEWER_FINALIZATION_MESSAGE = [
  '本次只读调查已结束。',
  '只返回符合所要求结构化输出格式的最终审批结果。',
  '这一步只收集判决，因此不提供工具；这不表示权限、运行时、沙箱或先前的工具不可用。',
  '根据前面的会话和对应工具结果判断，不再请求工具调用。',
].join(' ')

export type ProviderOwnedGuardianCompletionManager = Pick<
  ProviderManager,
  | 'configureForExecutionRoute'
  | 'getSessionProviderName'
  | 'acquireHarnessCoreSessionModelLease'
  | 'destroyAll'
>

export type ProviderOwnedGuardianCompletionManagerFactory =
  () => ProviderOwnedGuardianCompletionManager

export type ProviderOwnedGuardianCompletionInput =
  | Readonly<{
      kind: 'approval-reviewer'
      request: Readonly<HbsApprovalReviewerCompletionRequest>
    }>

interface NormalizedProviderOwnedGuardianCompletion {
  readonly kind: ProviderOwnedGuardianCompletionInput['kind']
  readonly requestId: string
  readonly attempt: number
  readonly reviewerOwner: Readonly<HbsApprovalReviewerOwnerSnapshot>
  readonly model?: string
  readonly systemPrompt: string
  readonly messages: ChatMessage[]
  readonly allowedTools: string[]
  readonly signal: AbortSignal
  readonly reasoningEffort?: HbsApprovalReviewerCompletionRequest['reasoningEffort']
  readonly finalOutputJsonSchema: HbsApprovalReviewerCompletionRequest['finalOutputJsonSchema']
  readonly reviewerReadOnlyEnvironment?: HbsApprovalReviewerCompletionRequest['reviewerReadOnlyEnvironment']
  readonly onProgress?: HbsApprovalReviewerCompletionRequest['onProgress']
}

function normalizeCompletion(
  input: Readonly<ProviderOwnedGuardianCompletionInput>,
): Readonly<NormalizedProviderOwnedGuardianCompletion> {
  return Object.freeze({
    kind: input.kind,
    requestId: input.request.requestId,
    attempt: input.request.attempt ?? 1,
    reviewerOwner: input.request.reviewerOwner,
    ...(input.request.model ? { model: input.request.model } : {}),
    systemPrompt: input.request.systemPrompt,
    messages: [{ role: 'user' as const, content: input.request.userPrompt }],
    allowedTools: [...input.request.allowedTools],
    signal: input.request.signal,
    ...(input.request.reasoningEffort
      ? { reasoningEffort: input.request.reasoningEffort }
      : {}),
    finalOutputJsonSchema: input.request.finalOutputJsonSchema,
    reviewerReadOnlyEnvironment: input.request.reviewerReadOnlyEnvironment,
    ...(input.request.onProgress ? { onProgress: input.request.onProgress } : {}),
  })
}

function guardianReasoningConfig(
  input: Readonly<Pick<NormalizedProviderOwnedGuardianCompletion, 'reasoningEffort' | 'reviewerOwner' | 'model'>>,
): Readonly<ReasoningRuntimeConfigPayload> | undefined {
  const effort = input.reasoningEffort
  if (!effort) return undefined
  const executionRoute = input.reviewerOwner.executionRoute
  const providerConfig = input.reviewerOwner.providerConfig
  const tier = effort === 'none'
    ? 'off'
    : effort === 'minimal' || effort === 'low'
      ? 'low'
      : effort === 'medium' ? 'mid'
        : effort === 'high' ? 'high' : 'max'
  const resolved = createReasoningRuntimeConfig({
    backendType: executionRoute.backendType,
    provider: providerConfig.provider,
    apiProvider: executionRoute.kind === 'direct_model'
      ? executionRoute.providerId
      : undefined,
    model: input.model ?? executionRoute.modelId ?? providerConfig.model,
    tier,
  })
  const exactCodexEffort = [
    'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
  ].includes(effort)
    ? effort as NonNullable<ReasoningRuntimeConfigPayload['codexReasoningLevel']>
    : undefined
  return Object.freeze({
    ...resolved,
    ...(exactCodexEffort ? { codexReasoningLevel: exactCodexEffort } : {}),
  })
}

function createDefaultManager(): ProviderOwnedGuardianCompletionManager {
  return new ProviderManager({
    approvalReviewerProviderTransportPolicy:
      issueApprovalReviewerProviderTransportPolicy(),
  })
}

function providerFailure(
  code: unknown,
  input: Readonly<{
    recoveryRetryable?: unknown
    httpStatus?: number
    providerCode?: unknown
    errorType?: unknown
  }> = {},
): Error {
  const failureCode = normalizeApprovalReviewerProviderFailureCode(code)
  return issueHbsApprovalReviewerCompletionError({
    phase: 'provider_completion',
    code: failureCode ?? 'hbs_approval_reviewer_provider_failed',
    retryable: isRetryableApprovalReviewerProviderCompletion({
      code: failureCode,
      recoveryRetryable: input.recoveryRetryable,
    }),
    ...(input.httpStatus === undefined ? {} : { httpStatus: input.httpStatus }),
    ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
    ...(input.errorType === undefined ? {} : { errorType: input.errorType }),
  })
}

function chatChunkProviderFailure(chunk: Readonly<ChatChunk>): Error {
  if (chunk.type !== 'error') {
    return providerFailure('hbs_approval_reviewer_provider_failed')
  }
  const recoveryDetails = chunk.recoveryPolicy?.details
  return providerFailure(chunk.code, {
    recoveryRetryable: chunk.recoveryPolicy?.retryable,
    ...(chunk.status === undefined ? {} : { httpStatus: chunk.status }),
    ...(recoveryDetails?.providerCode === undefined
      ? {} : { providerCode: recoveryDetails.providerCode }),
    ...(recoveryDetails?.providerErrorType === undefined
      ? {} : { errorType: recoveryDetails.providerErrorType }),
  })
}

type GuardianCoreContextWindowCapability = ReturnType<
  typeof resolveMainDispatchContextWindowCapability
>
type ResolvedGuardianCoreVisionSupport = ReturnType<typeof resolveProviderPromptImageSupport>
type GuardianCoreVisionSupport = Readonly<{
  capability: ResolvedGuardianCoreVisionSupport['capability']
  mediaTypes?: Readonly<NonNullable<ResolvedGuardianCoreVisionSupport['mediaTypes']>>
}>

function guardianCoreModelId(input: Readonly<{
  completion: Readonly<Pick<NormalizedProviderOwnedGuardianCompletion, 'reviewerOwner' | 'model'>>
  executionRoute: Readonly<HbsApprovalReviewerOwnerSnapshot['executionRoute']>
}>): string | undefined {
  return input.completion.model
    ?? input.executionRoute.modelId
    ?? input.completion.reviewerOwner.providerConfig.model
}

function resolveGuardianCoreContextWindowCapability(input: Readonly<{
  completion: Readonly<Pick<NormalizedProviderOwnedGuardianCompletion, 'reviewerOwner' | 'model'>>
  executionRoute: Readonly<HbsApprovalReviewerOwnerSnapshot['executionRoute']>
}>): GuardianCoreContextWindowCapability {
  const providerConfig = input.completion.reviewerOwner.providerConfig
  const modelId = guardianCoreModelId(input)
  const canonicalBaseUrl = resolveProviderRouteBaseUrl(
    input.executionRoute.providerId,
    providerConfig.baseUrl,
  )
  const configuredInputCapacity = providerConfig.model === modelId
    && Number.isSafeInteger(providerConfig.contextWindowTokens)
    && (providerConfig.contextWindowTokens ?? 0) > 0
    ? providerConfig.contextWindowTokens
    : undefined
  const resolved = resolveMainDispatchContextWindowCapability({
    protocolConfig: providerConfig,
    executionRoute: input.executionRoute,
    modelId,
    canonicalBaseUrl,
    ...(modelId === undefined || configuredInputCapacity === undefined
      ? {}
      : { endpointScopedOverrides: { [modelId]: configuredInputCapacity } }),
  })
  return Object.freeze({
    ...resolved,
    ...(resolved.identity === undefined
      ? {} : { identity: Object.freeze({ ...resolved.identity }) }),
  })
}

function resolveGuardianCoreVisionSupport(input: Readonly<{
  completion: Readonly<Pick<NormalizedProviderOwnedGuardianCompletion, 'reviewerOwner' | 'model'>>
  executionRoute: Readonly<HbsApprovalReviewerOwnerSnapshot['executionRoute']>
}>): GuardianCoreVisionSupport {
  const providerConfig = input.completion.reviewerOwner.providerConfig
  const modelId = guardianCoreModelId(input)
  const capturedOverridesApply = Boolean(
    modelId
    && providerConfig.model
    && (
      providerConfig.provider === OPENAI_CODEX_PROVIDER
        ? sameOpenAICodexModelId(providerConfig.model, modelId)
        : providerConfig.model === modelId
    ),
  )
  const resolved = resolveProviderPromptImageSupport({
    enabled: true,
    provider: providerConfig.provider,
    model: modelId,
    endpoint: resolveProviderRouteBaseUrl(
      input.executionRoute.providerId,
      providerConfig.baseUrl,
    ),
    capabilityOverride: capturedOverridesApply
      ? providerConfig.visionCapabilityOverride
      : undefined,
    mediaTypesOverride: capturedOverridesApply
      ? providerConfig.visionMediaTypesOverride
      : undefined,
  })
  return Object.freeze({
    capability: resolved.capability,
    ...(resolved.mediaTypes === undefined
      ? {} : { mediaTypes: Object.freeze([...resolved.mediaTypes]) }),
  })
}

function knownGuardianCoreInputCapacityTokens(
  capability: Readonly<GuardianCoreContextWindowCapability>,
): number | undefined {
  return capability.status === 'known' && capability.tokens > 0
    ? capability.tokens
    : undefined
}

function filterGuardianCoreAllowedTools(
  allowedTools: readonly string[],
  visionSupport: Readonly<GuardianCoreVisionSupport>,
): readonly string[] {
  const viewImageSupported = providerVisionCapabilityAllowsImageAttempt(visionSupport.capability)
    && (visionSupport.mediaTypes?.length ?? 0) > 0
  return Object.freeze(allowedTools.filter((toolName) => (
    toolName !== 'view_image' || viewImageSupported
  )))
}

function requireGuardianCoreInputTokenEstimator(
  manager: ProviderOwnedGuardianCompletionManager,
  sessionId: string,
): Readonly<HarnessInputTokenEstimator> {
  const inputTokenEstimator = resolveHbsHarnessCoreInputTokenEstimator(
    manager.getSessionProviderName(sessionId),
  )
  if (!inputTokenEstimator) {
    throw providerFailure('hbs_approval_reviewer_provider_failed')
  }
  return inputTokenEstimator
}

function incompleteReviewerResponse(): Error {
  return issueHbsApprovalReviewerCompletionError({
    phase: 'response_collection',
    code: 'hbs_approval_reviewer_response_incomplete',
    retryable: false,
  })
}

async function runCompletedCoreTurn(input: Readonly<{
  core: HarnessCore
  turn: Readonly<HarnessTurnInput>
  requireFinalOutput?: boolean
  collectTextOutput?: boolean
  onProgress?: HbsApprovalReviewerCompletionRequest['onProgress']
  finalizing?: boolean
}>): Promise<string | undefined> {
  let response: string | undefined
  let textResponse = ''
  let completed = false
  let responseObserved = false
  for await (const event of input.core.runTurn(input.turn)) {
    if (event.type === 'model_started') {
      responseObserved = false
      if (input.collectTextOutput) textResponse = ''
      input.onProgress?.({ stage: input.finalizing ? 'finalizing' : 'sampling', modelStepStarted: true,
        modelUsage: { modelRequestId: event.requestId, phase: input.finalizing ? 'finalizing' : 'sampling' } })
    } else if (!responseObserved && ['text_delta', 'reasoning_delta', 'tool_call_delta', 'tool_call', 'provider_activity', 'usage', 'final_output'].includes(event.type)) {
      responseObserved = true
      input.onProgress?.({ responseObserved: true })
    }
    if (event.type === 'usage') {
      input.onProgress?.({ modelUsage: { modelRequestId: event.requestId, phase: input.finalizing ? 'finalizing' : 'sampling', tokens: event.usage, final: event.final === true } })
    }
    if (event.type === 'final_output') {
      response = event.output.canonicalJson
    } else if (event.type === 'text_delta' && input.collectTextOutput === true) {
      textResponse += event.delta
    } else if (event.type === 'turn_failed') {
      throw providerFailure(event.code, { recoveryRetryable: event.retryable })
    } else if (event.type === 'turn_cancelled') {
      throw new Error('guardian_provider_aborted')
    } else if (event.type === 'turn_completed') {
      if (event.finishReason !== 'stop' || event.outcome !== undefined) throw incompleteReviewerResponse()
      completed = true
    }
  }
  if (!completed || (input.requireFinalOutput === true && response === undefined)) {
    throw incompleteReviewerResponse()
  }
  if (response !== undefined) return response
  return input.collectTextOutput === true && textResponse.trim()
    ? textResponse
    : undefined
}

async function completeApprovalReviewerThroughHarnessCore(input: Readonly<{
  completion: Readonly<NormalizedProviderOwnedGuardianCompletion>
  manager: ProviderOwnedGuardianCompletionManager
  sessionId: string
  executionRoute: Readonly<HbsApprovalReviewerOwnerSnapshot['executionRoute']>
  contextWindowCapability: Readonly<GuardianCoreContextWindowCapability>
  visionSupport: Readonly<GuardianCoreVisionSupport>
  reasoningConfig?: Readonly<ReasoningRuntimeConfigPayload>
  cacheIdentity?: string
  storage?: HarnessStorage
  observeHistoryPortability?: (portable: boolean) => void
}>): Promise<string> {
  if (!isIssuedHbsApprovalReviewerFinalOutputSchema(
    input.completion.finalOutputJsonSchema,
  ) || input.completion.finalOutputJsonSchema.owner !== 'approval-reviewer') {
    throw issueHbsApprovalReviewerCompletionError({
      phase: 'response_collection',
      code: 'hbs_approval_reviewer_response_schema_invalid',
      retryable: false,
    })
  }
  const reviewerReadOnlyEnvironment = input.completion.reviewerReadOnlyEnvironment
  if (!reviewerReadOnlyEnvironment) {
    throw issueHbsApprovalReviewerCompletionError({
      phase: 'response_collection',
      code: 'hbs_approval_reviewer_environment_unavailable',
      retryable: false,
    })
  }
  const inputTokenEstimator = requireGuardianCoreInputTokenEstimator(
    input.manager,
    input.sessionId,
  )
  const investigationTurnId = `${input.completion.requestId}:attempt:${input.completion.attempt}:approval-reviewer-investigation`
  const finalizationTurnId = `${input.completion.requestId}:attempt:${input.completion.attempt}:approval-reviewer-finalization`
  const allowedTools = filterGuardianCoreAllowedTools(
    input.completion.allowedTools,
    input.visionSupport,
  )
  const lease = input.manager.acquireHarnessCoreSessionModelLease({
    sessionId: input.sessionId,
    executionRoute: input.executionRoute,
    model: input.completion.model ?? input.executionRoute.modelId,
  })
  try {
    if (!lease.model) {
      throw chatChunkProviderFailure(lease.error ?? Object.freeze({
        type: 'error' as const,
        content: 'Raw Harness model unavailable.',
        code: 'harness_core_raw_model_unavailable',
      }))
    }
    // Chat Completions reconstructs its request entirely from Core messages.
    // Responses/OAuth replay journals are private to their Provider instance.
    input.observeHistoryPortability?.(lease.toolCallReferenceProtocol === 'openai-compatible')
    if (allowedTools.length > 0 && lease.model.capabilities?.toolCalls !== true) {
      throw providerFailure('provider_tool_preparation_failed')
    }
    const investigationToolResolver = createHbsHarnessApprovalReviewerToolResolver({
      sessionId: input.sessionId,
      turnId: investigationTurnId,
      allowedTools,
      ...(input.visionSupport.mediaTypes === undefined
        ? {}
        : { providerImageMediaTypes: input.visionSupport.mediaTypes }),
      environment: reviewerReadOnlyEnvironment,
    })
    const resolveTools: HarnessToolResolver = async (context) => {
      if (context.sessionId === input.sessionId && context.turnId === finalizationTurnId) return Object.freeze([])
      const tools = await investigationToolResolver(context)
      return Object.freeze(tools.map(tool => Object.freeze({ ...tool, execute: async (request: Parameters<typeof tool.execute>[0]) => {
        input.completion.onProgress?.({ stage: 'investigating', toolStarted: true })
        return await tool.execute(request)
      } })))
    }
    const core = createHarnessCore({
      model: lease.model,
      storage: input.storage,
      compactor: null,
      inputTokenEstimator,
      resolveTools,
      config: {
        transcript: {
          maxAssistantTextCharacters: null,
          maxAssistantReasoningCharacters: null,
        },
        retry: { maxAttempts: 1 },
        toolLoop: { maxToolResultImageSourceBytes: null },
      },
    })
    const toolDefault = allowedTools.length > 0 && !input.completion.reasoningEffort
      ? defaultOpenAIChatToolReasoning(input.completion.reviewerOwner.providerConfig, guardianCoreModelId(input))
      : undefined
    const reasoning = toolDefault ?? projectHbsHarnessReasoningOptions(input.reasoningConfig)
    input.completion.onProgress?.({ reasoningEffort: reasoning?.enabled === false || reasoning?.effort === 'none' ? 'off'
      : reasoning?.effort ?? 'provider_default' })
    const inputCapacityTokens = knownGuardianCoreInputCapacityTokens(
      input.contextWindowCapability,
    )
    const turnRuntimeOptions = {
      ...(inputCapacityTokens === undefined ? {} : { inputCapacityTokens }),
      automaticTokenCompaction: input.contextWindowCapability.status === 'known',
      ...(reasoning === undefined ? {} : { reasoning }),
      signal: input.completion.signal,
    }
    const supportsStructuredFinalOutput = lease.model.capabilities?.finalOutputJsonSchema === true
    // A capable Provider can investigate and decide in one Core turn, as the
    // Codex reviewer does. Only use an answer-only step when a non-structured
    // Provider has finished investigating without a usable decision.
    let response = await runCompletedCoreTurn({
      core,
      requireFinalOutput: supportsStructuredFinalOutput,
      collectTextOutput: !supportsStructuredFinalOutput,
      onProgress: input.completion.onProgress,
      turn: {
        sessionId: input.sessionId,
        ...(input.cacheIdentity ? { cacheIdentity: input.cacheIdentity } : {}),
        turnId: investigationTurnId,
        modelId: input.completion.model ?? input.executionRoute.modelId,
        systemPrompt: input.completion.systemPrompt,
        message: Object.freeze(input.completion.messages.map((message) => Object.freeze({
          type: 'text' as const,
          text: message.content,
        }))),
        ...(supportsStructuredFinalOutput
          ? { finalOutput: Object.freeze({ name: input.completion.finalOutputJsonSchema.name, jsonSchema: input.completion.finalOutputJsonSchema.schema, toolMode: 'available' as const }) }
          : {}),
        ...turnRuntimeOptions,
      },
    })
    if (!supportsStructuredFinalOutput && response !== undefined && !isHbsApprovalReviewerDecisionText(response)) response = undefined
    if (response === undefined) response = await runCompletedCoreTurn({
      core,
      requireFinalOutput: supportsStructuredFinalOutput,
      collectTextOutput: !supportsStructuredFinalOutput,
      onProgress: input.completion.onProgress,
      finalizing: true,
      turn: {
        sessionId: input.sessionId,
        ...(input.cacheIdentity ? { cacheIdentity: input.cacheIdentity } : {}),
        turnId: finalizationTurnId,
        modelId: input.completion.model ?? input.executionRoute.modelId,
        systemPrompt: input.completion.systemPrompt,
        message: Object.freeze([Object.freeze({
          type: 'text' as const,
          text: APPROVAL_REVIEWER_FINALIZATION_MESSAGE,
        })]),
        ...(supportsStructuredFinalOutput
          ? {
              finalOutput: Object.freeze({
                name: input.completion.finalOutputJsonSchema.name,
                jsonSchema: input.completion.finalOutputJsonSchema.schema,
              }),
            }
          : {}),
        ...turnRuntimeOptions,
      },
    })
    if (response === undefined) throw incompleteReviewerResponse()
    return response
  } finally {
    lease.release()
  }
}

interface PreparedGuardian {
  readonly providerId: string
  readonly manager: ProviderOwnedGuardianCompletionManager
  readonly sessionId: string
  readonly parentSessionId: string
  readonly key: string
  readonly storage: InMemoryHarnessStorage
  readonly lifetime: AbortController
  readonly preparationMs: number
  readonly contextWindowCapability: GuardianCoreContextWindowCapability
  readonly visionSupport: GuardianCoreVisionSupport
  readonly reasoningConfig?: Readonly<ReasoningRuntimeConfigPayload>
  busy: boolean
  committed: HarnessSessionSnapshot | null
  contract?: string
  portableHistory: boolean
}

/** One Main owner, with one idle/active trunk per admitted parent boundary. */
export function createProviderOwnedGuardianCompletionOwner(options: Readonly<{
  managerFactory?: ProviderOwnedGuardianCompletionManagerFactory
  nonce?: string
}> = {}) {
  const trunks = new Map<string, PreparedGuardian>()
  const resources = new Set<PreparedGuardian>()
  let closed = false

  const configuration = (input: ApprovalReviewPreparation, model?: string, reasoningEffort?: string) => {
    const modelId = model ?? input.reviewerOwner.executionRoute.modelId ?? input.reviewerOwner.providerConfig.model
    const completion = { reviewerOwner: input.reviewerOwner, ...(modelId ? { model: modelId } : {}) }
    const executionRoute = input.reviewerOwner.executionRoute
    const selected = resolveApprovalReviewerProviderRuntimeOptions({ executionRoute, providerConfig: input.reviewerOwner.providerConfig })
    const reasoningConfig = reasoningEffort
      ? guardianReasoningConfig({ ...completion, reasoningEffort })
      : selected.reasoningConfig
    const contextWindowCapability = resolveGuardianCoreContextWindowCapability({ completion, executionRoute })
    const visionSupport = resolveGuardianCoreVisionSupport({ completion, executionRoute })
    const key = createHash('sha256').update(JSON.stringify({ scope: input.reuseScope,
      owner: input.reviewerOwner.digest, config: input.reviewerOwner.providerConfig,
      model: modelId, reasoningConfig, contextWindowCapability, visionSupport })).digest('hex')
    return { key, reasoningConfig, contextWindowCapability, visionSupport }
  }
  const dispose = (entry: PreparedGuardian) => {
    if (!resources.delete(entry)) return
    entry.lifetime.abort()
    entry.committed = null
    if (trunks.get(entry.parentSessionId) === entry) trunks.delete(entry.parentSessionId)
    entry.manager.destroyAll()
  }
  const cancelSession = (sessionId: string) => {
    for (const entry of [...resources]) if (entry.parentSessionId === sessionId) dispose(entry)
  }
  const cancelAll = () => { for (const entry of [...resources]) dispose(entry) }
  const create = (input: ApprovalReviewPreparation, config: ReturnType<typeof configuration>) => {
    if (closed) throw new Error('guardian_completion_owner_closed')
    const started = performance.now()
    const manager = options.managerFactory?.() ?? createDefaultManager()
    const sessionId = `approval-reviewer:${options.nonce ?? randomUUID()}:${randomUUID()}`
    try {
      manager.configureForExecutionRoute(input.reviewerOwner.executionRoute, { providerConfig: input.reviewerOwner.providerConfig, sessionId })
      const entry: PreparedGuardian = { ...config, manager, sessionId, parentSessionId: input.sessionId,
        providerId: input.reviewerOwner.executionRoute.providerId,
        storage: new InMemoryHarnessStorage(), lifetime: new AbortController(),
        preparationMs: Math.max(0, Math.round(performance.now() - started)), busy: false, committed: null, portableHistory: false }
      resources.add(entry)
      return entry
    } catch (error) { manager.destroyAll(); throw error }
  }
  const compatible = (input: ApprovalReviewPreparation, config: ReturnType<typeof configuration>) => {
    const entry = trunks.get(input.sessionId)
    if (entry && entry.key !== config.key) cancelSession(input.sessionId)
    return trunks.get(input.sessionId)
  }

  return Object.freeze({
    prewarm(input: ApprovalReviewPreparation): void {
      if (closed) return
      if (input.reviewerOwner.providerConfig.protocolAdapterId) { cancelSession(input.sessionId); return }
      const config = configuration(input)
      if (compatible(input, config)) return
      trunks.set(input.sessionId, create(input, config))
    },
    async complete(rawInput: Readonly<ProviderOwnedGuardianCompletionInput>): Promise<string> {
      const input = normalizeCompletion(rawInput)
      if (closed || input.signal.aborted) throw new Error('guardian_provider_aborted')
      const scoped = rawInput.request.reuseScope !== undefined
      const preparation: ApprovalReviewPreparation = { sessionId: rawInput.request.sessionId, reviewerOwner: input.reviewerOwner,
        reuseScope: rawInput.request.reuseScope ?? { bindingDigest: randomUUID(), permissionDigest: randomUUID(), workspaceRoot: input.reviewerReadOnlyEnvironment?.workspaceRoot ?? '' } }
      const config = configuration(preparation, input.model, input.reasoningEffort)
      let existing = scoped ? compatible(preparation, config) : undefined
      const contract = createHash('sha256').update(JSON.stringify([input.systemPrompt, input.allowedTools, input.finalOutputJsonSchema])).digest('hex')
      if (existing?.contract && existing.contract !== contract) { cancelSession(preparation.sessionId); existing = undefined }
      const entry = existing && !existing.busy ? existing : create(preparation, config)
      entry.contract = contract
      const ephemeral = !scoped || Boolean(existing?.busy)
      if (scoped && !existing) trunks.set(preparation.sessionId, entry)
      entry.busy = true
      const controller = new AbortController()
      const abort = () => controller.abort()
      input.signal.addEventListener('abort', abort, { once: true })
      entry.lifetime.signal.addEventListener('abort', abort, { once: true })
      if (input.signal.aborted || entry.lifetime.signal.aborted) abort()
      let reusable = false
      try {
        let sessionMode: 'isolated' | 'fork' | 'warm' | 'cold' = ephemeral && scoped ? 'isolated' : existing ? 'warm' : 'cold'
        const source = existing?.busy && ephemeral && existing.portableHistory ? existing.committed : null
        if (source && source.messages.length > 0) {
          // Only the last completed snapshot is visible here. The active Core
          // store and transport consumer remain owned by the busy trunk.
          try {
            const snapshot = createHarnessSessionBranchSnapshot({ snapshot: source,
              boundaryMessageId: source.messages.at(-1)!.id, targetSessionId: entry.sessionId, createdAt: Date.now() })
            await entry.storage.importSession({ snapshot, expectedSource: { kind: 'absent' }, signal: controller.signal })
            entry.committed = snapshot
            sessionMode = 'fork'
          } catch {
            // The local cache is optional. Atomic import left an empty isolated
            // instance, which still receives the current full action/evidence.
            entry.committed = null
          }
        }
        if (controller.signal.aborted) throw new Error('guardian_provider_aborted')
        input.onProgress?.({ stage: 'preparing', sessionMode,
          preparationMs: entry.preparationMs, reusedTurns: entry.committed?.turns.length ?? 0 })
        const response = await completeApprovalReviewerThroughHarnessCore({
          completion: { ...input, signal: controller.signal }, manager: entry.manager, sessionId: entry.sessionId,
          ...(sessionMode === 'fork' && existing ? { cacheIdentity: existing.sessionId } : {}),
          executionRoute: input.reviewerOwner.executionRoute, storage: entry.storage,
          contextWindowCapability: entry.contextWindowCapability, visionSupport: entry.visionSupport,
          ...(entry.reasoningConfig === undefined ? {} : { reasoningConfig: entry.reasoningConfig }),
          observeHistoryPortability: portable => { entry.portableHistory = portable },
        })
        if (controller.signal.aborted) throw new Error('guardian_provider_aborted')
        if (isHbsApprovalReviewerDecisionText(response)) {
          const snapshot = await entry.storage.load(entry.sessionId)
          if (controller.signal.aborted) throw new Error('guardian_provider_aborted')
          if (snapshot && snapshot.turns.every(turn => turn.status !== 'running')) {
            entry.committed = snapshot
            reusable = true
          }
        }
        return response
      } catch (error) {
        if (entry.lifetime.signal.aborted && !input.signal.aborted) throw issueHbsApprovalReviewerCompletionError({
          phase: 'response_collection', code: 'hbs_approval_reviewer_binding_changed', retryable: false,
        })
        throw error
      } finally {
        input.signal.removeEventListener('abort', abort)
        entry.lifetime.signal.removeEventListener('abort', abort)
        entry.busy = false
        if (!reusable || ephemeral || controller.signal.aborted) dispose(entry)
      }
    },
    cancelSession,
    cancelAll,
    cancelProvider(providerId: string): void { for (const entry of [...resources]) if (entry.providerId === providerId) dispose(entry) },
    close(): void { closed = true; cancelAll() },
  })
}

/** Isolated seam used by consumers that deliberately do not retain a parent owner. */
export async function completeProviderOwnedGuardianSampling(
  rawInput: Readonly<ProviderOwnedGuardianCompletionInput>,
  options: Readonly<{ managerFactory?: ProviderOwnedGuardianCompletionManagerFactory; nonce?: string }> = {},
): Promise<string> {
  const owner = createProviderOwnedGuardianCompletionOwner(options)
  try { return await owner.complete(rawInput) } finally { owner.close() }
}
