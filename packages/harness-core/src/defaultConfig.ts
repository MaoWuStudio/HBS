// SPDX-License-Identifier: MPL-2.0
export interface HarnessCoreConfig {
  readonly transcript: Readonly<{
    maxAssistantTextCharacters: number | null
    maxAssistantReasoningCharacters: number | null
    /** Optional caller-selected metadata budgets; null preserves complete observations. */
    maxAssistantMetadataCharacters: number | null
    maxModelMetadataEvents: number | null
    maxModelMetadataCharacters: number | null
    maxFinishReasonCharacters: number | null
  }>
  readonly context: Readonly<{
    defaultContextWindowTokens: number
    reservedOutputTokens: number
    /** Optional compatibility override. HBS does not impose a compaction-only output ceiling. */
    compactionMaxOutputTokens?: number
    compactAtRatio: number
    compactToRatio: number
    /** Compatibility hint for host estimators; the UTF-8-byte default ignores it. */
    approximateCharactersPerToken: number
    messageOverheadTokens: number
    imageTokenEstimate: number
    minimumMessagesBeforeCompaction: number
    /** Shared retention budget for user images, original user text and complete recent groups. */
    retainRecentTokens: number
    /** Compatibility ceiling applied after the token budget. */
    retainRecentMessages: number
  }>
  readonly toolLoop: Readonly<{
    /** Optional caller-selected budgets; null does not limit normal work. */
    maxModelTurns: number | null
    maxToolCallsPerModelTurn: number | null
    maxToolExecutions: number | null
    /** null leaves distinct calls unrestricted; exact call replay is still deduplicated. */
    maxIdenticalCallsPerTurn: number | null
    /** Bounded in-turn recovery budget when max_tokens truncates tool-call argument generation; 0 disables automatic split recovery. */
    maxTruncatedToolCallRecoveries: number
    maxContentFilterRecoveries: number
    /** Optional caller-selected text budget; null preserves the complete tool result. */
    maxToolResultCharacters: number | null
    /** Host-selected tools whose text must reach the model without per-result clipping. */
    preserveToolResultTextFor: readonly string[]
    /** Optional caller-selected image count; null preserves every tool image. */
    maxToolResultImages: number | null
    /** Optional caller-selected UTF-8 source/metadata bytes retained from each tool result's images; null preserves every image. */
    maxToolResultImageSourceBytes: number | null
  }>
  readonly retry: Readonly<{
    /** Explicit caller budget; null keeps recoverable requests waiting until cancellation. */
    maxAttempts: number | null
    /** Whether unclassified thrown exceptions may auto-retry when maxAttempts is non-null. */
    allowUnclassified?: boolean
    maxUnreachableWindowMs?: number | null
    baseDelayMs: number
    maxDelayMs: number
    /** Multiplicative jitter, from 0 (deterministic) to 1. */
    jitterRatio: number
  }>
  readonly timeout: Readonly<{
    /** Optional total request deadline. By default the Provider owns stream timeouts. */
    modelMs: number | null
    /** Optional caller-selected leaf-tool deadline; individual tools own their defaults. */
    toolMs: number | null
    streamCleanupMs: number
  }>
}

export const DEFAULT_HARNESS_CONFIG: Readonly<HarnessCoreConfig> = Object.freeze({
  transcript: Object.freeze({
    maxAssistantTextCharacters: null,
    maxAssistantReasoningCharacters: null,
    maxAssistantMetadataCharacters: null,
    maxModelMetadataEvents: null,
    maxModelMetadataCharacters: null,
    maxFinishReasonCharacters: null,
  }),
  context: Object.freeze({
    defaultContextWindowTokens: 32_768,
    reservedOutputTokens: 4_096,
    // Compatibility fallback for hosts that do not provide an absolute
    // autoCompactTriggerTokens value.
    compactAtRatio: 0.8,
    compactToRatio: 0.5,
    approximateCharactersPerToken: 4,
    messageOverheadTokens: 4,
    imageTokenEstimate: 1_843,
    minimumMessagesBeforeCompaction: 8,
    retainRecentTokens: 64_000,
    retainRecentMessages: Number.MAX_SAFE_INTEGER,
  }),
  toolLoop: Object.freeze({
    maxModelTurns: null,
    maxToolCallsPerModelTurn: null,
    maxToolExecutions: null,
    maxIdenticalCallsPerTurn: null,
    maxTruncatedToolCallRecoveries: 0,
    maxContentFilterRecoveries: 0,
    maxToolResultCharacters: null,
    preserveToolResultTextFor: Object.freeze([]),
    maxToolResultImages: null,
    maxToolResultImageSourceBytes: null,
  }),
  retry: Object.freeze({
    maxAttempts: 3,
    maxUnreachableWindowMs: null,
    baseDelayMs: 250,
    maxDelayMs: 2_000,
    jitterRatio: 0,
  }),
  timeout: Object.freeze({
    modelMs: null,
    toolMs: null,
    streamCleanupMs: 5_000,
  }),
})

export type HarnessCoreConfigOverrides = Readonly<{
  transcript?: Partial<HarnessCoreConfig['transcript']>
  context?: Partial<HarnessCoreConfig['context']>
  toolLoop?: Partial<HarnessCoreConfig['toolLoop']>
  retry?: Partial<HarnessCoreConfig['retry']>
  timeout?: Partial<HarnessCoreConfig['timeout']>
}>

function positiveInteger(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer.`)
  }
  return value
}

function ratio(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new RangeError(`${name} must be greater than 0 and less than 1.`)
  }
  return value
}

export function resolveHarnessConfig(
  overrides: HarnessCoreConfigOverrides = {},
): Readonly<HarnessCoreConfig> {
  const transcript = { ...DEFAULT_HARNESS_CONFIG.transcript, ...overrides.transcript }
  const context = { ...DEFAULT_HARNESS_CONFIG.context, ...overrides.context }
  const toolLoop = { ...DEFAULT_HARNESS_CONFIG.toolLoop, ...overrides.toolLoop }
  const retry = { ...DEFAULT_HARNESS_CONFIG.retry, ...overrides.retry }
  const timeout = { ...DEFAULT_HARNESS_CONFIG.timeout, ...overrides.timeout }

  for (const [name, value] of Object.entries(transcript)) {
    if (value === null) continue
    positiveInteger(`transcript.${name}`, value)
  }
  positiveInteger('context.defaultContextWindowTokens', context.defaultContextWindowTokens)
  positiveInteger('context.reservedOutputTokens', context.reservedOutputTokens)
  if (context.compactionMaxOutputTokens !== undefined) {
    positiveInteger('context.compactionMaxOutputTokens', context.compactionMaxOutputTokens)
  }
  ratio('context.compactAtRatio', context.compactAtRatio)
  ratio('context.compactToRatio', context.compactToRatio)
  if (context.compactToRatio >= context.compactAtRatio) {
    throw new RangeError('context.compactToRatio must be lower than context.compactAtRatio.')
  }
  positiveInteger('context.approximateCharactersPerToken', context.approximateCharactersPerToken)
  positiveInteger('context.messageOverheadTokens', context.messageOverheadTokens)
  positiveInteger('context.imageTokenEstimate', context.imageTokenEstimate)
  positiveInteger('context.minimumMessagesBeforeCompaction', context.minimumMessagesBeforeCompaction)
  positiveInteger('context.retainRecentTokens', context.retainRecentTokens)
  positiveInteger('context.retainRecentMessages', context.retainRecentMessages)

  for (const [name, value] of Object.entries(toolLoop)) {
    if (name === 'preserveToolResultTextFor' || name === 'maxTruncatedToolCallRecoveries' || name === 'maxContentFilterRecoveries' || value === null) continue
    positiveInteger(`toolLoop.${name}`, value)
  }
  for (const key of ['maxTruncatedToolCallRecoveries', 'maxContentFilterRecoveries'] as const) {
    if (!Number.isSafeInteger(toolLoop[key]) || toolLoop[key] < 0) {
      throw new RangeError(`toolLoop.${key} must be a non-negative safe integer.`)
    }
  }
  if (!Array.isArray(toolLoop.preserveToolResultTextFor)
    || toolLoop.preserveToolResultTextFor.some((name) => typeof name !== 'string' || !name.trim())) {
    throw new TypeError('toolLoop.preserveToolResultTextFor must contain non-empty tool names.')
  }
  toolLoop.preserveToolResultTextFor = Object.freeze([...toolLoop.preserveToolResultTextFor])
  if (retry.maxUnreachableWindowMs != null && (!Number.isSafeInteger(retry.maxUnreachableWindowMs) || retry.maxUnreachableWindowMs < 0)) {
    throw new RangeError('retry.maxUnreachableWindowMs must be a non-negative safe integer or null.')
  }
  if (retry.maxAttempts !== null) positiveInteger('retry.maxAttempts', retry.maxAttempts)
  if (retry.allowUnclassified !== undefined && typeof retry.allowUnclassified !== 'boolean') {
    throw new TypeError('retry.allowUnclassified must be a boolean.')
  }
  if (!Number.isFinite(retry.jitterRatio) || retry.jitterRatio < 0 || retry.jitterRatio > 1) {
    throw new RangeError('retry.jitterRatio must be between 0 and 1.')
  }
  positiveInteger('retry.baseDelayMs', retry.baseDelayMs)
  positiveInteger('retry.maxDelayMs', retry.maxDelayMs)
  if (retry.maxDelayMs < retry.baseDelayMs) {
    throw new RangeError('retry.maxDelayMs must not be lower than retry.baseDelayMs.')
  }
  if (timeout.modelMs !== null) positiveInteger('timeout.modelMs', timeout.modelMs)
  if (timeout.toolMs !== null) positiveInteger('timeout.toolMs', timeout.toolMs)
  positiveInteger('timeout.streamCleanupMs', timeout.streamCleanupMs)

  return Object.freeze({
    transcript: Object.freeze(transcript),
    context: Object.freeze(context),
    toolLoop: Object.freeze(toolLoop),
    retry: Object.freeze(retry),
    timeout: Object.freeze(timeout),
  })
}
