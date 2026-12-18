// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import type { ProviderToolCallReference } from '@shared/providers/providerToolCallReferenceContract'
import { measureJsonSerializedChars } from '@shared/runtime/jsonSerializedChars'
import {
  appendProviderToolResultListAggregate,
  createProviderToolResultAggregate,
  measureProviderToolResultListAggregate,
  rememberProviderToolResultAggregate,
} from '../protocol/provider-tool-result-aggregate'
import {
  parseRuntimePromptImages,
  RUNTIME_PROMPT_IMAGE_MAX_BYTES,
  RUNTIME_PROMPT_IMAGE_MAX_COUNT,
  RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES,
  runtimePromptImageDataUrl,
  type RuntimePromptImage,
} from '@shared/runtime/context/runtimePromptImage'
import {
  DEFAULT_OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_LIMITS,
  OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_SCHEMA,
  OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_VERSION,
  OpenAIResponsesProviderTranscriptError,
  type CreateOpenAIResponsesProviderTranscriptIdentityInput,
  type OpenAIResponsesProviderOutputItem,
  type OpenAIResponsesProviderTranscript,
  type OpenAIResponsesProviderTranscriptIdentity,
  type OpenAIResponsesProviderTranscriptLimits,
  type OpenAIResponsesProviderTranscriptToolCall,
  type OpenAIResponsesProviderTranscriptToolResult,
  type OpenAIResponsesProviderTranscriptTurn,
  type OpenAIResponsesProviderToolResultProvenance,
} from './model'
import {
  assertExactKeys,
  cloneBoundedJson,
  isRecord,
  requireBoundedString,
  requireNonNegativeSafeInteger,
  requireRecord,
  transcriptError,
} from './validation'

function fail(
  code: ConstructorParameters<typeof OpenAIResponsesProviderTranscriptError>[0],
  message: string,
  path?: string,
): never {
  return transcriptError(code, message, path)
}

function resolveLimits(
  override?: Partial<OpenAIResponsesProviderTranscriptLimits>,
): Readonly<OpenAIResponsesProviderTranscriptLimits> {
  const limits = { ...DEFAULT_OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_LIMITS, ...override }
  for (const [key, value] of Object.entries(limits)) {
    if (key !== 'maxToolNameChars' && value === null) continue
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`${key} must be a positive safe integer.`)
    }
  }
  return Object.freeze(limits)
}

function boundedIdentityField(value: unknown, path: string, maxChars: number | null): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) {
    return fail('invalid_identity', 'Transcript identity fields must be non-empty strings.', path)
  }
  if (maxChars !== null && value.length > maxChars) {
    return fail('limit_exceeded', 'Transcript identity field exceeded its limit.', path)
  }
  return value
}

function normalizeIdentity(
  value: unknown,
  limits: Readonly<OpenAIResponsesProviderTranscriptLimits>,
  allowUnknownExtensionFields = false,
): OpenAIResponsesProviderTranscriptIdentity {
  const cloned = cloneBoundedJson(value, {
    path: 'identity',
    maxDepth: allowUnknownExtensionFields ? (limits.maxJsonDepth ?? 16) : 2,
    maxNodes: allowUnknownExtensionFields ? limits.maxDocumentJsonNodes : 16,
    maxChars: allowUnknownExtensionFields
      ? limits.maxSerializedChars
      : (limits.maxIdentityFieldChars === null ? null : limits.maxIdentityFieldChars * 6),
    code: 'invalid_identity',
  })
  const record = requireRecord(cloned, 'invalid_identity', 'identity')
  if (!allowUnknownExtensionFields) {
    assertExactKeys(
      record,
      ['sessionId', 'provider', 'endpointFingerprint', 'credentialKeyId', 'model', 'profile'],
      'invalid_identity',
      'identity',
    )
  }
  const identity = Object.freeze({
    sessionId: boundedIdentityField(record.sessionId, 'identity.sessionId', limits.maxIdentityFieldChars),
    provider: boundedIdentityField(record.provider, 'identity.provider', limits.maxIdentityFieldChars),
    endpointFingerprint: boundedIdentityField(
      record.endpointFingerprint,
      'identity.endpointFingerprint',
      limits.maxIdentityFieldChars,
    ),
    credentialKeyId: boundedIdentityField(
      record.credentialKeyId,
      'identity.credentialKeyId',
      limits.maxIdentityFieldChars,
    ),
    model: boundedIdentityField(record.model, 'identity.model', limits.maxIdentityFieldChars),
    profile: boundedIdentityField(record.profile, 'identity.profile', limits.maxIdentityFieldChars),
  })
  if (!/^sha256:[a-f0-9]{64}$/.test(identity.endpointFingerprint)) {
    return fail(
      'invalid_identity',
      'Endpoint fingerprint must be a lowercase SHA-256 fingerprint.',
      'identity.endpointFingerprint',
    )
  }
  return identity
}

function sameIdentity(
  left: OpenAIResponsesProviderTranscriptIdentity,
  right: OpenAIResponsesProviderTranscriptIdentity,
) {
  return left.sessionId === right.sessionId
    && left.provider === right.provider
    && left.endpointFingerprint === right.endpointFingerprint
    && left.credentialKeyId === right.credentialKeyId
    && left.model === right.model
    && left.profile === right.profile
}

function cloneJsonRecord(
  value: unknown,
  path: string,
  limits: Readonly<OpenAIResponsesProviderTranscriptLimits>,
): OpenAIResponsesProviderOutputItem {
  const cloned = cloneBoundedJson(value, {
    path,
    maxDepth: limits.maxJsonDepth,
    maxNodes: limits.maxAssistantJsonNodes,
    maxChars: limits.maxAssistantItemsSerializedChars,
    code: 'invalid_output_item',
  })
  if (!isRecord(cloned) || typeof cloned.type !== 'string' || !cloned.type) {
    return fail('invalid_output_item', 'Responses output item requires a type.', path)
  }
  if (cloned.type === 'compaction') {
    return fail(
      'invalid_output_item',
      'Responses compaction items require a dedicated native compaction adapter.',
      path,
    )
  }
  return cloned
}

function normalizeToolResultImages(
  value: unknown,
  path: string,
): readonly RuntimePromptImage[] | undefined {
  if (value === undefined) return undefined
  const images = parseRuntimePromptImages(value)
  if (!images || images.length === 0) {
    return fail('invalid_tool_result', 'Responses tool result images are invalid.', path)
  }
  return Object.freeze(images.map((image) => Object.freeze({ ...image })))
}

function normalizeAssistantItems(
  values: readonly unknown[],
  limits: Readonly<OpenAIResponsesProviderTranscriptLimits>,
) {
  if (limits.maxAssistantItemsPerTurn !== null && values.length > limits.maxAssistantItemsPerTurn) {
    return fail('limit_exceeded', 'Responses assistant item count exceeded its limit.', 'assistantItems')
  }
  let serializedChars = 0
  const items = values.map((value, index) => {
    const item = cloneJsonRecord(value, `assistantItems[${index}]`, limits)
    if (limits.maxAssistantItemsSerializedChars !== null) {
      serializedChars += measureJsonSerializedChars(item)
      if (serializedChars > limits.maxAssistantItemsSerializedChars) {
        return fail('limit_exceeded', 'Responses assistant items exceeded their size limit.', 'assistantItems')
      }
    }
    return item
  })
  return Object.freeze(items)
}

function normalizeToolCall(
  item: OpenAIResponsesProviderOutputItem,
  index: number,
  limits: Readonly<OpenAIResponsesProviderTranscriptLimits>,
): OpenAIResponsesProviderTranscriptToolCall | null {
  if (item.type !== 'function_call' && !(item.type === 'custom_tool_call' && item.name === 'apply_patch')) return null
  const isCustom = item.type === 'custom_tool_call'
  const callId = item.call_id
  const name = item.name
  const argumentsJson = isCustom ? item.input : item.arguments
  if (
    typeof callId !== 'string'
    || !callId.trim()
    || callId !== callId.trim()
    || (limits.maxToolCallIdChars !== null && callId.length > limits.maxToolCallIdChars)
  ) return fail('invalid_tool_call', `Responses ${item.type} has an invalid call_id.`, `assistantItems[${index}].call_id`)
  if (
    typeof name !== 'string'
    || !name.trim()
    || name !== name.trim()
    || name.length > limits.maxToolNameChars
  ) return fail('invalid_tool_call', `Responses ${item.type} has an invalid name.`, `assistantItems[${index}].name`)
  if (typeof argumentsJson !== 'string' || (limits.maxToolArgumentsChars !== null && argumentsJson.length > limits.maxToolArgumentsChars)) {
    return fail('invalid_tool_call', `Responses ${item.type} has invalid ${isCustom ? 'input' : 'arguments'}.`, `assistantItems[${index}].${isCustom ? 'input' : 'arguments'}`)
  }
  return Object.freeze({ callId, name, argumentsJson })
}

function deriveToolCalls(
  items: readonly OpenAIResponsesProviderOutputItem[],
  limits: Readonly<OpenAIResponsesProviderTranscriptLimits>,
) {
  const calls = items
    .map((item, index) => normalizeToolCall(item, index, limits))
    .filter((call): call is OpenAIResponsesProviderTranscriptToolCall => Boolean(call))
  if (limits.maxToolCallsPerTurn !== null && calls.length > limits.maxToolCallsPerTurn) {
    return fail('limit_exceeded', 'Responses tool-call count exceeded its limit.', 'toolCalls')
  }
  const seen = new Set<string>()
  for (const call of calls) {
    if (seen.has(call.callId)) {
      return fail('duplicate_tool_call_id', 'Responses function_call ids must be unique per turn.', 'toolCalls')
    }
    seen.add(call.callId)
  }
  return Object.freeze(calls)
}

function cloneTranscript(
  transcript: OpenAIResponsesProviderTranscript,
  turns: OpenAIResponsesProviderTranscript['turns'],
  nextSequence = transcript.nextSequence,
): OpenAIResponsesProviderTranscript {
  return Object.freeze({ ...transcript, nextSequence, turns: Object.freeze([...turns]) })
}

function maximumSettlementReserveChars(
  toolCalls: readonly OpenAIResponsesProviderTranscriptToolCall[],
  limits: Readonly<OpenAIResponsesProviderTranscriptLimits>,
) {
  const toolCallCount = toolCalls.length
  if (toolCallCount === 0) return 0
  const aggregateContentChars = Math.min(
    toolCallCount * Math.min(limits.maxToolResultChars ?? Infinity, limits.maxToolResultBytes ?? Infinity),
    limits.maxToolResultsPerTurnBytes ?? Infinity,
  )
  // Every string code unit can expand to a six-character JSON escape. Reserve
  // bounded metadata as well so Host execution can always be durably settled.
  const imageCallCount = Math.min(
    RUNTIME_PROMPT_IMAGE_MAX_COUNT,
    toolCalls.filter((toolCall) => toolCall.name === 'view_image').length,
  )
  const imageBytes = Math.min(
    RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES,
    imageCallCount * RUNTIME_PROMPT_IMAGE_MAX_BYTES,
  )
  const imageSerializedChars = Math.ceil(imageBytes / 3) * 4
  return aggregateContentChars * 6
    + imageSerializedChars
    + imageCallCount * 512
    + toolCalls.reduce((total, call) => total + call.callId.length * 6 + 256, 0)
}

function fingerprintProviderEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim()
  if (!trimmed) fail('invalid_identity', 'Endpoint must not be empty.', 'endpoint')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return fail('invalid_identity', 'Endpoint must be an absolute URL.', 'endpoint')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    fail('invalid_identity', 'Endpoint must use http or https.', 'endpoint')
  }
  url.username = ''
  url.password = ''
  url.hash = ''
  if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '') || '/'
  return `sha256:${createHash('sha256').update(url.toString()).digest('hex')}`
}

export function createOpenAIResponsesProviderTranscriptIdentity(
  input: CreateOpenAIResponsesProviderTranscriptIdentityInput,
  override?: Partial<OpenAIResponsesProviderTranscriptLimits>,
): OpenAIResponsesProviderTranscriptIdentity {
  const limits = resolveLimits(override)
  return normalizeIdentity({
    sessionId: input.sessionId,
    provider: input.provider,
    endpointFingerprint: fingerprintProviderEndpoint(input.endpoint),
    credentialKeyId: input.credentialKeyId,
    model: input.model,
    profile: input.profile,
  }, limits)
}

export function fingerprintOpenAIResponsesProviderTranscriptIdentity(
  identity: OpenAIResponsesProviderTranscriptIdentity,
) {
  const canonical = JSON.stringify([
    OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_SCHEMA,
    identity.sessionId,
    identity.provider,
    identity.endpointFingerprint,
    identity.credentialKeyId,
    identity.model,
    identity.profile,
  ])
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`
}

export function createOpenAIResponsesProviderTranscript(
  identity: OpenAIResponsesProviderTranscriptIdentity,
  override?: Partial<OpenAIResponsesProviderTranscriptLimits>,
): OpenAIResponsesProviderTranscript {
  const limits = resolveLimits(override)
  return Object.freeze({
    schema: OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_SCHEMA,
    version: OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_VERSION,
    identity: normalizeIdentity(identity, limits),
    nextSequence: 0,
    turns: Object.freeze([]),
  })
}

export function isOpenAIResponsesProviderTranscriptTurnSettled(
  turn: OpenAIResponsesProviderTranscript['turns'][number],
) {
  const results = new Set(turn.toolResults.map((result) => result.callId))
  return turn.toolCalls.every((call) => results.has(call.callId))
}

function createAssistantTurn(sequence: number, items: readonly unknown[], limits: Readonly<OpenAIResponsesProviderTranscriptLimits>): OpenAIResponsesProviderTranscriptTurn {
  const assistantItems = normalizeAssistantItems(items, limits)
  return Object.freeze({ sequence, assistantItems, toolCalls: deriveToolCalls(assistantItems, limits), toolResults: Object.freeze([]) })
}

function checkSettlementCapacity(chars: number, turn: OpenAIResponsesProviderTranscriptTurn, limits: Readonly<OpenAIResponsesProviderTranscriptLimits>): void {
  if (limits.maxSerializedChars === null) return
  const reserve = maximumSettlementReserveChars(turn.toolCalls, limits)
  if (reserve > limits.maxSerializedChars || chars > limits.maxSerializedChars - reserve) {
    fail('limit_exceeded', 'Responses transcript leaves insufficient capacity for bounded Host settlement.', 'turns')
  }
}

export function appendOpenAIResponsesProviderAssistantTurn(
  transcript: OpenAIResponsesProviderTranscript,
  input: { readonly assistantItems: readonly unknown[] },
  override?: Partial<OpenAIResponsesProviderTranscriptLimits>,
): OpenAIResponsesProviderTranscript {
  const limits = resolveLimits(override)
  if (limits.maxTurns !== null && transcript.turns.length >= limits.maxTurns) {
    return fail('limit_exceeded', 'Responses transcript turn count exceeded its limit.', 'turns')
  }
  const trailing = transcript.turns.at(-1)
  if (trailing && !isOpenAIResponsesProviderTranscriptTurnSettled(trailing)) {
    return fail('unsettled_turn', 'Cannot append after an unsettled Responses tool turn.', 'turns')
  }
  const turn = createAssistantTurn(transcript.nextSequence, input.assistantItems, limits)
  const candidate = cloneTranscript(
    transcript,
    [...transcript.turns, turn],
    transcript.nextSequence + 1,
  )
  checkSettlementCapacity(measureJsonSerializedChars(candidate), turn, limits)
  return candidate
}

export function settleOpenAIResponsesProviderToolResult(
  transcript: OpenAIResponsesProviderTranscript,
  input: {
    readonly turnSequence: number
    readonly callId: string
    readonly output: string
    readonly images?: readonly RuntimePromptImage[]
    readonly isError: boolean
    readonly provenance: OpenAIResponsesProviderToolResultProvenance
  },
  override?: Partial<OpenAIResponsesProviderTranscriptLimits>,
): OpenAIResponsesProviderTranscript {
  const limits = resolveLimits(override)
  const turnIndex = transcript.turns.findIndex((turn) => turn.sequence === input.turnSequence)
  if (turnIndex < 0) return fail('unknown_tool_call_id', 'Responses transcript turn was not found.', 'turnSequence')
  const turn = transcript.turns[turnIndex]!
  if (!turn.toolCalls.some((call) => call.callId === input.callId)) {
    return fail('unknown_tool_call_id', 'Responses transcript tool call was not found.', 'callId')
  }
  const outputBytes = typeof input.output === 'string'
    ? Buffer.byteLength(input.output, 'utf8')
    : Number.POSITIVE_INFINITY
  if (
    typeof input.output !== 'string'
    || (limits.maxToolResultChars !== null && input.output.length > limits.maxToolResultChars)
    || (limits.maxToolResultBytes !== null && outputBytes > limits.maxToolResultBytes)
  ) {
    return fail('invalid_tool_result', 'Responses tool output is invalid or too large.', 'output')
  }
  const images = normalizeToolResultImages(input.images, 'images')
  const existing = turn.toolResults.find((result) => result.callId === input.callId)
  if (existing) {
    if (
      existing.output === input.output
      && JSON.stringify(existing.images ?? []) === JSON.stringify(images ?? [])
      && existing.isError === input.isError
      && existing.provenance === input.provenance
    ) return transcript
    return fail('conflicting_tool_result', 'Responses tool call already has a different result.', 'callId')
  }
  const result = rememberProviderToolResultAggregate(Object.freeze({
    callId: input.callId,
    output: input.output,
    ...(images ? { images } : {}),
    isError: input.isError,
    provenance: input.provenance,
  }), createProviderToolResultAggregate(outputBytes, images))
  const nextResults = Object.freeze([...turn.toolResults, result])
  const aggregate = appendProviderToolResultListAggregate(
    turn.toolResults,
    nextResults,
    result,
    (candidate) => createProviderToolResultAggregate(
      Buffer.byteLength(candidate.output, 'utf8'),
      candidate.images,
    ),
  )
  if (limits.maxToolResultsPerTurnBytes !== null && aggregate.contentBytes > limits.maxToolResultsPerTurnBytes) {
    return fail('limit_exceeded', 'Responses tool outputs exceed the aggregate turn limit.', 'output')
  }
  const updatedTurn = Object.freeze({
    ...turn,
    toolResults: nextResults,
  })
  const turns = transcript.turns.map((candidate, index) => index === turnIndex ? updatedTurn : candidate)
  return cloneTranscript(transcript, turns)
}

export function projectOpenAIResponsesProviderTranscriptInput(
  transcript: OpenAIResponsesProviderTranscript,
): OpenAIResponsesProviderOutputItem[] {
  const input: OpenAIResponsesProviderOutputItem[] = []
  for (const turn of transcript.turns) {
    if (!isOpenAIResponsesProviderTranscriptTurnSettled(turn)) {
      return fail('unsettled_turn', 'Cannot replay an unsettled Responses transcript.', 'turns')
    }
    input.push(...turn.assistantItems)
    const customCallIds = new Set(
      turn.assistantItems
        .filter((item) => item.type === 'custom_tool_call' && typeof item.call_id === 'string')
        .map((item) => item.call_id as string),
    )
    const resultByCallId = new Map(turn.toolResults.map((result) => [result.callId, result]))
    for (const call of turn.toolCalls) {
      const result = resultByCallId.get(call.callId)
      if (!result) return fail('unsettled_turn', 'Responses tool result is missing.', 'toolResults')
      input.push(Object.freeze({
        type: customCallIds.has(call.callId) ? 'custom_tool_call_output' : 'function_call_output',
        call_id: call.callId,
        output: result.images?.length
          ? Object.freeze([{
              type: 'input_text',
              text: result.output,
            }, ...result.images.map((image) => Object.freeze({
              type: 'input_image',
              image_url: runtimePromptImageDataUrl(image),
              detail: image.detail,
            }))])
          : result.output,
      }))
    }
  }
  return input
}

export function createOpenAIResponsesProviderToolCallReference(
  transcript: OpenAIResponsesProviderTranscript,
  turnSequence: number,
  toolCallId: string,
): ProviderToolCallReference {
  const turn = transcript.turns.find((candidate) => candidate.sequence === turnSequence)
  if (!turn?.toolCalls.some((call) => call.callId === toolCallId)) {
    return fail('unknown_tool_call_id', 'Cannot reference an unknown Responses tool call.', 'toolCallId')
  }
  return createProviderToolCallReference({
    protocol: 'openai-responses',
    transcriptKey: fingerprintOpenAIResponsesProviderTranscriptIdentity(transcript.identity),
    turnSequence,
    toolCallId,
  })
}

export function serializeOpenAIResponsesProviderTranscript(
  transcript: OpenAIResponsesProviderTranscript,
  override?: Partial<OpenAIResponsesProviderTranscriptLimits>,
) {
  const limits = resolveLimits(override)
  const normalized = normalizeTranscriptDocument(transcript, undefined, limits)
  const serialized = JSON.stringify(normalized)
  if (limits.maxSerializedChars !== null && serialized.length > limits.maxSerializedChars) {
    return fail('limit_exceeded', 'Responses transcript exceeded its serialized limit.', '$')
  }
  return serialized
}

function normalizePersistedToolCall(
  value: unknown,
  path: string,
  limits: Readonly<OpenAIResponsesProviderTranscriptLimits>,
) {
  const record = requireRecord(value, 'invalid_tool_call', path)
  return Object.freeze({
    callId: requireBoundedString(record.callId, {
      path: `${path}.callId`,
      maxChars: limits.maxToolCallIdChars,
      code: 'invalid_tool_call',
      nonEmpty: true,
      trimmed: true,
    }),
    name: requireBoundedString(record.name, {
      path: `${path}.name`,
      maxChars: limits.maxToolNameChars,
      code: 'invalid_tool_call',
      nonEmpty: true,
      trimmed: true,
    }),
    argumentsJson: requireBoundedString(record.argumentsJson, {
      path: `${path}.argumentsJson`,
      maxChars: limits.maxToolArgumentsChars,
      code: 'invalid_tool_call',
    }),
  })
}

function normalizePersistedToolResult(
  value: unknown,
  path: string,
  limits: Readonly<OpenAIResponsesProviderTranscriptLimits>,
): OpenAIResponsesProviderTranscriptToolResult {
  const record = requireRecord(value, 'invalid_tool_result', path)
  const callId = requireBoundedString(record.callId, {
    path: `${path}.callId`,
    maxChars: limits.maxToolCallIdChars,
    code: 'invalid_tool_result',
    nonEmpty: true,
    trimmed: true,
  })
  const output = requireBoundedString(record.output, {
    path: `${path}.output`,
    maxChars: limits.maxToolResultChars,
    code: 'invalid_tool_result',
  })
  const outputBytes = Buffer.byteLength(output, 'utf8')
  if (limits.maxToolResultBytes !== null && outputBytes > limits.maxToolResultBytes) {
    return fail('limit_exceeded', 'Responses tool output exceeds its UTF-8 byte limit.', `${path}.output`)
  }
  const images = normalizeToolResultImages(record.images, `${path}.images`)
  if (typeof record.isError !== 'boolean') {
    return fail('invalid_tool_result', 'Responses tool result isError must be boolean.', `${path}.isError`)
  }
  if (
    record.provenance !== 'host_execution'
    && record.provenance !== 'host_protocol'
    && record.provenance !== 'provider_observed'
  ) {
    return fail('invalid_tool_result', 'Responses tool result provenance is invalid.', `${path}.provenance`)
  }
  const result = Object.freeze({
    callId,
    output,
    ...(images ? { images } : {}),
    isError: record.isError,
    provenance: record.provenance,
  })
  return rememberProviderToolResultAggregate(
    result,
    createProviderToolResultAggregate(outputBytes, images),
  )
}

function normalizeTranscriptDocument(
  value: unknown,
  expectedIdentity: OpenAIResponsesProviderTranscriptIdentity | undefined,
  limits: Readonly<OpenAIResponsesProviderTranscriptLimits>,
) {
  const cloned = cloneBoundedJson(value, {
    path: '$',
    maxDepth: limits.maxJsonDepth === null ? null : limits.maxJsonDepth + 4,
    maxNodes: limits.maxDocumentJsonNodes,
    maxChars: limits.maxSerializedChars,
    code: 'invalid_document',
  })
  const raw = requireRecord(cloned, 'invalid_document', '$')
  if (raw.schema !== OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_SCHEMA) {
    return fail('invalid_schema', 'Responses transcript schema is invalid.', 'schema')
  }
  if (raw.version !== OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_VERSION) {
    return fail('unsupported_version', 'Responses transcript version is unsupported.', 'version')
  }
  const identity = normalizeIdentity(raw.identity, limits, true)
  if (expectedIdentity && !sameIdentity(identity, normalizeIdentity(expectedIdentity, limits))) {
    return fail('identity_mismatch', 'Responses transcript identity does not match its Host binding.', 'identity')
  }
  if (!Array.isArray(raw.turns)) {
    return fail('invalid_document', 'Responses transcript turns must be an array.', 'turns')
  }
  if (limits.maxTurns !== null && raw.turns.length > limits.maxTurns) {
    return fail('limit_exceeded', 'Responses transcript turn count exceeded its limit.', 'turns')
  }

  const base = createOpenAIResponsesProviderTranscript(identity, limits)
  const turns: OpenAIResponsesProviderTranscriptTurn[] = []
  // The validated empty document already accounts for both array brackets and nextSequence=0.
  let prefixChars = limits.maxSerializedChars === null ? 0 : measureJsonSerializedChars(base)
  for (const [index, rawTurnValue] of raw.turns.entries()) {
    const path = `turns[${index}]`
    const rawTurn = requireRecord(rawTurnValue, 'invalid_turn', path)
    const sequence = requireNonNegativeSafeInteger(rawTurn.sequence, 'invalid_turn', `${path}.sequence`)
    if (sequence !== turns.length || !Array.isArray(rawTurn.assistantItems)) {
      return fail('invalid_turn', 'Responses transcript turn sequence or assistant items are invalid.', path)
    }
    const previous = turns.at(-1)
    if (previous && previous.toolResults.length !== previous.toolCalls.length) {
      return fail('unsettled_turn', 'Cannot append after an unsettled Responses tool turn.', 'turns')
    }
    const canonicalTurn = createAssistantTurn(sequence, rawTurn.assistantItems, limits)
    if (limits.maxSerializedChars !== null) {
      prefixChars += Number(sequence !== 0) + String(sequence + 1).length - String(sequence).length + measureJsonSerializedChars(canonicalTurn)
      checkSettlementCapacity(prefixChars, canonicalTurn, limits)
    }

    if (!Array.isArray(rawTurn.toolCalls)) {
      return fail('invalid_tool_call', 'Responses transcript tool calls must be an array.', `${path}.toolCalls`)
    }
    const persistedCalls = rawTurn.toolCalls.map((call, callIndex) => normalizePersistedToolCall(
      call,
      `${path}.toolCalls[${callIndex}]`,
      limits,
    ))
    if (JSON.stringify(persistedCalls) !== JSON.stringify(canonicalTurn.toolCalls)) {
      return fail(
        'invalid_tool_call',
        'Persisted Responses tool calls do not match exact assistant output items.',
        `${path}.toolCalls`,
      )
    }

    if (!Array.isArray(rawTurn.toolResults)) {
      return fail('invalid_tool_result', 'Responses transcript tool results must be an array.', `${path}.toolResults`)
    }
    const resultByCallId = new Map<string, OpenAIResponsesProviderTranscriptToolResult>()
    const knownCalls = new Set(canonicalTurn.toolCalls.map(call => call.callId))
    for (const [resultIndex, rawResult] of rawTurn.toolResults.entries()) {
      const result = normalizePersistedToolResult(
        rawResult,
        `${path}.toolResults[${resultIndex}]`,
        limits,
      )
      if (!knownCalls.has(result.callId)) {
        return fail('unknown_tool_call_id', 'Responses tool result has no assistant call.', `${path}.toolResults[${resultIndex}].callId`)
      }
      if (resultByCallId.has(result.callId)) {
        return fail('invalid_tool_result', 'Responses tool call has more than one result.', `${path}.toolResults[${resultIndex}].callId`)
      }
      resultByCallId.set(result.callId, result)
    }
    const results: OpenAIResponsesProviderTranscriptToolResult[] = []
    for (const call of canonicalTurn.toolCalls) {
      const result = resultByCallId.get(call.callId)
      if (result) results.push(result)
    }
    const toolResults = Object.freeze(results)
    if (limits.maxToolResultsPerTurnBytes !== null) {
      const aggregate = measureProviderToolResultListAggregate(toolResults, result => createProviderToolResultAggregate(Buffer.byteLength(result.output, 'utf8'), result.images))
      if (aggregate.contentBytes > limits.maxToolResultsPerTurnBytes) return fail('limit_exceeded', 'Responses tool outputs exceed the aggregate turn limit.', 'output')
    }
    if (toolResults.length) {
      if (limits.maxSerializedChars !== null) prefixChars += measureJsonSerializedChars(toolResults) - 2
      turns.push(Object.freeze({ ...canonicalTurn, toolResults }))
    } else {
      turns.push(canonicalTurn)
    }
  }
  if (requireNonNegativeSafeInteger(raw.nextSequence, 'invalid_document', 'nextSequence') !== turns.length) {
    return fail('invalid_document', 'Responses transcript nextSequence is invalid.', 'nextSequence')
  }
  return Object.freeze({ ...base, nextSequence: turns.length, turns: Object.freeze(turns) })
}

function rejectUnsupportedFutureTranscriptEnvelope(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const schema = Object.getOwnPropertyDescriptor(value, 'schema')
  const version = Object.getOwnPropertyDescriptor(value, 'version')
  if (
    !schema
    || !('value' in schema)
    || schema.value !== OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_SCHEMA
    || !version
    || !('value' in version)
    || !Number.isSafeInteger(version.value)
    || version.value <= OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_VERSION
  ) return
  return fail('unsupported_version', 'Responses transcript version is unsupported.', 'version')
}

export function deserializeOpenAIResponsesProviderTranscript(
  serialized: string,
  options: {
    readonly expectedIdentity?: OpenAIResponsesProviderTranscriptIdentity
    readonly limits?: Partial<OpenAIResponsesProviderTranscriptLimits>
  } = {},
): OpenAIResponsesProviderTranscript {
  const limits = resolveLimits(options.limits)
  if (limits.maxSerializedChars !== null && serialized.length > limits.maxSerializedChars) {
    return fail('limit_exceeded', 'Responses transcript exceeded its serialized limit.', '$')
  }
  let raw: unknown
  try {
    raw = JSON.parse(serialized)
  } catch {
    return fail('invalid_json', 'Responses transcript is not valid JSON.', '$')
  }
  // Future additive fields may exceed this Host's current traversal budgets.
  // Inspect only own data descriptors before deep cloning so downgrade reads do
  // not invoke accessors or classify valid future bytes as corrupt.
  rejectUnsupportedFutureTranscriptEnvelope(raw)
  return normalizeTranscriptDocument(raw, options.expectedIdentity, limits)
}
