// SPDX-License-Identifier: MPL-2.0
import { CodexTurnStates } from './openai-codex-turn-state'
import {
  buildHarnessUsageEvent,
  createHarnessModelErrorEvent,
  createHarnessSessionAbortScope,
  isHarnessRequestAbort,
  parseHarnessStructuredFinalOutput,
} from '../protocol/harness-model-primitives'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'

import { net } from 'electron'
import { _iterSSEMessages } from 'openai/core/streaming'
import {
  HarnessAbortError,
  cloneFrozenJsonValue,
  isJsonObject,
  snapshotHarnessFinalOutputContract,
  type HarnessModel,
  type HarnessModelCapabilities,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessToolCall,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { resolveOfficialOpenAICodexReasoningSupport } from '@shared/providers/capabilities/openai'
import {
  providerVisionCapabilityAllowsImageAttempt,
  type ProviderVisionCapability,
} from '@shared/providers/providerVisionCapability'
import {
  isProviderToolWireName,
  isRecoverableProviderToolArgumentIssue,
} from '@shared/providers/providerToolProtocol'
import {
  isRuntimePromptImageMediaType,
  type RuntimePromptImageMediaType,
} from '@shared/runtime/context/runtimePromptImage'

import type { ProviderConfig } from '../../ai/types'
import { resolveProviderPromptImageSupport } from '../capabilities/provider-vision-capability'
import { readCodexAccessTokenAccountId, type ProviderOAuthCredentials } from '../auth/provider-oauth'
import { projectHarnessModelRequestToResponses } from '../openai-responses/harness-model'
import { buildOpenAIResponsesRequest } from '../openai-responses/request'
import { applyOpenAIResponsesPromptCachePolicy } from '../openai-responses/prompt-cache-policy'
import { OpenAIResponsesTurnAssembler, responsesStructuredAnswer, withoutInterruptedToolDrafts } from '../openai-responses/stream-aggregator'
import { createCodexResponsesEventNormalizer } from '../openai-responses/codex-terminal-event'
import type {
  OpenAIResponsesHistoryEntry,
  OpenAIResponsesProviderTurn,
  OpenAIResponsesStreamEvent,
} from '../openai-responses/types'
import {
  lowerOpenAIFinalOutputJsonSchema,
  normalizeOpenAIFinalOutputValue,
} from '../protocol/openai-final-output-schema'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { resolveProviderMaxOutputTokensForDispatch } from '../protocol/provider-tool-result-budget'
import {
  OPENAI_CODEX_API,
  OPENAI_CODEX_PROVIDER,
  OPENAI_CODEX_TURN_STATE_HEADER,
  createOpenAICodexWireSessionHeaders,
  extractOpenAICodexTurnStateFromHeaders,
  isCodexMetadataEvent,
  resolveOpenAICodexResponsesBaseUrl,
  resolveOpenAICodexRuntimeModel,
  sameOpenAICodexModelId,
} from './openai-codex-model-runtime'

const MAX_PROVIDER_METADATA_IDENTIFIER_CHARACTERS = 512
const APPROVAL_REVIEWER_TOOL_NAMES = new Set([
  'exec_command',
  'control_command',
  'view_image',
  'read_review_evidence',
])

export interface CreateOpenAICodexReviewerHarnessModelOptions {
  readonly config: Readonly<ProviderConfig>
  readonly registerAbortController: (
    sessionId: string,
    controller: AbortController,
  ) => (() => void)
  /** Test seam only. Production uses Electron's Main-owned fetch transport. */
  readonly fetch?: typeof fetch
}

type JsonRecord = Record<string, unknown>

interface ReviewerTextEvidence {
  streamedObserved: boolean
  streamedText: string
  doneObserved: boolean
  doneText: string
  terminalObserved: boolean
  terminalText: string
  refusalObserved: boolean
}

interface ReviewerReplayTransaction {
  readonly key: string
  readonly outputItems: OpenAIResponsesProviderTurn['outputItems']
  readonly byteLength: number
}

interface ReviewerContinuationTransaction {
  readonly content: string
  readonly outputItems: OpenAIResponsesProviderTurn['outputItems']
  readonly byteLength: number
}

interface ReviewerReplayState {
  readonly transactions: ReviewerReplayTransaction[]
  readonly continuations: Map<string, ReviewerContinuationTransaction>
  byteLength: number
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function snapshotReviewerConfig(config: Readonly<ProviderConfig>): Readonly<ProviderConfig> {
  if (config.provider.trim().toLowerCase() !== OPENAI_CODEX_PROVIDER) {
    throw new TypeError('OpenAI Codex Reviewer requires an exact captured provider route.')
  }
  const visionCapabilityOverride = config.visionCapabilityOverride
  if (
    visionCapabilityOverride !== undefined
    && visionCapabilityOverride !== 'supported'
    && visionCapabilityOverride !== 'unsupported'
    && visionCapabilityOverride !== 'unknown'
  ) {
    throw new TypeError('OpenAI Codex Reviewer received an invalid vision capability override.')
  }
  const visionMediaTypesOverride = config.visionMediaTypesOverride
  if (
    visionMediaTypesOverride !== undefined
    && (
      !Array.isArray(visionMediaTypesOverride)
      || visionMediaTypesOverride.some((mediaType) => !isRuntimePromptImageMediaType(mediaType))
      || new Set(visionMediaTypesOverride).size !== visionMediaTypesOverride.length
    )
  ) {
    throw new TypeError('OpenAI Codex Reviewer received an invalid image media-type override.')
  }
  const oauthCredentials = config.oauthCredentials === undefined
    ? undefined
    : Object.freeze({
        provider: config.oauthCredentials.provider,
        access: config.oauthCredentials.access,
        refresh: config.oauthCredentials.refresh,
        expires: config.oauthCredentials.expires,
        credentialId: config.oauthCredentials.credentialId,
        ...(config.oauthCredentials.accountId === undefined
          ? {}
          : { accountId: config.oauthCredentials.accountId }),
      })
  return Object.freeze({
    provider: config.provider,
    ...(config.authToken === undefined ? {} : { authToken: config.authToken }),
    ...(oauthCredentials === undefined ? {} : { oauthCredentials }),
    ...(config.credentialIdentity === undefined
      ? {}
      : { credentialIdentity: config.credentialIdentity }),
    ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
    ...(config.model === undefined ? {} : { model: config.model }),
    ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
    ...(config.contextWindowTokens === undefined
      ? {}
      : { contextWindowTokens: config.contextWindowTokens }),
    ...(visionCapabilityOverride === undefined ? {} : { visionCapabilityOverride }),
    ...(visionMediaTypesOverride === undefined
      ? {}
      : { visionMediaTypesOverride: Object.freeze([...visionMediaTypesOverride]) }),
  })
}

function capturedCredentials(
  config: Readonly<ProviderConfig>,
  now = Date.now(),
): Readonly<ProviderOAuthCredentials> | null {
  const credentials = config.oauthCredentials
  if (
    credentials?.provider !== OPENAI_CODEX_PROVIDER
    || !credentials.credentialId.trim()
    || !credentials.access.trim()
    || !credentials.refresh.trim()
    || !Number.isFinite(credentials.expires)
    || credentials.expires <= now
    || config.credentialIdentity !== `oauth:${credentials.credentialId}`
    || (config.authToken !== undefined && config.authToken !== credentials.access)
  ) return null
  return credentials
}

function capturedAccountId(credentials: Readonly<ProviderOAuthCredentials>): string | null {
  const explicit = credentials.accountId?.trim()
  if (
    explicit
    && explicit.length <= MAX_PROVIDER_METADATA_IDENTIFIER_CHARACTERS
    && !/[\0\r\n]/u.test(explicit)
  ) return explicit
  const normalized = readCodexAccessTokenAccountId(credentials.access)?.trim()
  return normalized
    && normalized.length <= MAX_PROVIDER_METADATA_IDENTIFIER_CHARACTERS
    && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : null
}

function sanitizeSurrogates(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
    '',
  )
}

function turnReplayKey(
  content: string,
  calls: readonly Readonly<Pick<HarnessToolCall, 'id' | 'name' | 'argumentsJson'>>[],
): string | null {
  if (calls.length === 0) return null
  const normalizedCalls: JsonRecord[] = []
  for (const call of calls) {
    const callId = boundedIdentifier(call.id.split('|', 1)[0])
    if (!callId || !isProviderToolWireName(call.name)) return null
    normalizedCalls.push({
      callId,
      name: call.name,
      arguments: call.argumentsJson,
    })
  }
  return serializeCanonicalJson({
    content: sanitizeSurrogates(content),
    calls: normalizedCalls,
  })
}

function retainReplayTransaction(
  states: Map<string, ReviewerReplayState>,
  sessionId: string,
  turn: Readonly<OpenAIResponsesProviderTurn>,
  calls: readonly Readonly<HarnessToolCall>[],
): boolean {
  const key = turnReplayKey(turn.content, calls)
  if (!key) return false
  let byteLength: number
  try {
    byteLength = Buffer.byteLength(JSON.stringify(turn.outputItems), 'utf8')
  } catch {
    return false
  }
  if (!Number.isSafeInteger(byteLength) || byteLength <= 0) return false
  const state: ReviewerReplayState = states.get(sessionId) ?? { transactions: [], continuations: new Map(), byteLength: 0 }
  state.transactions.push(Object.freeze({
    key,
    outputItems: Object.freeze([...turn.outputItems]),
    byteLength,
  }))
  state.byteLength += byteLength
  states.set(sessionId, state)
  return true
}

function retainContinuationTransaction(
  states: Map<string, ReviewerReplayState>,
  sessionId: string,
  turn: Readonly<OpenAIResponsesProviderTurn>,
): string | null {
  let byteLength: number
  try {
    byteLength = Buffer.byteLength(JSON.stringify(turn.outputItems), 'utf8')
  } catch {
    return null
  }
  if (!Number.isSafeInteger(byteLength) || byteLength <= 0) return null
  const token = randomUUID()
  const state: ReviewerReplayState = states.get(sessionId) ?? { transactions: [], continuations: new Map(), byteLength: 0 }
  state.continuations.set(token, Object.freeze({
    content: sanitizeSurrogates(turn.content),
    outputItems: Object.freeze([...turn.outputItems]),
    byteLength,
  }))
  state.byteLength += byteLength
  states.set(sessionId, state)
  return token
}

// Only the Reviewer that sampled a tool transaction owns its opaque output items.
function reviewerHistory(
  projected: readonly OpenAIResponsesHistoryEntry[],
  replayTransactions: readonly ReviewerReplayTransaction[],
): OpenAIResponsesHistoryEntry[] {
  let replayIndex = 0
  const history: OpenAIResponsesHistoryEntry[] = []
  for (const entry of projected) {
    if (entry.kind === 'provider_transcript' && entry.entry.kind === 'assistant') {
      const { content, toolCalls = [] } = entry.entry
      const replay = replayTransactions[replayIndex]
      if (replay && turnReplayKey(content, toolCalls) === replay.key) {
        for (const item of replay.outputItems) {
          if (item.type !== 'message' && item.type !== 'reasoning' && item.type !== 'function_call') {
            throw new TypeError('Unexpected output item in the retained Reviewer transaction.')
          }
          history.push({ kind: 'responses_input', item })
        }
        replayIndex++
      } else {
        history.push({
          kind: 'provider_transcript',
          entry: {
            ...entry.entry,
            content: sanitizeSurrogates(content),
            toolCalls: toolCalls.map(call => ({ ...call, id: call.id.split('|', 1)[0]! })),
          },
        })
      }
    } else if (entry.kind === 'responses_input' && entry.item.type === 'function_call_output') {
      const { call_id: id, output } = entry.item
      if (!id) throw new TypeError('The Reviewer tool result is missing a call identity.')
      const textOnly = Array.isArray(output) && output.every(part => part.type === 'input_text')
      history.push({
        kind: 'responses_input',
        item: {
          ...entry.item,
          call_id: id.split('|', 1)[0]!,
          output: textOnly ? sanitizeSurrogates(output.map(part => part.text).join('\n')) : output,
        },
      })
    } else {
      history.push(entry)
    }
  }
  if (replayIndex !== replayTransactions.length) {
    throw new TypeError('The Core transcript no longer matches retained Reviewer response items.')
  }
  return history
}

interface ReviewerVisionSupport {
  readonly capability: ProviderVisionCapability
  readonly mediaTypes?: readonly RuntimePromptImageMediaType[]
}

function resolveReviewerVisionSupport(
  config: Readonly<ProviderConfig>,
  selectedModelId: string | undefined,
  resolvedModelId: string,
): Readonly<ReviewerVisionSupport> {
  const configuredModelId = config.model?.trim()
  const selected = selectedModelId?.trim()
  const capturedOverridesApply = Boolean(
    configuredModelId && selected && sameOpenAICodexModelId(configuredModelId, selected),
  )
  const resolved = resolveProviderPromptImageSupport({
    enabled: true,
    provider: OPENAI_CODEX_PROVIDER,
    model: resolvedModelId,
    endpoint: config.baseUrl,
    capabilityOverride: capturedOverridesApply
      ? config.visionCapabilityOverride
      : undefined,
    mediaTypesOverride: capturedOverridesApply
      ? config.visionMediaTypesOverride
      : undefined,
  })
  return Object.freeze({
    capability: resolved.capability,
    ...(resolved.mediaTypes === undefined
      ? {}
      : { mediaTypes: Object.freeze([...resolved.mediaTypes]) }),
  })
}

function assertReviewerImageBoundary(
  request: Readonly<HarnessModelRequest>,
  support: Readonly<ReviewerVisionSupport>,
): void {
  const admittedMediaTypes = support.mediaTypes === undefined
    ? null
    : new Set<string>(support.mediaTypes)
  const inspect = (
    content: HarnessModelRequest['messages'][number]['content'],
    path: string,
  ) => {
    for (const [index, part] of content.entries()) {
      if (part.type !== 'image') continue
      if (
        part.source.type !== 'base64'
        || !providerVisionCapabilityAllowsImageAttempt(support.capability)
        || (
          admittedMediaTypes !== null
          && (
            typeof part.source.mediaType !== 'string'
            || !admittedMediaTypes.has(part.source.mediaType)
          )
        )
      ) {
        throw new TypeError(`${path}[${index}] exceeded the captured Reviewer image boundary.`)
      }
    }
  }
  request.messages.forEach((message, index) => inspect(
    message.content,
    `messages[${index}].content`,
  ))
  request.context.forEach((context, index) => inspect(
    context.content,
    `context[${index}].content`,
  ))
}

function assertReviewerRequest(
  request: Readonly<HarnessModelRequest>,
  visionSupport: Readonly<ReviewerVisionSupport>,
): void {
  assertReviewerImageBoundary(request, visionSupport)
  if (!Array.isArray(request.tools) || request.tools.length > APPROVAL_REVIEWER_TOOL_NAMES.size) {
    throw new TypeError('The Reviewer request exceeded its private tool surface.')
  }
  for (const tool of request.tools) {
    if (!APPROVAL_REVIEWER_TOOL_NAMES.has(tool.name)) {
      throw new TypeError('The Reviewer request projected a non-private tool.')
    }
  }
  if (!Array.isArray(request.messages)) {
    throw new TypeError('The Reviewer request messages must be an array.')
  }
  for (const message of request.messages) {
    const calls = message.toolCalls
    if (calls === undefined) continue
    if (!Array.isArray(calls)) {
      throw new TypeError('The Reviewer transcript tool calls must be an array.')
    }
    for (const call of calls) {
      if (
        !APPROVAL_REVIEWER_TOOL_NAMES.has(call.name)
        || typeof call.argumentsJson !== 'string'
      ) {
        throw new TypeError('The Reviewer transcript exceeded its tool-call boundary.')
      }
    }
  }
  if (request.hostedTools?.length) throw new TypeError('The Reviewer request projected a non-private hosted tool.')
  if (request.reasoning && (
    typeof request.reasoning.enabled !== 'boolean'
    || !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(request.reasoning.effort)
    || (request.reasoning.summary !== undefined && !['auto', 'none'].includes(request.reasoning.summary))
    || request.reasoning.budgetTokens !== undefined
  )) {
    throw new TypeError('The Reviewer request has invalid Codex reasoning options.')
  }
}

function createRequestBody(
  config: Readonly<ProviderConfig>,
  request: Readonly<HarnessModelRequest>,
  model: ReturnType<typeof resolveOpenAICodexRuntimeModel>,
  replayState: Readonly<ReviewerReplayState> | undefined,
): JsonRecord {
  const finalOutput = snapshotHarnessFinalOutputContract(request.finalOutput)
  if (finalOutput && finalOutput.toolMode !== 'available' && request.tools.length > 0) {
    throw new TypeError('Structured final output cannot be combined with tools.')
  }
  const replayTransactions = replayState?.transactions ?? []
  const continuationScope = { provider: OPENAI_CODEX_PROVIDER, protocol: 'openai-responses', modelId: model.id, endpoint: model.baseUrl }
  // Only retained Reviewer transactions may replay native provider state.
  const projection = projectHarnessModelRequestToResponses({
    ...request,
    messages: request.messages.map((message) => {
      if (!message.providerContinuation) return message
      const token = message.role === 'assistant'
        && !message.toolCalls?.length
        && message.providerContinuation.provider === OPENAI_CODEX_PROVIDER
        && message.providerContinuation.protocol === OPENAI_CODEX_API
        && typeof message.providerContinuation.data.continuationToken === 'string'
        ? message.providerContinuation.data.continuationToken
        : undefined
      const retained = token ? replayState?.continuations.get(token) : undefined
      const messageText = retained
        ? sanitizeSurrogates(message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join(''))
        : undefined
      if (retained && messageText === retained.content) {
        return {
          ...message,
          providerContinuation: createProviderContinuation(continuationScope, {
            outputItems: retained.outputItems as unknown as JsonObject[],
          }),
        }
      }
      return { ...message, providerContinuation: undefined }
    }),
  }, continuationScope)
  const mandatory = resolveOfficialOpenAICodexReasoningSupport({ model: model.id, endpoint: model.baseUrl }) === 'mandatory'
  const requestedEffort = request.reasoning?.enabled ? request.reasoning.effort : undefined
  const effort = requestedEffort === 'minimal' || (mandatory && (!requestedEffort || requestedEffort === 'none'))
    ? 'low' : requestedEffort === 'none' ? undefined : requestedEffort
  const body = applyOpenAIResponsesPromptCachePolicy(config, buildOpenAIResponsesRequest({
    model: model.id,
    instructions: projection.instructions && sanitizeSurrogates(projection.instructions),
    history: reviewerHistory(projection.history, replayTransactions),
    promptCacheKey: request.cacheHint.key,
    maxOutputTokens: resolveProviderMaxOutputTokensForDispatch({
      hostMaxOutputTokens: request.maxOutputTokens,
      configuredMaxTokens: config.maxTokens,
    }),
    includeEncryptedReasoning: true,
    ...(projection.tools.length ? {
      tools: projection.tools.map(({ async: _async, ...definition }) => definition),
      toolChoice: 'auto',
      parallelToolCalls: false,
    } : {}),
    ...(effort ? { reasoning: { effort, ...(request.reasoning?.summary === 'none' ? {} : { summary: request.reasoning?.summary ?? 'auto' }) } } : {}),
    ...(finalOutput ? {
      finalOutputJsonSchema: { name: finalOutput.name, strict: true, schema: lowerOpenAIFinalOutputJsonSchema(finalOutput.jsonSchema) },
    } : {}),
  }))
  return { ...body, text: { ...body.text, verbosity: 'low' } }
}

async function* parseSseStream(response: Response, signal: AbortSignal): AsyncGenerator<JsonRecord> {
  if (!response.body) throw new Error('approval_reviewer_openai_codex_response_body_missing')
  const streamController = new AbortController()
  const abort = () => streamController.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  const frames = _iterSSEMessages(response, streamController)
  const normalizeEvent = createCodexResponsesEventNormalizer()
  try {
    for (let next = await frames.next(); !next.done; next = await frames.next()) {
      const data = next.value.data.trim()
      if (data === '[DONE]') return
      if (!data) continue
      const value: unknown = JSON.parse(data)
      if (!isRecord(value) || typeof value.type !== 'string') continue
      const isNonFinalContinuation = value.type === 'response.completed'
        && isRecord(value.response)
        && value.response.end_turn === false
      const event = normalizeEvent(value, {
        requireExplicitCompletedStatus: !isNonFinalContinuation,
      })
      const terminal = event.type === 'response.completed' || event.type === 'response.failed'
        || event.type === 'response.incomplete' || event.type === 'error'
      // Stop the body at the protocol terminal even when the server keeps the connection open.
      if (terminal) streamController.abort()
      yield event
      if (terminal) return
    }
  } finally {
    signal.removeEventListener('abort', abort)
    streamController.abort()
    await frames.return()
  }
}

function appendBoundedEvidence(current: string, delta: string): string {
  return current + delta
}

function terminalTextEvidence(response: unknown): Readonly<{
  observed: boolean
  refusalObserved: boolean
  text: string
}> {
  if (!isRecord(response) || !Array.isArray(response.output)) {
    return Object.freeze({ observed: false, refusalObserved: false, text: '' })
  }
  let observed = false
  let refusalObserved = false
  let text = ''
  for (const item of response.output) {
    if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      if (!isRecord(part)) continue
      if (part.type === 'output_text' && typeof part.text === 'string') {
        observed = true
        text = appendBoundedEvidence(text, part.text)
      } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
        observed = true
        refusalObserved = true
        text = appendBoundedEvidence(text, part.refusal)
      }
    }
  }
  return Object.freeze({ observed, refusalObserved, text })
}

function observeTextEvidence(raw: JsonRecord, evidence: ReviewerTextEvidence): void {
  if (raw.type === 'response.output_text.delta' && typeof raw.delta === 'string') {
    evidence.streamedObserved = true
    evidence.streamedText = appendBoundedEvidence(evidence.streamedText, raw.delta)
  } else if (raw.type === 'response.output_text.done' && typeof raw.text === 'string') {
    evidence.doneObserved = true
    evidence.doneText = appendBoundedEvidence(evidence.doneText, raw.text)
  } else if (raw.type === 'response.refusal.delta' || raw.type === 'response.refusal.done') {
    evidence.refusalObserved = true
  } else if (
    raw.type === 'response.completed'
    || raw.type === 'response.incomplete'
    || raw.type === 'response.failed'
  ) {
    const terminal = terminalTextEvidence(raw.response)
    evidence.terminalObserved ||= terminal.observed
    evidence.refusalObserved ||= terminal.refusalObserved
    evidence.terminalText = appendBoundedEvidence(evidence.terminalText, terminal.text)
  }
}

function serializeCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((entry) => serializeCanonicalJson(entry)).join(',')}]`
  }
  const objectValue = value as Record<string, unknown>
  return `{${Object.keys(objectValue)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${serializeCanonicalJson(objectValue[key])}`)
    .join(',')}}`
}

function boundedIdentifier(value: unknown): string | null {
  if (
    typeof value !== 'string'
    || !value
    || value !== value.trim()
    || /[|\0\r\n]/u.test(value)
  ) return null
  return value
}

function normalizeToolCalls(
  turn: Readonly<OpenAIResponsesProviderTurn>,
  allowedToolNames: ReadonlySet<string>,
): readonly Readonly<HarnessToolCall>[] | null {
  const calls: Readonly<HarnessToolCall>[] = []
  const compositeIds = new Set<string>()
  for (const call of turn.toolCalls) {
    if (
      !isProviderToolWireName(call.name)
      || !allowedToolNames.has(call.name)
    ) return null
    if (
      call.status !== 'ready'
      && (call.issues.length === 0 || !call.issues.every(isRecoverableProviderToolArgumentIssue))
    ) return null
    const callId = boundedIdentifier(call.id)
    const candidates = turn.outputItems.filter((item) => (
      isRecord(item)
      && item.type === 'function_call'
      && item.call_id === call.id
    ))
    if (!callId || candidates.length !== 1) return null
    const itemId = boundedIdentifier((candidates[0] as JsonRecord).id)
    if (!itemId) return null
    const compositeId = `${callId}|${itemId}`
    if (compositeIds.has(compositeId)) return null
    let argumentsValue: JsonObject | null = null
    if (call.status === 'ready') {
      try {
        const cloned = cloneFrozenJsonValue(call.parsedArguments as JsonObject)
        if (isJsonObject(cloned)) argumentsValue = cloned
      } catch {
        return null
      }
      if (!argumentsValue) return null
    }
    const argumentsJson = argumentsValue === null
      ? call.argumentsJson
      : serializeCanonicalJson(argumentsValue)
    compositeIds.add(compositeId)
    calls.push(Object.freeze({
      id: compositeId,
      name: call.name,
      arguments: argumentsValue,
      argumentsJson,
    }))
  }
  return Object.freeze(calls)
}

function hasOnlyReviewerOutputItems(
  turn: Readonly<OpenAIResponsesProviderTurn>,
  allowedToolNames: ReadonlySet<string>,
  options?: Readonly<{ allowIncompleteMessages?: boolean }>,
): boolean {
  const itemIds = new Set<string>()
  let functionCallItems = 0
  for (const rawItem of turn.outputItems) {
    if (!isRecord(rawItem) || typeof rawItem.type !== 'string') return false
    const itemId = rawItem.id === undefined ? null : boundedIdentifier(rawItem.id)
    if (rawItem.id !== undefined && !itemId) return false
    if (itemId) {
      if (itemIds.has(itemId)) return false
      itemIds.add(itemId)
    }
    if (rawItem.type === 'reasoning') continue
    if (rawItem.type === 'message') {
      if (
        !Array.isArray(rawItem.content)
        || rawItem.content.some((part) => (
          !isRecord(part)
          || (
            part.type === 'output_text'
              ? typeof part.text !== 'string'
                || (part.annotations !== undefined && !Array.isArray(part.annotations))
              : part.type === 'refusal'
                ? typeof part.refusal !== 'string'
                : true
          )
        ))
        || (rawItem.role !== undefined && rawItem.role !== 'assistant')
        || (
          rawItem.status !== undefined
          && rawItem.status !== 'completed'
          && !(options?.allowIncompleteMessages && rawItem.status === 'incomplete')
        )
      ) return false
      continue
    }
    if (rawItem.type !== 'function_call') return false
    functionCallItems += 1
    if (
      !itemId
      || !boundedIdentifier(rawItem.call_id)
      || !isProviderToolWireName(rawItem.name)
      || !allowedToolNames.has(rawItem.name)
      || typeof rawItem.arguments !== 'string'
      || (rawItem.status !== undefined && rawItem.status !== 'completed')
    ) return false
  }
  return functionCallItems === turn.toolCalls.length
}

function usageEvent(turn: Readonly<Pick<OpenAIResponsesProviderTurn, 'usage'>>, final = false): HarnessModelEvent | null {
  return buildHarnessUsageEvent(turn.usage, { final })
}

function metadataEvent(
  turn: Readonly<OpenAIResponsesProviderTurn>,
  model: ReturnType<typeof resolveOpenAICodexRuntimeModel>,
): HarnessModelEvent {
  const providerRequestId = turn.responseId
  return Object.freeze({
    type: 'metadata' as const,
    metadata: Object.freeze({
      provider: OPENAI_CODEX_PROVIDER,
      protocol: OPENAI_CODEX_API,
      model: model.id,
      finishReason: turn.finishReason,
      ...(providerRequestId ? { providerRequestId } : {}),
    }),
  })
}

const responseError = createHarnessModelErrorEvent

function abortError(): HarnessAbortError {
  return new HarnessAbortError('OpenAI Codex Reviewer sampling was cancelled.')
}

const isAbort = isHarnessRequestAbort

function isRetryableNetworkFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (!(error instanceof Error) || error.name === 'AbortError') return false
  return /(?:fetch|network|econn|enotfound|socket|connection|stream disconnected)/iu.test(
    error.message,
  )
}

function harnessModelCapabilities(): Readonly<HarnessModelCapabilities> {
  return Object.freeze({
    toolCalls: true,
    reasoning: true,
    finalOutputJsonSchema: true,
  })
}

export function createOpenAICodexReviewerHarnessModel(
  options: Readonly<CreateOpenAICodexReviewerHarnessModelOptions>,
): HarnessModel {
  const config = snapshotReviewerConfig(options.config)
  const replayBySession = new Map<string, ReviewerReplayState>()
  const turnStates = new CodexTurnStates()
  const fetchPort: typeof fetch = options.fetch ?? ((resource, init) => (
    (net.fetch.bind(net) as unknown as typeof fetch)(resource, init)
  ))
  return Object.freeze({
    capabilities: harnessModelCapabilities(),
    releaseTurn: (sessionId: string, turnId: string) => turnStates.release(sessionId, turnId),
    async *stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
      if (request.signal.aborted) throw abortError()
      let model: ReturnType<typeof resolveOpenAICodexRuntimeModel>
      let body: JsonRecord
      try {
        if (
          config.model?.trim()
          && request.modelId?.trim()
          && !sameOpenAICodexModelId(config.model.trim(), request.modelId.trim())
        ) {
          throw new TypeError('The Reviewer request attempted to change its captured model route.')
        }
        const selectedModelId = request.modelId ?? config.model
        model = resolveOpenAICodexRuntimeModel(selectedModelId, config.baseUrl)
        assertReviewerRequest(request, resolveReviewerVisionSupport(config, selectedModelId, model.id))
        body = createRequestBody(config, request, model, replayBySession.get(request.sessionId))
      } catch (error) {
        yield responseError(
          'approval_reviewer_openai_codex_harness_request_invalid',
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Harness Core produced an OpenAI Codex Reviewer request that could not be projected safely.',
        )
        return
      }

      const credentials = capturedCredentials(config)
      if (!credentials) {
        yield responseError(
          'approval_reviewer_openai_codex_credential_owner_invalid',
          'The approval reviewer OAuth credential owner was unavailable or expired.',
        )
        return
      }
      const accountId = capturedAccountId(credentials)
      if (!accountId) {
        yield responseError(
          'approval_reviewer_openai_codex_account_owner_invalid',
          'The approval reviewer OAuth account owner was unavailable.',
        )
        return
      }

      const abortScope = createHarnessSessionAbortScope(request, options.registerAbortController)
      const { controller } = abortScope
      try {
        if (controller.signal.aborted) throw abortError()
        const state = turnStates.bind(request.sessionId, request.turnId, JSON.stringify([model.baseUrl, credentials.credentialId]))
        const sessionTurnState = state.value
        const sessionHeaders = createOpenAICodexWireSessionHeaders({
          sessionId: request.sessionId,
          affinitySessionId: request.sessionId,
          credentialId: credentials.credentialId,
          baseUrl: model.baseUrl,
        })
        const headers = new Headers({
          authorization: `Bearer ${credentials.access}`,
          'chatgpt-account-id': accountId,
          ...sessionHeaders,
          originator: 'hongbaoshu',
          'openai-beta': 'responses=experimental',
          accept: 'text/event-stream',
          'content-type': 'application/json',
          ...(sessionTurnState ? { [OPENAI_CODEX_TURN_STATE_HEADER]: sessionTurnState } : {}),
        })
        let response: Response
        try {
          response = await fetchPort(`${resolveOpenAICodexResponsesBaseUrl(model.baseUrl)}/responses`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: controller.signal,
            redirect: 'error',
            cache: 'no-store',
          })
        } catch (error) {
          if (isAbort(error, controller.signal) || request.signal.aborted) throw abortError()
          yield responseError(
            'approval_reviewer_openai_codex_request_failed',
            'OpenAI Codex Reviewer could not issue its single sampling request.',
            true,
          )
          return
        }
        const responseTurnState = extractOpenAICodexTurnStateFromHeaders(response.headers)
        state.value ??= responseTurnState
        if (!response.ok) {
          yield responseError(
            'approval_reviewer_openai_codex_request_rejected',
            `OpenAI Codex Reviewer request failed with HTTP ${response.status}.`,
            [429, 500, 502, 503, 504].includes(response.status),
          )
          return
        }

        const assembler = new OpenAIResponsesTurnAssembler({
          requireInterruptedToolCompletion: true,
          maxContentChars: null,
          maxReasoningChars: null,
          maxToolArgumentsChars: null,
          maxOutputItemsJsonBytes: null,
        })
        const evidence: ReviewerTextEvidence = {
          streamedObserved: false,
          streamedText: '',
          doneObserved: false,
          doneText: '',
          terminalObserved: false,
          terminalText: '',
          refusalObserved: false,
        }
        let providerFailed = false
        try {
          for await (const rawEvent of parseSseStream(response, controller.signal)) {
            if (isCodexMetadataEvent(rawEvent.type)) {
              const metadataTurnState = extractOpenAICodexTurnStateFromHeaders(rawEvent.headers)
              state.value ??= metadataTurnState
              continue
            }
            providerFailed ||= rawEvent.type === 'response.failed'
            observeTextEvidence(rawEvent, evidence)
            for (const event of assembler.accept(rawEvent as unknown as OpenAIResponsesStreamEvent)) {
              if (event.type === 'usage') {
                const usage = usageEvent(event, true)
                if (usage) yield usage
              }
            }
          }
        } catch (error) {
          if (isAbort(error, controller.signal) || request.signal.aborted) throw abortError()
          yield responseError(
            'approval_reviewer_openai_codex_stream_failed',
            'OpenAI Codex Reviewer returned an invalid or interrupted response stream.',
            isRetryableNetworkFailure(error),
          )
          return
        }

        const allowedToolNames = new Set(request.tools.map(tool => tool.name))
        const turn = withoutInterruptedToolDrafts(assembler.finalize({ cancelled: controller.signal.aborted }), allowedToolNames)
        if (controller.signal.aborted || turn.terminalStatus === 'cancelled') throw abortError()
        const interruptedContinuation = turn.terminalStatus === 'incomplete' && turn.incompleteReason === 'interrupted'
        const serverContinuation = (turn.terminalStatus === 'completed' && turn.endTurn === false) || interruptedContinuation
        if (
          (!turn.protocolValid && !interruptedContinuation)
          || (turn.terminalStatus !== 'completed' && !interruptedContinuation)
        ) {
          yield responseError(
            providerFailed ? 'approval_reviewer_openai_codex_response_failed' : 'approval_reviewer_openai_codex_response_incomplete',
            providerFailed ? 'OpenAI Codex Reviewer reported a failed response.' : 'OpenAI Codex Reviewer did not complete a valid terminal response.',
          )
          return
        }
        if (turn.refusalObserved || evidence.refusalObserved) {
          yield responseError(
            'approval_reviewer_openai_codex_response_refused',
            'OpenAI Codex Reviewer returned refusal content instead of an admissible response.',
          )
          return
        }
        if (
          turn.content
          && (
            serverContinuation
              ? (evidence.terminalObserved && evidence.terminalText !== turn.content)
              : (
                  !turn.terminalContentVerified
                  || !evidence.terminalObserved
                  || evidence.terminalText !== turn.content
                )
          )
        ) {
          yield responseError(
            'approval_reviewer_openai_codex_stream_reconciliation_failed',
            'OpenAI Codex Reviewer streamed content did not match its terminal response.',
          )
          return
        }
        const toolCalls = normalizeToolCalls(turn, allowedToolNames)
        if (
          !toolCalls
          || !hasOnlyReviewerOutputItems(turn, allowedToolNames, {
            allowIncompleteMessages: interruptedContinuation,
          })
          || (!interruptedContinuation && (turn.finishReason === 'tool_calls') !== (toolCalls.length > 0))
          || (!interruptedContinuation && turn.finishReason !== 'stop' && turn.finishReason !== 'tool_calls')
        ) {
          yield responseError(
            'approval_reviewer_openai_codex_response_invalid',
            'OpenAI Codex Reviewer returned an invalid model turn.',
          )
          return
        }
        const needsContinuation = serverContinuation && toolCalls.length === 0

        let finalOutputValue: JsonObject | undefined
        if (request.finalOutput && toolCalls.length === 0 && !needsContinuation) {
          if (
            toolCalls.length > 0
            || turn.finishReason !== 'stop'
            || !evidence.streamedObserved
            || !evidence.doneObserved
            || !evidence.terminalObserved
            || evidence.streamedText !== turn.content
            || evidence.doneText !== turn.content
            || evidence.terminalText !== turn.content
          ) {
            yield responseError(
              'approval_reviewer_openai_codex_final_output_reconciliation_failed',
              'OpenAI Codex Reviewer structured output lacked matching three-way terminal evidence.',
            )
            return
          }
          const answer = responsesStructuredAnswer(turn)
          const rawFinalOutputValue = parseHarnessStructuredFinalOutput(request.finalOutput.name, answer) ?? undefined
          finalOutputValue = rawFinalOutputValue
            ? normalizeOpenAIFinalOutputValue(rawFinalOutputValue, request.finalOutput.jsonSchema)
            : undefined
          if (!finalOutputValue) {
            yield responseError(
              'approval_reviewer_openai_codex_final_output_invalid',
              'OpenAI Codex Reviewer returned malformed or non-object structured output.',
            )
            return
          }
        }

        let continuationToken: string | null = null
        if (needsContinuation) {
          continuationToken = retainContinuationTransaction(replayBySession, request.sessionId, turn)
          if (!continuationToken) {
            yield responseError(
              'approval_reviewer_openai_codex_replay_state_invalid',
              'OpenAI Codex Reviewer continuation items could not be retained for stateless replay.',
            )
            return
          }
        } else if (
          (!request.finalOutput || request.finalOutput.toolMode === 'available')
          && toolCalls.length > 0
          && toolCalls.every((call) => call.arguments !== null)
          && !retainReplayTransaction(replayBySession, request.sessionId, turn, toolCalls)
        ) {
          yield responseError(
            'approval_reviewer_openai_codex_replay_state_invalid',
            'OpenAI Codex Reviewer response items could not be retained for stateless replay.',
          )
          return
        }
        // The Main reviewer owner can reuse this session after a final decision.
        // Keep exact replay items until that Provider instance is disposed.

        if (!finalOutputValue && turn.content) {
          yield Object.freeze({ type: 'text_delta' as const, delta: turn.content })
        }
        if (
          !finalOutputValue
          && request.reasoning?.enabled !== false
          && turn.reasoningContent
        ) {
          yield Object.freeze({ type: 'reasoning_delta' as const, delta: turn.reasoningContent })
        }
        if (finalOutputValue) {
          yield Object.freeze({ type: 'final_output' as const, value: finalOutputValue })
        } else {
          for (const call of toolCalls) {
            yield Object.freeze({ type: 'tool_call' as const, call })
          }
        }
        if (continuationToken) {
          yield Object.freeze({
            type: 'provider_continuation' as const,
            continuation: Object.freeze({
              schemaVersion: 1 as const,
              provider: OPENAI_CODEX_PROVIDER,
              protocol: OPENAI_CODEX_API,
              data: Object.freeze({ continuationToken, endTurn: false }),
            }),
          })
        }
        const metadata = metadataEvent(turn, model)
        yield metadata
        yield Object.freeze({
          type: 'done' as const,
          finishReason: toolCalls.length > 0 ? 'tool_calls' : needsContinuation ? 'end_turn_false' : turn.finishReason,
          ...(needsContinuation ? { nextAction: 'provider_continuation' as const } : {}),
        })
      } finally {
        abortScope.dispose()
      }
    },
  })
}
