// SPDX-License-Identifier: MPL-2.0
import { requireSystemPromptCachePrefixLength, serializeCanonicalJson } from './cache.js'
import { snapshotHarnessFinalOutputContract } from './finalOutput.js'
import { cloneFrozenJsonValue, isJsonObject } from './json.js'
import { snapshotHarnessReasoningOptions } from './reasoning.js'
import {
  decodeHarnessContent,
  decodeHarnessSessionSnapshot,
} from './sessionCodec.js'
import {
  HarnessModelProtocolError,
} from './runtimeErrors.js'
import { HarnessAbortError, HarnessTimeoutError } from './runtimeServices.js'
import type {
  HarnessAssistantPart,
  HarnessContentPart,
  HarnessContextCheckpoint,
  HarnessExternalContext,
  HarnessFinalOutput,
  HarnessFinalOutputContract,
  HarnessMessage,
  HarnessModelFailure,
  HarnessModelMessage,
  HarnessModelUsage,
  HarnessProviderContinuation,
  HarnessReasoningOptions,
  HarnessRuntimeServices,
  HarnessHostedToolDescriptor,
  HarnessSessionCompactionInput,
  HarnessSessionImportExpectedSource,
  HarnessSessionImportInput,
  HarnessSessionSnapshot,
  HarnessTool,
  HarnessToolCall,
  HarnessToolDefinition,
  HarnessToolResult,
  HarnessTurnInput,
  HarnessTurnSnapshot,
  JsonObject,
  JsonValue,
} from './types.js'

export interface NormalizedHarnessTurnInput {
  readonly historyBoundary?: NonNullable<HarnessTurnInput['historyBoundary']>
  readonly forkToolDeclarations?: readonly HarnessToolDefinition[]
  readonly speedTier?: HarnessTurnInput['speedTier']
  readonly lifecycle?: NonNullable<HarnessTurnInput['lifecycle']>
  readonly sessionId: string
  readonly cacheIdentity?: string
  readonly turnId?: string
  readonly retryOf?: string
  readonly continueFromTurnId?: string
  readonly allowInterruptedContinuation?: true
  readonly inputMessageId?: string
  readonly reusedInputText?: Readonly<Record<string, string>>
  readonly formatAssistantText?: NonNullable<HarnessTurnInput['formatAssistantText']>
  readonly reuseInputMessage?: true
  readonly assistantMessageId?: string
  readonly assistantMetadata?: JsonObject
  readonly resolveTerminalAssistantMetadata?: () => JsonObject | undefined
  readonly subscribeSteering?: NonNullable<HarnessTurnInput['subscribeSteering']>
  readonly receiveSteering?: NonNullable<HarnessTurnInput['receiveSteering']>
  readonly message: readonly HarnessContentPart[]
  readonly modelId?: string
  readonly contextWindowTokens?: number
  readonly inputCapacityTokens?: number
  readonly autoCompactTriggerTokens?: number
  readonly initialInputTokenEstimate?: number
  readonly automaticTokenCompaction?: boolean
  readonly maxOutputTokens?: number
  readonly compactionMaxOutputTokens?: number
  readonly reasoning?: Readonly<HarnessReasoningOptions>
  readonly finalOutput?: Readonly<HarnessFinalOutputContract>
  readonly hostedTools?: readonly HarnessHostedToolDescriptor[]
  readonly systemPrompt?: string
  readonly systemPromptCachePrefixLength?: number
  readonly context: readonly HarnessExternalContext[]
  readonly metadata?: JsonObject
  readonly signal?: AbortSignal
}

export interface NormalizedHarnessSessionCompactionInput {
  readonly focusInstruction?: string
  readonly sessionId: string
  readonly cacheIdentity?: string
  readonly contextWindowTokens?: number
  readonly inputCapacityTokens?: number
  readonly compactionMaxOutputTokens?: number
  readonly reasoning?: Readonly<HarnessReasoningOptions>
  readonly context: readonly HarnessExternalContext[]
  readonly tools?: readonly HarnessToolDefinition[]
  readonly signal?: AbortSignal
}

export interface NormalizedHarnessSessionImportInput {
  readonly snapshot: HarnessSessionSnapshot
  readonly expectedSource: HarnessSessionImportExpectedSource
  readonly signal?: AbortSignal
}

const SESSION_IMPORT_SOURCE_TOKEN_MAX_CHARACTERS = 4_096

export function normalizeModelFailure(value: unknown): HarnessModelFailure | undefined {
  if (value === undefined) return undefined
  const kind = value && typeof value === 'object' && !Array.isArray(value) && 'kind' in value ? value.kind : undefined
  if (kind !== 'context_window_exceeded' && kind !== 'network_unreachable') {
    throw new HarnessModelProtocolError(
      'invalid_model_error',
      'The model emitted an invalid error event.',
    )
  }
  return Object.freeze({ kind })
}

export function requireIdentifier(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`)
  }
  return value
}

export function buildInterruptedModelMessages(
  output: Readonly<{
    id: string
    text: string
    reasoning: string
    assistantParts?: readonly HarnessAssistantPart[]
    providerActivities?: HarnessMessage['providerActivities']
    outcome?: HarnessMessage['outcome']
    modelVisibility?: HarnessMessage['modelVisibility']
    providerContinuation?: Readonly<HarnessProviderContinuation>
    calls: readonly HarnessToolCall[]
    modelMetadata: readonly JsonObject[]
    finalOutput?: Readonly<HarnessFinalOutput>
    metadata?: JsonObject
  }>,
  services: Pick<HarnessRuntimeServices, 'now'> & Readonly<{
    createMessageId: () => string
  }>,
): readonly HarnessMessage[] {
  const messages: HarnessMessage[] = [Object.freeze({
    id: output.id,
    role: 'assistant',
    content: Object.freeze(output.text
      ? [Object.freeze({ type: 'text' as const, text: output.text })]
      : []),
    createdAt: services.now(),
    ...(output.reasoning ? { reasoning: output.reasoning } : {}),
    ...(output.assistantParts?.length ? { assistantParts: output.assistantParts } : {}),
    ...(output.providerActivities?.length ? { providerActivities: output.providerActivities } : {}),
    ...(output.outcome === undefined ? {} : { outcome: output.outcome }),
    ...(output.modelVisibility === undefined ? {} : { modelVisibility: output.modelVisibility }),
    ...(output.providerContinuation === undefined ? {} : { providerContinuation: output.providerContinuation }),
    ...(output.modelMetadata.length === 0
      ? {} : { modelMetadata: output.modelMetadata }),
    ...(output.finalOutput === undefined ? {} : { finalOutput: output.finalOutput }),
    ...(output.calls.length === 0 ? {} : { toolCalls: output.calls }),
    ...(output.metadata === undefined ? {} : { metadata: output.metadata }),
  })]
  for (const call of output.calls) {
    messages.push(Object.freeze({
      id: services.createMessageId(),
      role: 'tool',
      ...(output.modelVisibility === undefined ? {} : { modelVisibility: output.modelVisibility }),
      content: Object.freeze([Object.freeze({
        type: 'text' as const,
        text: `Tool ${JSON.stringify(call.name)} was cancelled before execution.`,
      })]),
      createdAt: services.now(),
      toolResult: Object.freeze({
        callId: call.id,
        toolName: call.name,
        status: 'cancelled',
        isError: true,
      }),
      metadata: Object.freeze({
        code: 'model_turn_interrupted_before_tool_execution',
        handlerStarted: false,
        executed: false,
        targetStarted: false,
      }),
    }))
  }
  return Object.freeze(messages)
}

export function requireOptionalPositiveInteger(
  value: number | undefined,
  label: string,
): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new RangeError(`${label} must be a positive safe integer.`)
  }
}

export function cloneContent(
  content: readonly HarnessContentPart[],
  label: string,
): readonly HarnessContentPart[] {
  return decodeHarnessContent(content, label)
}

export function cloneMetadata(
  metadata: JsonObject | undefined,
  label: string,
): JsonObject | undefined {
  if (metadata === undefined) return undefined
  if (!isJsonObject(metadata)) throw new TypeError(`${label} must be a JSON object.`)
  return cloneFrozenJsonValue(metadata)
}

export function normalizeContext(
  context: readonly HarnessExternalContext[] | undefined,
): readonly HarnessExternalContext[] {
  if (context === undefined) return Object.freeze([])
  if (!Array.isArray(context)) throw new TypeError('context must be an array.')
  return Object.freeze(context.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(`context[${index}] must be an object.`)
    }
    if (entry.id !== undefined && typeof entry.id !== 'string') {
      throw new TypeError(`context[${index}].id must be a string.`)
    }
    if (entry.label !== undefined && typeof entry.label !== 'string') {
      throw new TypeError(`context[${index}].label must be a string.`)
    }
    const metadata = cloneMetadata(entry.metadata, `context[${index}].metadata`)
    return Object.freeze({
      ...(entry.id === undefined ? {} : { id: entry.id }),
      ...(entry.label === undefined ? {} : { label: entry.label }),
      content: cloneContent(entry.content, `context[${index}].content`),
      ...(metadata === undefined ? {} : { metadata }),
    })
  }))
}

function normalizeHostedTools(
  value: HarnessTurnInput['hostedTools'],
): readonly HarnessHostedToolDescriptor[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new TypeError('hostedTools must be an array.')
  const seen = new Set<string>()
  return Object.freeze(value.map((entry, index) => {
    const label = `hostedTools[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError(`${label} must be an object.`)
    }
    const capability = requireIdentifier(entry.capability, `${label}.capability`)
    const profileId = requireIdentifier(entry.profileId, `${label}.profileId`)
    const key = `${profileId}\0${capability}`
    if (seen.has(key)) throw new TypeError(`${label} repeats ${profileId} for ${capability}.`)
    seen.add(key)
    const options = cloneMetadata(entry.options, `${label}.options`)
    return Object.freeze({
      capability,
      profileId,
      ...(options === undefined ? {} : { options }),
    })
  }))
}

export function normalizeTurnInput(
  input: Readonly<HarnessTurnInput>,
): Readonly<NormalizedHarnessTurnInput> {
  if (!input || typeof input !== 'object') {
    throw new TypeError('Harness turn input must be an object.')
  }
  if (input.lifecycle !== undefined && (!input.lifecycle || typeof input.lifecycle !== 'object'
      || [input.lifecycle.beforeTurn, input.lifecycle.projectContext, input.lifecycle.beforeModelRequest, input.lifecycle.finalizeModelRequest, input.lifecycle.toolReceipt, input.lifecycle.beforeStop].some(callback => callback !== undefined && typeof callback !== 'function'))) {
    throw new TypeError('lifecycle callbacks must be functions.')
  }
  const sessionId = requireIdentifier(input.sessionId, 'sessionId')
  const cacheIdentity = input.cacheIdentity === undefined
    ? undefined
    : requireIdentifier(input.cacheIdentity, 'cacheIdentity')
  const turnId = input.turnId === undefined
    ? undefined
    : requireIdentifier(input.turnId, 'turnId')
  const inputMessageId = input.inputMessageId === undefined
    ? undefined
    : requireIdentifier(input.inputMessageId, 'inputMessageId')
  if (input.reuseInputMessage !== undefined && typeof input.reuseInputMessage !== 'boolean') {
    throw new TypeError('reuseInputMessage must be a boolean.')
  }
  if (input.reuseInputMessage === true && inputMessageId === undefined) {
    throw new TypeError('reuseInputMessage requires inputMessageId.')
  }
  const continueFromTurnId = input.continueFromTurnId === undefined
    ? undefined : requireIdentifier(input.continueFromTurnId, 'continueFromTurnId')
  if (input.allowInterruptedContinuation !== undefined && typeof input.allowInterruptedContinuation !== 'boolean') {
    throw new TypeError('allowInterruptedContinuation must be a boolean.')
  }
  if (input.allowInterruptedContinuation && continueFromTurnId === undefined) {
    throw new TypeError('Interrupted continuation requires continueFromTurnId.')
  }
  if (continueFromTurnId !== undefined && (input.retryOf !== undefined || input.reuseInputMessage === true)) {
    throw new TypeError('A runtime continuation cannot also retry or reuse an unowned input.')
  }
  const boundary = input.historyBoundary
  if (boundary !== undefined && (!boundary || !['append', 'restart'].includes(boundary.mode)
    || (boundary.expectedRevision !== null && (!Number.isSafeInteger(boundary.expectedRevision) || boundary.expectedRevision < 0))
    || (boundary.mode === 'restart' && (input.reuseInputMessage || input.retryOf !== undefined || continueFromTurnId !== undefined)))) {
    throw new TypeError('Invalid historyBoundary for this turn.')
  }
  const assistantMessageId = input.assistantMessageId === undefined
    ? undefined
    : requireIdentifier(input.assistantMessageId, 'assistantMessageId')
  if (inputMessageId !== undefined && inputMessageId === assistantMessageId) {
    throw new TypeError('inputMessageId and assistantMessageId must be distinct.')
  }
  const assistantMetadata = cloneMetadata(
    input.assistantMetadata,
    'assistantMetadata',
  )
  if (input.subscribeSteering !== undefined && typeof input.subscribeSteering !== 'function') throw new TypeError('subscribeSteering must be a function.')
  if (input.receiveSteering !== undefined && typeof input.receiveSteering !== 'function') {
    throw new TypeError('receiveSteering must be a function.')
  }
  if (input.resolveTerminalAssistantMetadata !== undefined
      && typeof input.resolveTerminalAssistantMetadata !== 'function') {
    throw new TypeError('resolveTerminalAssistantMetadata must be a function.')
  }
  const modelId = input.modelId === undefined
    ? undefined
    : requireIdentifier(input.modelId, 'modelId')
  if (input.systemPrompt !== undefined && typeof input.systemPrompt !== 'string') {
    throw new TypeError('systemPrompt must be a string.')
  }
  const systemPromptCachePrefixLength = requireSystemPromptCachePrefixLength(
    input.systemPromptCachePrefixLength, input.systemPrompt, 'systemPromptCachePrefixLength',
  )
  requireOptionalPositiveInteger(input.contextWindowTokens, 'contextWindowTokens')
  requireOptionalPositiveInteger(input.inputCapacityTokens, 'inputCapacityTokens')
  requireOptionalPositiveInteger(
    input.autoCompactTriggerTokens,
    'autoCompactTriggerTokens',
  )
  requireOptionalPositiveInteger(
    input.initialInputTokenEstimate,
    'initialInputTokenEstimate',
  )
  if (input.automaticTokenCompaction !== undefined
      && typeof input.automaticTokenCompaction !== 'boolean') {
    throw new TypeError('automaticTokenCompaction must be a boolean.')
  }
  requireOptionalPositiveInteger(input.maxOutputTokens, 'maxOutputTokens')
  requireOptionalPositiveInteger(
    input.compactionMaxOutputTokens,
    'compactionMaxOutputTokens',
  )
  if (input.contextWindowTokens !== undefined && input.inputCapacityTokens !== undefined) {
    throw new TypeError(
      'contextWindowTokens and inputCapacityTokens are mutually exclusive capacity contracts.',
    )
  }
  const metadata = cloneMetadata(input.metadata, 'metadata')
  const reasoning = snapshotHarnessReasoningOptions(input.reasoning)
  const finalOutput = snapshotHarnessFinalOutputContract(input.finalOutput)
  const speedTier = input.speedTier
  if (speedTier !== undefined && speedTier !== 'standard' && speedTier !== 'fast' && speedTier !== 'ultrafast' && speedTier !== 'flex') {
    throw new TypeError('speedTier is unsupported.')
  }
  const hostedTools = normalizeHostedTools(input.hostedTools)
  return Object.freeze({
    sessionId,
    ...(cacheIdentity === undefined ? {} : { cacheIdentity }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(input.lifecycle === undefined ? {} : { lifecycle: Object.freeze({ ...input.lifecycle }) }),
    ...(boundary && { historyBoundary: Object.freeze({ mode: boundary.mode, expectedRevision: boundary.expectedRevision }) }),
    ...(input.retryOf === undefined ? {} : { retryOf: requireIdentifier(input.retryOf, 'retryOf') }),
    ...(continueFromTurnId === undefined ? {} : { continueFromTurnId }),
    ...(input.allowInterruptedContinuation === true ? { allowInterruptedContinuation: true as const } : {}),
    ...(inputMessageId === undefined ? {} : { inputMessageId }),
    ...(input.reuseInputMessage && input.reusedInputText && { reusedInputText: Object.freeze({ ...input.reusedInputText }) }),
    ...(input.formatAssistantText && { formatAssistantText: input.formatAssistantText }),
    ...(input.reuseInputMessage === true ? { reuseInputMessage: true as const } : {}),
    ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
    ...(assistantMetadata === undefined ? {} : { assistantMetadata }),
    ...(input.subscribeSteering === undefined ? {} : { subscribeSteering: input.subscribeSteering }),
    ...(input.receiveSteering === undefined ? {} : { receiveSteering: input.receiveSteering }),
    ...(input.resolveTerminalAssistantMetadata === undefined
      ? {} : {
          resolveTerminalAssistantMetadata:
            input.resolveTerminalAssistantMetadata,
        }),
    message: cloneContent(input.message, 'message'),
    ...(modelId === undefined ? {} : { modelId }),
    ...(input.contextWindowTokens === undefined
      ? {} : { contextWindowTokens: input.contextWindowTokens }),
    ...(input.inputCapacityTokens === undefined
      ? {} : { inputCapacityTokens: input.inputCapacityTokens }),
    ...(input.autoCompactTriggerTokens === undefined
      ? {} : { autoCompactTriggerTokens: input.autoCompactTriggerTokens }),
    ...(input.initialInputTokenEstimate === undefined
      ? {} : { initialInputTokenEstimate: input.initialInputTokenEstimate }),
    ...(input.automaticTokenCompaction === undefined
      ? {} : { automaticTokenCompaction: input.automaticTokenCompaction }),
    ...(input.maxOutputTokens === undefined
      ? {} : { maxOutputTokens: input.maxOutputTokens }),
    ...(input.compactionMaxOutputTokens === undefined
      ? {} : { compactionMaxOutputTokens: input.compactionMaxOutputTokens }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(finalOutput === undefined ? {} : { finalOutput }),
    ...(speedTier === undefined ? {} : { speedTier }),
    ...(hostedTools === undefined ? {} : { hostedTools }),
    ...(input.forkToolDeclarations === undefined ? {} : { forkToolDeclarations: toolDefinitions(input.forkToolDeclarations) }),
    ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
    ...(systemPromptCachePrefixLength === undefined ? {} : { systemPromptCachePrefixLength }),
    context: normalizeContext(input.context),
    ...(metadata === undefined ? {} : { metadata }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
}

export function normalizeSessionCompactionInput(
  input: Readonly<HarnessSessionCompactionInput>,
): Readonly<NormalizedHarnessSessionCompactionInput> {
  if (!input || typeof input !== 'object') {
    throw new TypeError('Harness session compaction input must be an object.')
  }
  const sessionId = requireIdentifier(input.sessionId, 'sessionId')
  const cacheIdentity = input.cacheIdentity === undefined
    ? undefined
    : requireIdentifier(input.cacheIdentity, 'cacheIdentity')
  requireOptionalPositiveInteger(input.contextWindowTokens, 'contextWindowTokens')
  requireOptionalPositiveInteger(input.inputCapacityTokens, 'inputCapacityTokens')
  requireOptionalPositiveInteger(
    input.compactionMaxOutputTokens,
    'compactionMaxOutputTokens',
  )
  if (input.contextWindowTokens !== undefined && input.inputCapacityTokens !== undefined) {
    throw new TypeError(
      'contextWindowTokens and inputCapacityTokens are mutually exclusive capacity contracts.',
    )
  }
  if (input.focusInstruction !== undefined && typeof input.focusInstruction !== 'string') throw new TypeError('focusInstruction must be a string.')
  const focusInstruction = input.focusInstruction?.trim()
  const tools = input.tools === undefined ? undefined : toolDefinitions(input.tools)
  const reasoning = snapshotHarnessReasoningOptions(input.reasoning)
  return Object.freeze({
    sessionId,
    ...(focusInstruction ? { focusInstruction } : {}),
    ...(cacheIdentity === undefined ? {} : { cacheIdentity }),
    ...(input.contextWindowTokens === undefined
      ? {} : { contextWindowTokens: input.contextWindowTokens }),
    ...(input.inputCapacityTokens === undefined
      ? {} : { inputCapacityTokens: input.inputCapacityTokens }),
    ...(input.compactionMaxOutputTokens === undefined
      ? {} : { compactionMaxOutputTokens: input.compactionMaxOutputTokens }),
    ...(reasoning === undefined ? {} : { reasoning }),
    context: normalizeContext(input.context),
    ...(tools === undefined ? {} : { tools }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
}

function normalizeSessionImportExpectedSource(
  value: unknown,
): HarnessSessionImportExpectedSource {
  if (!isJsonObject(value)) {
    throw new TypeError('expectedSource must be a JSON object.')
  }
  const source = cloneFrozenJsonValue(value)
  const keys = Object.keys(source).sort()
  if (source.kind === 'absent') {
    if (keys.length !== 1 || keys[0] !== 'kind') {
      throw new TypeError('absent expectedSource must contain only kind.')
    }
    return Object.freeze({ kind: 'absent' })
  }
  if (source.kind !== 'source_revision') {
    throw new TypeError('expectedSource.kind is unsupported.')
  }
  if (keys.length !== 2 || keys[0] !== 'kind' || keys[1] !== 'token') {
    throw new TypeError('source_revision expectedSource must contain kind and token.')
  }
  if (
    typeof source.token !== 'string'
    || !source.token.trim()
    || source.token !== source.token.trim()
    || /[\0\r\n]/u.test(source.token)
    || source.token.length > SESSION_IMPORT_SOURCE_TOKEN_MAX_CHARACTERS
  ) {
    throw new TypeError(
      `expectedSource.token must be a normalized non-empty string of at most ${SESSION_IMPORT_SOURCE_TOKEN_MAX_CHARACTERS} characters.`,
    )
  }
  return Object.freeze({ kind: 'source_revision', token: source.token })
}

export function normalizeSessionImportInput(
  input: Readonly<HarnessSessionImportInput>,
): Readonly<NormalizedHarnessSessionImportInput> {
  if (!input || typeof input !== 'object') {
    throw new TypeError('Harness session import input must be an object.')
  }
  return Object.freeze({
    snapshot: decodeHarnessSessionSnapshot(input.snapshot),
    expectedSource: normalizeSessionImportExpectedSource(input.expectedSource),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
}

export function normalizeUsage(usage: HarnessModelUsage): HarnessModelUsage {
  const normalized: { -readonly [K in keyof HarnessModelUsage]: HarnessModelUsage[K] } = {}
  if (usage.inputTokensScope !== undefined) {
    if (usage.inputTokensScope !== 'request_input' && usage.inputTokensScope !== 'billing') {
      throw new HarnessModelProtocolError('invalid_model_usage', 'Model usage input token scope is invalid.')
    }
    normalized.inputTokensScope = usage.inputTokensScope
  }
  for (const key of [
    'requestInputTokens',
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'cacheMeasuredInputTokens',
    'cacheWriteInputTokens',
    'reasoningOutputTokens',
    'totalTokens',
  ] as const) {
    const value = usage[key]
    if (value !== undefined) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new HarnessModelProtocolError(
          'invalid_model_usage',
          `Model usage field ${key} must be a non-negative safe integer.`,
        )
      }
      normalized[key] = value
    }
  }
  if (usage.cacheWriteTokensByTtl) {
    const writes: Record<string, number> = {}
    for (const ttl of ['5m', '30m', '1h', '12h'] as const) {
      const n = usage.cacheWriteTokensByTtl[ttl]
      if (n === undefined) continue
      if (!Number.isSafeInteger(n) || n < 0) throw new HarnessModelProtocolError('invalid_model_usage', 'Invalid cache write count.')
      writes[ttl] = n
    }
    if (Object.keys(writes).length) normalized.cacheWriteTokensByTtl = Object.freeze(writes)
  }
  return Object.freeze(normalized)
}

export function normalizeModelMetadata(metadata: JsonObject): JsonObject {
  if (!isJsonObject(metadata)) {
    throw new HarnessModelProtocolError(
      'invalid_model_metadata',
      'Model metadata must be a finite, acyclic JSON object.',
    )
  }
  return cloneFrozenJsonValue(metadata)
}

export function normalizeToolCall(call: HarnessToolCall): HarnessToolCall {
  if (!call || typeof call !== 'object') {
    throw new HarnessModelProtocolError('invalid_tool_call', 'Model tool call must be an object.')
  }
  if (typeof call.id !== 'string' || !call.id.trim()) {
    throw new HarnessModelProtocolError(
      'invalid_tool_call_id',
      'Model tool call must have a non-empty ID.',
    )
  }
  if (typeof call.name !== 'string' || !call.name.trim()) {
    throw new HarnessModelProtocolError(
      'invalid_tool_call_name',
      'Model tool call must have a non-empty name.',
    )
  }
  if (typeof call.argumentsJson !== 'string' || (call.arguments !== null && !isJsonObject(call.arguments))) {
    throw new HarnessModelProtocolError(
      'invalid_tool_call_arguments',
      'Model tool-call arguments must be an object or an explicit invalid-arguments marker with raw JSON.',
    )
  }
  if (call.async !== undefined && typeof call.async !== 'boolean') throw new HarnessModelProtocolError('invalid_tool_call', 'async must be boolean.')
  const asyncFlag = call.async === undefined ? {} : { async: call.async }
  let parsedArguments: unknown
  try {
    parsedArguments = JSON.parse(call.argumentsJson) as unknown
  } catch {
    if (call.arguments !== null) {
      throw new HarnessModelProtocolError(
        'invalid_tool_call_arguments_json',
        'Parsed tool-call arguments cannot accompany invalid raw JSON.',
      )
    }
  }
  if (call.arguments === null) {
    if (isJsonObject(parsedArguments)) {
      throw new HarnessModelProtocolError('tool_call_arguments_mismatch', 'The invalid-arguments marker contradicts valid object JSON.')
    }
    return Object.freeze({ id: call.id, name: call.name, arguments: null, argumentsJson: call.argumentsJson, ...asyncFlag })
  }
  if (!isJsonObject(parsedArguments)
      || serializeCanonicalJson(parsedArguments)
        !== serializeCanonicalJson(call.arguments)) {
    throw new HarnessModelProtocolError(
      'tool_call_arguments_mismatch',
      'Model tool-call arguments and argumentsJson must describe the same JSON object.',
    )
  }
  const argumentsValue = cloneFrozenJsonValue(call.arguments)
  return Object.freeze({
    id: call.id,
    name: call.name,
    arguments: argumentsValue,
    argumentsJson: serializeCanonicalJson(argumentsValue),
    ...asyncFlag,
  })
}

export function normalizeToolResult(result: HarnessToolResult): HarnessToolResult {
  if (!result || typeof result !== 'object') {
    throw new TypeError('Tool result must be an object.')
  }
  if (result.status !== 'completed'
      && result.status !== 'failed'
      && result.status !== 'cancelled'
      && result.status !== 'indeterminate') {
    throw new TypeError('Tool result has an unknown status.')
  }
  if (result.retryable !== undefined && typeof result.retryable !== 'boolean') {
    throw new TypeError('Tool result retryable must be a boolean.')
  }
  const metadata = cloneMetadata(result.metadata, 'Tool result metadata')
  return Object.freeze({
    status: result.status,
    content: cloneContent(result.content, 'Tool result content'),
    ...(metadata === undefined ? {} : { metadata }),
    ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
  })
}

export function messageToModelMessage(message: HarnessMessage): HarnessModelMessage {
  const value = {
    role: message.role,
    content: message.finalOutput === undefined
      ? message.content
      : [Object.freeze({
          type: 'text' as const,
          text: message.finalOutput.canonicalJson,
        })],
    ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls }),
    ...(message.providerContinuation === undefined ? {} : { providerContinuation: message.providerContinuation }),
    ...(message.toolResult === undefined ? {} : { toolResult: message.toolResult }),
  }
  return cloneFrozenJsonValue(
    value as unknown as JsonValue,
  ) as unknown as HarnessModelMessage
}

export function toolDefinitions(
  tools: readonly (HarnessToolDefinition & Pick<HarnessTool, 'modelVisibility'>)[],
): readonly HarnessToolDefinition[] {
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array.')
  const names = new Set<string>()
  return Object.freeze(tools.flatMap((tool) => {
    if (!tool || typeof tool !== 'object') {
      throw new TypeError('Tool definition must be an object.')
    }
    const name = requireIdentifier(tool.name, 'Tool name')
    if (names.has(name)) throw new TypeError(`Duplicate tool name: ${name}`)
    names.add(name)
    if (tool.description !== undefined && typeof tool.description !== 'string') {
      throw new TypeError(`Tool ${JSON.stringify(name)} description must be a string.`)
    }
    if (tool.async !== undefined && typeof tool.async !== 'boolean') throw new TypeError('Tool async must be boolean.')
    if (tool.modelVisibility !== undefined && tool.modelVisibility !== 'direct' && tool.modelVisibility !== 'programmatic') {
      throw new TypeError(`Tool ${JSON.stringify(name)} has an unknown model visibility.`)
    }
    const inputSchema = cloneFrozenJsonValue(
      tool.inputSchema as unknown as JsonValue,
    ) as unknown as HarnessToolDefinition['inputSchema']
    // Execution owns validation (Core subset or Host standard-schema port).
    // Model projection only snapshots the same JSON-safe object contract.
    if (!isJsonObject(inputSchema) || inputSchema.type !== 'object') throw new TypeError(`Tool ${JSON.stringify(name)} input schema must describe an object.`)
    if (tool.modelVisibility === 'programmatic') return []
    return [Object.freeze({
      name,
      ...(tool.async === undefined ? {} : { async: tool.async }),
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema,
    })]
  }))
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return typeof error === 'string' && error.trim() ? error : 'Harness turn failed.'
}

export function errorCode(error: unknown): string | undefined {
  if (error instanceof HarnessTimeoutError) return 'operation_timeout'
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.trim()) return code
  }
  return undefined
}

export function isCancellation(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || error instanceof HarnessAbortError
}

export function isRetryableModelError(error: unknown, allowUnclassified = true): boolean {
  if (error instanceof HarnessAbortError || error instanceof HarnessModelProtocolError) return false
  if (error instanceof HarnessTimeoutError) return true
  if (error && typeof error === 'object' && 'retryable' in error) {
    const retryable = (error as { retryable?: unknown }).retryable
    if (typeof retryable === 'boolean') return retryable
  }
  return allowUnclassified
}

export function applicableCheckpoint(
  session: HarnessSessionSnapshot,
): HarnessContextCheckpoint | undefined {
  let latest: HarnessContextCheckpoint | undefined
  let latestIndex = -1
  for (const [index, checkpoint] of session.contextCheckpoints.entries()) {
    if (checkpoint.sourceMessageCount !== checkpoint.sourceMessageIds.length
        || checkpoint.sourceMessageCount > session.messages.length
        || !checkpoint.sourceMessageIds.every(
          (id, messageIndex) => session.messages[messageIndex]?.id === id,
        )) continue
    if (latest === undefined
        || checkpoint.sourceMessageCount > latest.sourceMessageCount
        || checkpoint.sourceMessageCount === latest.sourceMessageCount
          && index > latestIndex) {
      latest = checkpoint
      latestIndex = index
    }
  }
  return latest
}

export function replaceTurn(
  turns: readonly HarnessTurnSnapshot[],
  turnId: string,
  update: (turn: HarnessTurnSnapshot) => HarnessTurnSnapshot,
): readonly HarnessTurnSnapshot[] {
  let found = false
  const next = turns.map((turn) => {
    if (turn.id !== turnId) return turn
    found = true
    return update(turn)
  })
  if (!found) throw new Error(`Harness turn not found: ${turnId}`)
  return Object.freeze(next)
}

export function interruptedToolResult(toolName: string): HarnessToolResult {
  return Object.freeze({
    status: 'indeterminate',
    content: Object.freeze([Object.freeze({
      type: 'text' as const,
      text: `Tool ${JSON.stringify(toolName)} was interrupted before a durable result was recorded; its outcome is unknown.`,
    })]),
    metadata: Object.freeze({ code: 'interrupted_tool_execution' }),
    retryable: false,
  })
}
