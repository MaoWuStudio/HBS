// SPDX-License-Identifier: MPL-2.0
import {
  cloneFrozenJsonValue,
  isJsonObject,
  readToolSizedImageHint,
  serializeCanonicalJson,
  type HarnessContentPart,
  type HarnessModelEvent,
  type HarnessModelMessage,
  type HarnessModelFailure,
  type HarnessModelRequest,
  type HarnessToolCall,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import {
  defineProviderTool,
  type ProviderToolDefinition,
  isProviderToolWireName,
  isRecoverableProviderToolArgumentIssue,
  type ProviderToolTranscriptCall,
} from '@shared/providers/providerToolProtocol'
import { parseHbsApprovalReviewPayload } from '../../ai/provider-final-output-schema'
import type { ProviderConfig } from '../../ai/types'
import { normalizeCacheWritesByTtl } from '@shared/providers/cacheUsage'

export type HarnessProjectionFail = (path: string, message: string) => never

/** 保留地爬已选的截图精度。混合脚本逐张判断，旧记录没有标记时才按工具名识别。 */
export function isDesktopObservationImage(part: Extract<HarnessContentPart, { type: 'image' }>, toolName?: string) {
  return readToolSizedImageHint(part) ?? isComputerUseToolName(toolName)
}

export interface HarnessSessionAbortScope {
  readonly controller: AbortController
  readonly signal: AbortSignal
  readonly dispose: () => void
}

export interface AssembledProviderToolCallCandidate {
  readonly id: string
  readonly name: string
  readonly argumentsJson: string
  readonly parsedArguments?: unknown
  readonly status: string
  readonly issues: readonly Parameters<typeof isRecoverableProviderToolArgumentIssue>[0][]
}

export interface NormalizedProviderUsageCounters {
  readonly inputTokens?: unknown
  readonly outputTokens?: unknown
  readonly cachedInputTokens?: unknown
  readonly cacheWriteInputTokens?: unknown
  readonly cacheWriteTokensByTtl?: unknown
  readonly reasoningTokens?: unknown
  readonly totalTokens?: unknown
}

export function createHarnessSessionAbortScope(
  request: Readonly<Pick<HarnessModelRequest, 'sessionId' | 'signal'>>,
  registerAbortController: (sessionId: string, controller: AbortController) => (() => void),
): HarnessSessionAbortScope {
  const controller = new AbortController()
  const relayAbort = () => controller.abort(request.signal.reason)
  request.signal.addEventListener('abort', relayAbort, { once: true })
  if (request.signal.aborted) relayAbort()
  let unregister: () => void
  try {
    unregister = registerAbortController(request.sessionId, controller)
  } catch (error) {
    request.signal.removeEventListener('abort', relayAbort)
    controller.abort()
    throw error
  }
  let disposed = false
  return Object.freeze({
    controller,
    signal: controller.signal,
    dispose: () => {
      if (disposed) return
      disposed = true
      request.signal.removeEventListener('abort', relayAbort)
      controller.abort()
      unregister()
    },
  })
}

export function isHarnessRequestAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError')
}

export function harnessContentDelta(type: 'text_delta' | 'reasoning_delta', delta: string): HarnessModelEvent {
  return Object.freeze({ type, delta })
}

/** Missing names are normal on argument fragments. An empty fragment still
 * opens a draft and must not be interpreted as an executable tool call. */
export function harnessToolDelta(callId: string, name: string | undefined, argumentsDelta = ''): HarnessModelEvent {
  return Object.freeze({ type: 'tool_call_delta' as const, callId, ...(name ? { name } : {}), argumentsDelta })
}

export function createHarnessModelErrorEvent(
  code: string,
  message: string,
  retryable = false,
  failure?: HarnessModelFailure,
): HarnessModelEvent {
  return Object.freeze({
    type: 'error' as const,
    code,
    message,
    retryable,
    ...(failure === undefined ? {} : { failure }),
  })
}

export function readProviderUpstreamHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return undefined
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

export function redactProviderConfigSecrets(
  text: string,
  config?: Readonly<Pick<ProviderConfig, 'apiKey' | 'authToken'>>,
): string {
  let redacted = text
  for (const secret of [config?.apiKey, config?.authToken]) {
    const candidate = secret?.trim()
    if (candidate && candidate.length >= 4) {
      redacted = redacted.split(candidate).join('[REDACTED]')
    }
  }
  return redacted
}

export function assertNormalizedHarnessIdentifier(
  value: unknown,
  path: string,
  fail: HarnessProjectionFail,
): string {
  if (
    typeof value !== 'string'
    || !value
    || value !== value.trim()
    || /[\0\r\n]/u.test(value)
  ) {
    fail(path, 'expected a non-empty normalized identifier.')
  }
  return value
}

export function assertHarnessRequestEnvelope(
  request: Readonly<HarnessModelRequest>,
  fail: HarnessProjectionFail,
): void {
  assertNormalizedHarnessIdentifier(request.sessionId, 'sessionId', fail)
  assertNormalizedHarnessIdentifier(request.turnId, 'turnId', fail)
  assertNormalizedHarnessIdentifier(request.cacheHint?.key, 'cacheHint.key', fail)
  if (!Array.isArray(request.messages)) fail('messages', 'expected an array.')
  if (
    !Number.isSafeInteger(request.cacheHint?.stablePrefixMessageCount)
    || request.cacheHint.stablePrefixMessageCount < 0
    || request.cacheHint.stablePrefixMessageCount > request.messages.length
  ) {
    fail(
      'cacheHint.stablePrefixMessageCount',
      'expected an in-range non-negative safe integer.',
    )
  }
}

export function projectHarnessSystemInstructionText(
  request: Readonly<HarnessModelRequest>,
  extractText: (content: readonly HarnessContentPart[], path: string) => string,
  fail: HarnessProjectionFail,
): string | undefined {
  const parts: string[] = []
  if (request.systemPrompt !== undefined) {
    if (typeof request.systemPrompt !== 'string') {
      fail('systemPrompt', 'expected a string.')
    }
    if (request.systemPrompt.trim()) parts.push(request.systemPrompt.trim())
  }
  let observedConversationMessage = false
  for (const [messageIndex, message] of request.messages.entries()) {
    if (message.role !== 'system') {
      observedConversationMessage = true
      continue
    }
    if (observedConversationMessage) {
      fail(
        `messages[${messageIndex}].role`,
        'system messages must precede the conversation transcript.',
      )
    }
    if (message.toolCalls !== undefined || message.toolResult) {
      fail(
        `messages[${messageIndex}]`,
        'system messages cannot carry tool protocol data.',
      )
    }
    const text = extractText(message.content, `messages[${messageIndex}].content`)
    if (text.trim()) parts.push(text.trim())
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

export function projectHarnessToolDefinitions(
  tools: readonly Readonly<HarnessModelRequest['tools'][number]>[],
  fail: HarnessProjectionFail,
  describeError?: (error: Error) => string,
): readonly Readonly<ProviderToolDefinition>[] {
  if (!Array.isArray(tools)) fail('tools', 'expected an array.')
  const names = new Set<string>()
  return Object.freeze(tools.map((tool, index) => {
    let definition: Readonly<ProviderToolDefinition>
    try {
      definition = defineProviderTool({
        name: tool.name,
        ...(tool.async === undefined ? {} : { async: tool.async }),
        ...(tool.description === undefined ? {} : { description: tool.description }),
        inputSchema: tool.inputSchema as unknown as Readonly<Record<string, unknown>>,
      })
    } catch (error) {
      fail(
        `tools[${index}]`,
        describeError && error instanceof Error ? describeError(error) : 'tool definition is not provider-safe.',
      )
    }
    if (names.has(definition.name)) {
      fail(`tools[${index}].name`, 'duplicate tool name.')
    }
    names.add(definition.name)
    return definition
  }))
}

/** Validate the recorded exchange before any provider-specific content conversion. */
export function matchHarnessToolResult<T extends { readonly id: string; readonly name: string }>(
  message: Readonly<HarnessModelMessage>,
  path: string,
  lookup: (callId: string) => T | undefined,
  fail: HarnessProjectionFail,
) {
  if (message.role !== 'tool' || !message.toolResult) {
    fail(path, 'expected an adjacent tool result message.')
  }
  if (message.toolCalls !== undefined) {
    fail(path, 'tool result messages cannot carry tool calls.')
  }
  const reference = message.toolResult
  const call = lookup(reference.callId)
  if (!call || reference.callId !== call.id) {
    fail(`${path}.toolResult.callId`, 'orphan or duplicate tool result.')
  }
  if (reference.toolName !== call.name) {
    fail(`${path}.toolResult.toolName`, 'tool result name does not match its call.')
  }
  if (
    reference.status !== 'completed'
    && reference.status !== 'failed'
    && reference.status !== 'cancelled'
    && reference.status !== 'indeterminate'
  ) {
    fail(`${path}.toolResult.status`, 'tool result status is invalid.')
  }
  if (reference.isError !== (reference.status !== 'completed')) {
    fail(`${path}.toolResult.isError`, 'tool result error state is inconsistent.')
  }
  return { call, reference }
}

export function projectHarnessToolCalls<T extends { readonly id: string }>(
  calls: readonly Readonly<HarnessToolCall>[],
  path: string,
  project: (call: Readonly<HarnessToolCall>, path: string) => T,
  fail: HarnessProjectionFail,
): T[] {
  const ids = new Set<string>()
  return calls.map((call, index) => {
    const callPath = `${path}.toolCalls[${index}]`
    const projected = project(call, callPath)
    if (ids.has(projected.id)) fail(`${callPath}.id`, 'duplicate tool call id.')
    ids.add(projected.id)
    return projected
  })
}

export function validateReplayableHarnessToolCall(
  call: Readonly<HarnessToolCall>,
  path: string,
  fail: HarnessProjectionFail,
): Readonly<ProviderToolTranscriptCall> {
  const id = assertNormalizedHarnessIdentifier(call.id, `${path}.id`, fail)
  const name = assertNormalizedHarnessIdentifier(call.name, `${path}.name`, fail)
  if (!isProviderToolWireName(name)) {
    fail(`${path}.name`, 'tool name is not valid on the provider wire.')
  }
  if (typeof call.argumentsJson !== 'string') {
    fail(`${path}.argumentsJson`, 'expected serialized JSON arguments.')
  }
  let parsedArguments: unknown
  try {
    parsedArguments = JSON.parse(call.argumentsJson) as unknown
  } catch {
    if (call.arguments !== null) fail(`${path}.argumentsJson`, 'tool arguments are not valid JSON.')
  }
  if (call.arguments === null) {
    if (isJsonObject(parsedArguments)) {
      fail(`${path}.arguments`, 'invalid arguments marker disagrees with object JSON.')
    }
    return Object.freeze({
      id,
      name,
      argumentsJson: call.argumentsJson,
      ...(call.async === undefined ? {} : { async: call.async }),
    })
  }
  if (!isJsonObject(call.arguments)) {
    fail(`${path}.arguments`, 'tool arguments must be a JSON object.')
  }
  let argumentsValue: JsonObject
  try {
    argumentsValue = cloneFrozenJsonValue(call.arguments)
  } catch {
    fail(`${path}.arguments`, 'tool arguments are not finite JSON.')
  }
  if (
    !isJsonObject(parsedArguments)
    || serializeCanonicalJson(parsedArguments) !== serializeCanonicalJson(argumentsValue)
  ) {
    fail(
      `${path}.argumentsJson`,
      'serialized tool arguments do not match the structured arguments.',
    )
  }
  return Object.freeze({
    id,
    name,
    argumentsJson: serializeCanonicalJson(argumentsValue),
    ...(call.async === undefined ? {} : { async: call.async }),
  })
}

export function normalizeAssembledHarnessToolCalls<TCall extends AssembledProviderToolCallCandidate>(
  calls: readonly TCall[],
  validateReplayable: (call: Readonly<HarnessToolCall>, path: string) => void,
  resolveExtra?: (call: TCall) => Partial<Pick<HarnessToolCall, 'async'>>,
): readonly Readonly<HarnessToolCall>[] | null {
  const projected: Readonly<HarnessToolCall>[] = []
  const ids = new Set<string>()
  for (const call of calls) {
    if (call.status !== 'ready' && !call.issues.every(isRecoverableProviderToolArgumentIssue)) {
      return null
    }
    try {
      const argumentsValue = call.status === 'ready' && isJsonObject(call.parsedArguments)
        ? cloneFrozenJsonValue(call.parsedArguments)
        : null
      const extra = resolveExtra?.(call)
      const normalized: Readonly<HarnessToolCall> = Object.freeze({
        id: call.id,
        name: call.name,
        ...(extra?.async === true ? { async: true } : {}),
        arguments: argumentsValue,
        argumentsJson: argumentsValue === null ? call.argumentsJson : serializeCanonicalJson(argumentsValue),
      })
      validateReplayable(normalized, `response.toolCalls[${projected.length}]`)
      if (ids.has(normalized.id)) return null
      ids.add(normalized.id)
      projected.push(normalized)
    } catch {
      return null
    }
  }
  return Object.freeze(projected)
}

export function remainingStreamedDelta(streamed: string, finalValue: string): string | null {
  return finalValue.startsWith(streamed) ? finalValue.slice(streamed.length) : null
}

export function parseHarnessJsonObjectFinalOutput(content: string): JsonObject | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(content) as unknown
  } catch {
    return null
  }
  if (!isJsonObject(parsed)) return null
  try {
    return cloneFrozenJsonValue(parsed)
  } catch {
    return null
  }
}

export function parseHarnessStructuredFinalOutput(
  contractName: string,
  content: string,
): JsonObject | null {
  return contractName === 'hbs_approval_review'
    ? parseHbsApprovalReviewPayload(content)
    : parseHarnessJsonObjectFinalOutput(content)
}

export function safeNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

export function buildHarnessUsageEvent(
  counters: Readonly<NormalizedProviderUsageCounters> | undefined,
  options?: Readonly<{ final?: boolean; billingScope?: boolean }>,
): Extract<HarnessModelEvent, { type: 'usage' }> | null {
  if (!counters) return null
  const inputTokens = safeNonNegativeInteger(counters.inputTokens)
  const outputTokens = safeNonNegativeInteger(counters.outputTokens)
  const cachedInputTokens = safeNonNegativeInteger(counters.cachedInputTokens)
  const cacheWriteInputTokens = safeNonNegativeInteger(counters.cacheWriteInputTokens)
  const writes = normalizeCacheWritesByTtl(counters.cacheWriteTokensByTtl)
  const reasoningOutputTokens = safeNonNegativeInteger(counters.reasoningTokens)
  const providerTotalTokens = safeNonNegativeInteger(counters.totalTokens)
  const computedTotal = inputTokens !== undefined
    && outputTokens !== undefined
    && Number.isSafeInteger(inputTokens + outputTokens)
    ? inputTokens + outputTokens
    : undefined
  const totalTokens = providerTotalTokens ?? computedTotal
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cachedInputTokens === undefined
    && cacheWriteInputTokens === undefined
    && reasoningOutputTokens === undefined
    && totalTokens === undefined
  ) {
    return null
  }
  return Object.freeze({
    type: 'usage' as const,
    final: options?.final ?? false,
    usage: Object.freeze({
      ...(options?.billingScope ? { inputTokensScope: 'billing' as const } : {}),
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
      ...(writes && { cacheWriteTokensByTtl: writes }),
      ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
      ...(totalTokens === undefined ? {} : { totalTokens }),
    }),
  })
}

export function summarizeProviderHostedActivityCounts(
  activities: readonly Readonly<{ status: string }>[],
): Readonly<{
  observed: number
  completed: number
  failed: number
  unfinished: number
}> {
  return Object.freeze({
    observed: activities.length,
    completed: activities.filter((activity) => activity.status === 'completed').length,
    failed: activities.filter((activity) => activity.status === 'failed').length,
    unfinished: activities.filter((activity) => activity.status === 'running').length,
  })
}
