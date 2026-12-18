// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '../../chat/workbenchMessageProtocol'
import {
  normalizeRuntimeContextBudgetMetadata,
  normalizeContextCompactionFold,
  type MessageContextCompactionFold,
  type RuntimeContextBudgetMetadata,
} from '../../providers/messageMetadata'
import {
  buildContextWindowCapabilityIdentity,
  type ContextWindowCapability,
  type ContextWindowCapabilityIdentity,
} from '../../providers/modelCapabilities'
import type {
  ProviderUsageAnchorMode,
  ProviderVisibleContextAnchorSource,
} from './providerVisibleContextAccounting'

/**
 * Provider 上下文显示值的唯一锚点解析。
 *
 * 显示值锚定在「最近一次真实 provider usage」上，
 * 只对锚之后新增的消息做增量估算。发送前估算（stage='request'）不是事实，
 * 它只在整段历史里没有任何可用 usage 锚时兜底，否则新回合的发送前估算会覆盖
 * 上一回合的真实 usage，制造出数字来回跳变的锯齿。
 */
export type ProviderVisibleContextAnchorStage = 'usage' | 'request'

export interface ProviderVisibleContextAnchor {
  /** 锚定的 token 数；增量段需在此基础上累加。 */
  tokens: number
  mode: ProviderUsageAnchorMode
  countSource: ProviderVisibleContextAnchorSource
  stage: ProviderVisibleContextAnchorStage
  /** 锚所在消息在被扫描数组中的下标。 */
  index: number
  /**
   * 锚消息自身是否要计入增量。
   * `current_request_input` usage 锚只包含生成前的输入，助手输出仍需计入；
   * request 锚是发送前估算，那时助手内容尚未产生，故要计入。
   */
  includeAnchorMessageInDelta: boolean
}

export interface ProviderVisibleContextAnchorIdentity {
  modelId?: string
  backendType?: string
  contextWindowIdentity?: ContextWindowCapabilityIdentity
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeUsageTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined
}

/**
 * 只接受 provider 明确标注为「当前请求输入上下文」的 telemetry。
 * generic total/input/output 可能是累计账单、包含输出或隐藏 reasoning，
 * 不得被重新解释为 prompt anchor。
 */
export function resolveProviderUsageAnchorTokens(
  providerUsage: unknown,
): number | undefined {
  if (
    !isRecord(providerUsage)
    || providerUsage.scope !== 'request'
    || providerUsage.liveContextSemantics !== 'current_request_input'
  ) {
    return undefined
  }
  return normalizeUsageTokenCount(providerUsage.liveContextTokens)
}

export function providerUsageMatchesContextWindowIdentity(
  providerUsage: unknown,
  identity: ContextWindowCapabilityIdentity | undefined,
): boolean {
  if (!isRecord(providerUsage) || !identity) return false
  const provider = typeof providerUsage.provider === 'string' ? providerUsage.provider.trim() : ''
  const model = typeof providerUsage.model === 'string' ? providerUsage.model.trim() : ''
  return (!provider || provider === identity.provider)
    && (!model || model === identity.model)
}

/**
 * 判定一条消息是否使更早的 usage 锚失效。
 * 压缩折叠、上下文重试都会重写 provider 可见历史，之前测得的 usage 不再描述
 * 当前要发送的上下文。
 */
export function messageInvalidatesPriorProviderUsageAnchor(message: ChatMessage): boolean {
  const hasContextCompactionSegment = message.segments?.some(
    (segment) => segment.type === 'context-compaction' && isRecord(segment.fold),
  ) ?? false
  const meta = message.meta
  if (!meta || typeof meta !== 'object') {
    return hasContextCompactionSegment
  }

  if (isRecord(meta.contextCompactionFold)) {
    return true
  }
  if (isRecord(meta.contextCompaction)) {
    return true
  }
  if (Array.isArray(meta.contextCompactionFolds) && meta.contextCompactionFolds.some(isRecord)) {
    return true
  }
  if (Array.isArray(meta.contextCompactions) && meta.contextCompactions.some(isRecord)) {
    return true
  }
  if (hasContextCompactionSegment) {
    return true
  }

  const dispatchRecord = meta.providerDispatchRecord
  const contextAccounting = meta.contextAccounting
  if (
    isRecord(contextAccounting)
    && (
      contextAccounting.stage === 'context_retry'
      || contextAccounting.compacted === true
      || contextAccounting.contextRetryUsed === true
    )
  ) {
    return true
  }
  return isRecord(dispatchRecord)
    && (dispatchRecord.compacted === true || dispatchRecord.contextRetryUsed === true)
}

type MessageAnchorCandidate = Omit<ProviderVisibleContextAnchor, 'index'>

function isOfficialGoogleVertexRouteIdentity(
  identity: ContextWindowCapabilityIdentity,
): boolean {
  return identity.provider === 'google-vertex'
    && identity.backendType === 'native_agent'
    && identity.productRoute === 'google-vertex'
    && /^ep_[0-9a-f]{16}$/.test(identity.endpointFingerprint)
}

/**
 * Validates whether a persisted message identity describes the same effective
 * model route as the current capability selection:
 * 1. Official Google Vertex AI credentials embed per-credential GCP `project_id`
 *    in their OpenAPI URL while targeting the identical Google publisher model
 *    and Model Garden limits (relays are prohibited on `google-vertex`).
 * 2. Persisted `modelVersion` reflects whichever catalog source discovered the
 *    model when that turn ran (e.g. `maintained_catalog` `release_date`
 *    `"2026-10-13"`, Vertex Model Garden `versionId` `"001"`, Codex client
 *    catalog `"0.160.0"`, or an unpinned `model` placeholder). Once `provider`,
 *    `backendType`, `productRoute`, compatible endpoint, and `model` match,
 *    catalog-source version metadata differences do not invalidate historical
 *    usage anchors or trigger route-conflict fail-closed windows.
 */
export function providerVisibleContextIdentityCompatible(
  actual: ContextWindowCapabilityIdentity | null | undefined,
  expected: ContextWindowCapabilityIdentity | null | undefined,
): boolean {
  if (!actual || !expected) return false
  if (
    actual.provider !== expected.provider
    || actual.backendType !== expected.backendType
    || actual.productRoute !== expected.productRoute
    || actual.model !== expected.model
  ) {
    return false
  }
  return actual.endpointFingerprint === expected.endpointFingerprint
    || (isOfficialGoogleVertexRouteIdentity(actual) && isOfficialGoogleVertexRouteIdentity(expected))
}

/**
 * 从单条助手消息里读出锚候选。identity 显式冲突（换模型/换后端）时拒绝，
 * 身份完整时锚为权威值，否则只作为下限。
 */
export function providerContextAccountingAnchorForMessage(
  message: ChatMessage,
  identity: ProviderVisibleContextAnchorIdentity,
  purpose: 'planning' | 'display' = 'planning',
): MessageAnchorCandidate | undefined {
  const accounting = message.meta?.contextAccounting
  if (!isRecord(accounting) || accounting.source !== 'chat_handler') {
    return undefined
  }
  const stage = typeof accounting.stage === 'string' ? accounting.stage : ''
  const messageModelId = typeof accounting.model === 'string' ? accounting.model.trim() : ''
  const currentModelId = typeof identity.modelId === 'string' ? identity.modelId.trim() : ''
  const messageBackendType = typeof accounting.backendType === 'string' ? accounting.backendType.trim() : ''
  const currentBackendType = typeof identity.backendType === 'string' ? identity.backendType.trim() : ''
  if (messageModelId && currentModelId && messageModelId !== currentModelId) {
    return undefined
  }
  if (messageBackendType && currentBackendType && messageBackendType !== currentBackendType) {
    return undefined
  }
  const messageContextWindowIdentity = isRecord(accounting.contextWindowIdentity)
    ? buildContextWindowCapabilityIdentity(accounting.contextWindowIdentity)
    : undefined
  if (identity.contextWindowIdentity) {
    if (!providerVisibleContextIdentityCompatible(messageContextWindowIdentity, identity.contextWindowIdentity)) {
      return undefined
    }
  }
  const requestId = typeof accounting.requestId === 'string' ? accounting.requestId.trim() : ''
  const hasCompleteIdentity = Boolean(
    requestId
    && messageModelId
    && currentModelId
    && messageModelId === currentModelId
    && messageBackendType
    && currentBackendType
    && messageBackendType === currentBackendType
    && Boolean(identity.contextWindowIdentity)
    && providerVisibleContextIdentityCompatible(messageContextWindowIdentity, identity.contextWindowIdentity)
  )
  if (stage === 'usage') {
    const anchorTokens = normalizeUsageTokenCount(accounting.anchorTokens)
    const wholeAssistantDelta = accounting.assistantDeltaCoverage === 'whole_message'
    // The input is measured even if a tool loop or older record cannot locate
    // the assistant suffix. Planning still needs its conservative floor.
    const inputOnly = purpose === 'display' && hasCompleteIdentity && !wholeAssistantDelta
    return anchorTokens === undefined
      ? undefined
      : {
        tokens: anchorTokens,
        mode: hasCompleteIdentity && wholeAssistantDelta ? 'authoritative' : inputOnly ? 'measured_input_only' : 'floor',
        countSource: 'provider_usage',
        stage: 'usage',
        includeAnchorMessageInDelta: wholeAssistantDelta,
      }
  }
  if (stage === 'request') {
    const estimatedPromptTokens = normalizeUsageTokenCount(accounting.estimatedPromptTokens)
    return estimatedPromptTokens === undefined
      ? undefined
      : {
        tokens: estimatedPromptTokens,
        // request identity can prove which request was estimated, never that the
        // estimate was measured by the provider.
        mode: 'floor',
        countSource: 'request_estimate',
        stage: 'request',
        includeAnchorMessageInDelta: true,
      }
  }
  return undefined
}

export interface ProviderVisibleContextFixedOverhead {
  systemPromptTokens: number
  toolsSchemaTokens: number
}

/**
 * 读出主进程在最近一次派发时算好的固定开销（系统提示 + 工具 schema）。
 *
 * 这两块永远在 provider payload 里，但渲染进程没有装配它们的能力，自己重算既
 * 不可能也不该重算。主进程每次派发都会把结果写进 accounting/dispatch record，
 * 这里只是把它捡回来。
 *
 * 只在完全没有锚的兜底路径上使用：usage 锚与 request 锚的数值本身都已经包含了
 * 这两块，叠加就是重复计数。
 */
export function resolveProviderVisibleContextFixedOverhead(
  messages: readonly ChatMessage[],
  identity?: ProviderVisibleContextAnchorIdentity,
): ProviderVisibleContextFixedOverhead | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const meta = messages[index]?.meta
    if (!meta) continue
    for (const record of [meta.contextAccounting, meta.providerDispatchRecord]) {
      if (!isRecord(record)) continue
      if (identity?.modelId && record.model !== identity.modelId) continue
      if (identity?.backendType && record.backendType !== identity.backendType) continue
      if (identity?.contextWindowIdentity) {
        const recordIdentity = isRecord(record.contextWindowIdentity)
          ? buildContextWindowCapabilityIdentity(record.contextWindowIdentity)
          : undefined
        if (!providerVisibleContextIdentityCompatible(recordIdentity, identity.contextWindowIdentity)) continue
      }
      const systemPromptTokens = normalizeUsageTokenCount(record.systemPromptTokens)
      const toolsSchemaTokens = normalizeUsageTokenCount(record.toolsSchemaTokens)
      if (systemPromptTokens === undefined && toolsSchemaTokens === undefined) continue
      return {
        systemPromptTokens: systemPromptTokens ?? 0,
        toolsSchemaTokens: toolsSchemaTokens ?? 0,
      }
    }
  }
  return undefined
}

/** Returns the latest validated Main-authored budget snapshot for UI parity. */
export function resolveProviderVisibleRuntimeContextBudget(
  messages: readonly ChatMessage[],
  expectedCapability: ContextWindowCapability,
  expectedSelection?: {
    reasoningTier: 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'
    toolSurfacePlanMode: boolean
  },
): RuntimeContextBudgetMetadata | undefined {
  const expectedIdentity = expectedCapability.identity
  if (!expectedIdentity) return undefined
  const latest = resolveLatestRuntimeContextBudget(messages)
  if (!latest || !providerVisibleContextIdentityCompatible(latest.contextWindowIdentity, expectedIdentity)) {
    return undefined
  }
  if (expectedSelection && (
    latest.reasoningTier !== expectedSelection.reasoningTier
    || latest.toolSurfacePlanMode !== expectedSelection.toolSurfacePlanMode
  )) return undefined
  return latest
}

/**
 * A same-model Main snapshot on another endpoint/version means renderer catalog
 * state and the last actual dispatch disagree. Fail closed instead of showing
 * either numeric claim as if it described the current route.
 */
export function providerVisibleRuntimeContextBudgetConflictsWithCapability(
  messages: readonly ChatMessage[],
  expectedCapability: ContextWindowCapability,
): boolean {
  const expectedIdentity = expectedCapability.identity
  if (!expectedIdentity) return false
  const actualIdentity = resolveLatestRuntimeContextBudget(messages)?.contextWindowIdentity
  if (!actualIdentity) return false
  const sameLogicalSelection = actualIdentity.provider === expectedIdentity.provider
    && actualIdentity.backendType === expectedIdentity.backendType
    && actualIdentity.model === expectedIdentity.model
  return sameLogicalSelection
    && !providerVisibleContextIdentityCompatible(actualIdentity, expectedIdentity)
}

function resolveLatestRuntimeContextBudget(
  messages: readonly ChatMessage[],
): RuntimeContextBudgetMetadata | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const normalized = normalizeRuntimeContextBudgetMetadata(messages[index]?.meta?.runtimeContextBudget)
    if (normalized) return normalized
    if (messageInvalidatesPriorProviderUsageAnchor(messages[index])) break
  }
  return undefined
}

/** Read-only checkpoint projection; the original chat messages remain intact. */
export function resolveProviderVisibleCheckpointProjection(
  messages: readonly ChatMessage[],
): Readonly<{
  fold: MessageContextCompactionFold & { summary: string }
  tailMessages: readonly ChatMessage[]
  uncoveredMessages: readonly ChatMessage[]
  accountingMessages: readonly ChatMessage[]
}> | undefined {
  let latest: {
    fold: MessageContextCompactionFold & { summary: string }
    anchorIndex: number
    createdAt: number
    checkpointCreatedAt?: number
  } | undefined
  messages.forEach((message, anchorIndex) => {
    const meta = message.meta
    const candidates: unknown[] = [
      meta?.contextCompactionFold,
      ...(Array.isArray(meta?.contextCompactionFolds) ? meta.contextCompactionFolds : []),
      ...(message.segments?.flatMap((segment) => (
        segment.type === 'context-compaction' ? [segment.fold] : []
      )) ?? []),
    ]
    for (const candidate of candidates) {
      const fold = normalizeContextCompactionFold(candidate)
      // Only Core checkpoints define sourceMessageCount as a canonical prefix.
      if (!fold?.id?.startsWith('harness-core-context-compaction:') || !fold.summary) continue
      const createdAt = Date.parse(fold.createdAt ?? '')
      const comparableCreatedAt = Number.isFinite(createdAt) ? createdAt : message.timestamp
      if (latest && comparableCreatedAt < latest.createdAt) continue
      latest = {
        fold: { ...fold, summary: fold.summary },
        anchorIndex,
        createdAt: comparableCreatedAt,
        ...(Number.isFinite(createdAt) ? { checkpointCreatedAt: createdAt } : {}),
      }
    }
  })
  if (!latest) return undefined
  const { fold, anchorIndex, checkpointCreatedAt } = latest
  const sourceMessageCount = fold.sourceMessageCount
  const hasCanonicalBoundary = Number.isSafeInteger(sourceMessageCount) && sourceMessageCount! >= 0
  const uncoveredMessages = messages.filter((message, index) => (
    hasCanonicalBoundary && Number.isSafeInteger(message.historySequence)
      ? message.historySequence! > sourceMessageCount!
      // Manual completion is attached to the covered assistant. Automatic
      // live events can be on the currently generating assistant, whose
      // usage/output belongs after the checkpoint and must remain visible.
      : index > anchorIndex || fold.trigger !== 'manual' && index === anchorIndex
  ))
  const uncoveredIds = new Set(uncoveredMessages.map((message) => message.id))
  const tailMessages = fold.sourceProjection === 'tool_results' ? messages.map((message) => {
    if (uncoveredIds.has(message.id) || !message.toolCalls?.length) return message
    return { ...message, toolCalls: message.toolCalls.map((call) => ({ ...call, ...(call.result === undefined ? {} : { result: '[Tool result included in the retained summary.]' }) })) }
  }) : uncoveredMessages
  return {
    fold,
    tailMessages,
    uncoveredMessages,
    accountingMessages: tailMessages.map((message) => {
      const accounting = message.meta?.contextAccounting
      const observedAt = isRecord(accounting) ? accounting.observedAt : undefined
      // Message creation cannot date usage: an interrupted turn can attach
      // earlier accumulated usage to a newly created terminal assistant.
      const accountingAt = typeof observedAt === 'number' && Number.isFinite(observedAt)
        ? observedAt
        : undefined
      if (checkpointCreatedAt !== undefined
        && accountingAt !== undefined && accountingAt > checkpointCreatedAt) return message
      if (!message.meta) return message
      // Retained raw text may predate the checkpoint. Keep that text for the
      // next prompt, but never reuse its old request total or Provider usage.
      return {
        ...message,
        meta: {
          ...message.meta,
          contextAccounting: undefined,
          runtimeContextBudget: undefined,
          providerDispatchRecord: undefined,
        },
      }
    }),
  }
}

/**
 * 在一段消息历史里解析出唯一的显示锚。
 *
 * 规则：
 * 1. 从后向前扫描，遇到使锚失效的消息（压缩/上下文重试）后停止采信更早的锚。
 * 2. 最近的 `usage` 锚优先——它是 provider 报回的事实。
 * 3. 只有在整段可采信区间里一个 usage 锚都没有时（新会话首轮、provider 不回报
 *    usage），才退回最近的 `request` 发送前估算。
 */
export function resolveProviderVisibleContextAnchor(
  messages: readonly ChatMessage[],
  identity: ProviderVisibleContextAnchorIdentity,
  purpose: 'planning' | 'display' = 'planning',
): ProviderVisibleContextAnchor | undefined {
  let requestFallback: ProviderVisibleContextAnchor | undefined
  const checkpoint = resolveProviderVisibleCheckpointProjection(messages)
  const checkpointAccountingById = checkpoint
    ? new Map(checkpoint.accountingMessages.map((message) => [message.id, message]))
    : undefined

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    // Keep the original index so Main can apply it to its parallel prompt
    // history, while using the same checkpoint freshness projection as UI.
    const message = checkpointAccountingById
      ? checkpointAccountingById.get(messages[index]!.id)
      : messages[index]
    if (!message) continue
    if (message.role === 'assistant') {
      const candidate = providerContextAccountingAnchorForMessage(
        message,
        identity,
        purpose,
      )
      if (candidate?.stage === 'usage') {
        return { ...candidate, index }
      }
      if (candidate?.stage === 'request' && !requestFallback) {
        requestFallback = { ...candidate, index }
      }
    }
    if (messageInvalidatesPriorProviderUsageAnchor(message)) {
      break
    }
  }

  return requestFallback
}
