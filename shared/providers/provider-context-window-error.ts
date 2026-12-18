// SPDX-License-Identifier: MPL-2.0
import type {
  ProviderContextWindowOverflowAdapter,
  ProviderContextWindowOverflowEvidence,
} from './modelCapabilities'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export type ProviderContextWindowErrorAdapter = ProviderContextWindowOverflowAdapter

const EXPLICIT_CONTEXT_WINDOW_ERROR_CODES = new Set([
  'context_length_exceeded',
  'context_window_exceeded',
  'input_too_long',
  'model_context_window_exceeded',
  'prompt_too_long',
])

function normalizedCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return normalized || undefined
}

type ParsedOverflowLimit = Pick<
  ProviderContextWindowOverflowEvidence,
  'limitKind' | 'maximumTokens' | 'requestedTokens'
>

const INPUT_MAXIMUM_FIELDS = [
  'max_input_tokens',
  'maxInputTokens',
  'maximum_input_tokens',
  'maximumInputTokens',
  'input_token_limit',
  'inputTokenLimit',
  'max_prompt_tokens',
  'maxPromptTokens',
] as const

const TOTAL_MAXIMUM_FIELDS = [
  'max_context_tokens',
  'maxContextTokens',
  'maximum_context_tokens',
  'maximumContextTokens',
  'context_window',
  'contextWindow',
  'context_length',
  'contextLength',
  'max_model_len',
  'maxModelLen',
] as const

const INPUT_REQUESTED_FIELDS = [
  'requested_input_tokens',
  'requestedInputTokens',
  'input_tokens',
  'inputTokens',
  'prompt_tokens',
  'promptTokens',
  'token_count',
  'tokenCount',
] as const

const TOTAL_REQUESTED_FIELDS = [
  'requested_tokens',
  'requestedTokens',
  'request_tokens',
  'requestTokens',
  'total_tokens',
  'totalTokens',
] as const

function boundedTokenCount(value: unknown): number | undefined {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(value.trim())
      ? Number(value.replaceAll(',', '').trim())
      : Number.NaN
  return Number.isSafeInteger(numeric)
    && numeric >= 1
    ? numeric
    : undefined
}

function tokenField(
  records: readonly Record<string, unknown>[],
  fields: readonly string[],
): { present: boolean; value?: number } {
  const values: number[] = []
  let present = false
  for (const record of records) {
    for (const field of fields) {
      if (!(field in record)) continue
      present = true
      const value = boundedTokenCount(record[field])
      if (!value) return { present: true }
      values.push(value)
    }
  }
  if (!present) return { present: false }
  const unique = [...new Set(values)]
  return unique.length === 1 ? { present: true, value: unique[0] } : { present: true }
}

function unwrapErrorRecords(error: unknown): {
  record: Record<string, unknown> | undefined
  nested: Record<string, unknown> | undefined
  inner: Record<string, unknown> | undefined
} {
  const record = isRecord(error) ? error : undefined
  const nested = isRecord(record?.error) ? record.error : undefined
  const inner = isRecord(nested?.error) ? nested.error : undefined
  return { record, nested, inner }
}

function evidenceRecords(
  record: Record<string, unknown> | undefined,
  nested: Record<string, unknown> | undefined,
  inner: Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  const candidates = [
    inner,
    isRecord(inner?.details) ? inner.details : undefined,
    nested,
    isRecord(nested?.details) ? nested.details : undefined,
    record,
    isRecord(record?.details) ? record.details : undefined,
  ]
  return [...new Set(candidates.filter((value): value is Record<string, unknown> => Boolean(value)))]
}

function parsedLimit(
  limitKind: ParsedOverflowLimit['limitKind'],
  maximumTokens: unknown,
  requestedTokens?: unknown,
): ParsedOverflowLimit | undefined {
  const maximum = boundedTokenCount(maximumTokens)
  if (!maximum) return undefined
  if (requestedTokens === undefined) return { limitKind, maximumTokens: maximum }
  const requested = boundedTokenCount(requestedTokens)
  if (!requested || requested <= maximum) return undefined
  return { limitKind, maximumTokens: maximum, requestedTokens: requested }
}

function parseAnthropicOverflowMessage(message: string): ParsedOverflowLimit | undefined {
  const normalized = message.trim()
  const match = /^prompt is too long:\s*([\d,]+)\s+tokens\s*>\s*([\d,]+)\s+maximum(?:\s+tokens)?\.?$/iu
    .exec(normalized)
  if (match) return parsedLimit('input', match[2], match[1])
  const combined = /^input length and `?max_tokens`? exceed context limit:\s*([\d,]+)\s*\+\s*([\d,]+)\s*>\s*([\d,]+)(?:,\s*decrease input length or `?max_tokens`? and try again)?\.?$/iu
    .exec(normalized)
  if (!combined) return undefined
  const input = boundedTokenCount(combined[1])
  const maxTokens = boundedTokenCount(combined[2])
  return input && maxTokens ? parsedLimit('total', combined[3], input + maxTokens) : undefined
}

function parseGoogleOverflowMessage(message: string): ParsedOverflowLimit | undefined {
  const match = /^(?:400\s+)?(?:the\s+)?input token count \(([\d,]+)\) exceeds the maximum number of tokens(?:\s+allowed)? \(([\d,]+)\)\.?$/iu
    .exec(message.trim())
  return match ? parsedLimit('input', match[2], match[1]) : undefined
}

function parseCodeConfirmedOverflowMessage(message: string): ParsedOverflowLimit | undefined {
  const normalized = message.trim()
  let match = /^the input token count \(([\d,]+)\) exceeds the maximum number of tokens allowed \(([\d,]+)\)\.?$/iu
    .exec(normalized)
  if (match) return parsedLimit('input', match[2], match[1])

  match = /^this model's maximum prompt length is ([\d,]+)(?:\s+tokens)? but the request contains ([\d,]+)\s+tokens?\.?$/iu
    .exec(normalized)
  if (match) return parsedLimit('input', match[1], match[2])

  match = /^your request exceeded model token limit:\s*([\d,]+)\s*\(requested:\s*([\d,]+)\)\.?$/iu
    .exec(normalized)
  if (match) return parsedLimit('total', match[1], match[2])

  match = /^this model's maximum context length is ([\d,]+)\s+tokens?\. however, (?:your messages resulted in|you requested) ([\d,]+)\s+tokens?(?:\. please reduce the length of the messages(?:, or completion)?\.)?$/iu
    .exec(normalized)
  return match ? parsedLimit('total', match[1], match[2]) : undefined
}

function hasExplicitOverflowTokenSentence(message: string): boolean {
  const normalized = message.trim()
  return /^prompt is too long:\s*[\d,]+\s+tokens\s*>\s*[\d,]+\s+maximum(?:\s+tokens)?\.?$/iu.test(normalized)
    || /^input length and `?max_tokens`? exceed context limit:\s*[\d,]+\s*\+\s*[\d,]+\s*>\s*[\d,]+(?:,\s*decrease input length or `?max_tokens`? and try again)?\.?$/iu.test(normalized)
    || /^the input token count \([\d,]+\) exceeds the maximum number of tokens allowed \([\d,]+\)\.?$/iu.test(normalized)
    || /^this model's maximum prompt length is [\d,]+(?:\s+tokens)? but the request contains [\d,]+\s+tokens?\.?$/iu.test(normalized)
    || /^your request exceeded model token limit:\s*[\d,]+\s*\(requested:\s*[\d,]+\)\.?$/iu.test(normalized)
    || /^this model's maximum context length is [\d,]+\s+tokens?\. however, (?:your messages resulted in|you requested) [\d,]+\s+tokens?(?:\. please reduce the length of the messages(?:, or completion)?\.)?$/iu.test(normalized)
}

function structuredOverflowLimit(
  records: readonly Record<string, unknown>[],
  messages: readonly string[],
): ParsedOverflowLimit | undefined {
  const inputMaximum = tokenField(records, INPUT_MAXIMUM_FIELDS)
  const totalMaximum = inputMaximum.present
    ? { present: false as const }
    : tokenField(records, TOTAL_MAXIMUM_FIELDS)
  const maximum = inputMaximum.present ? inputMaximum : totalMaximum
  const limitKind = inputMaximum.present ? 'input' as const : 'total' as const
  if (!maximum.present || !maximum.value) return undefined

  const requestedFields = limitKind === 'input'
    ? [...INPUT_REQUESTED_FIELDS, ...TOTAL_REQUESTED_FIELDS]
    : [...TOTAL_REQUESTED_FIELDS, ...INPUT_REQUESTED_FIELDS]
  const requested = tokenField(records, requestedFields)
  if (requested.present) {
    return requested.value
      ? parsedLimit(limitKind, maximum.value, requested.value)
      : undefined
  }

  for (const message of messages) {
    const parsed = parseAnthropicOverflowMessage(message)
      ?? parseCodeConfirmedOverflowMessage(message)
    if (!parsed) {
      if (hasExplicitOverflowTokenSentence(message)) return undefined
      continue
    }
    if (parsed.maximumTokens !== maximum.value || parsed.limitKind !== limitKind) return undefined
    return parsed
  }
  return parsedLimit(limitKind, maximum.value)
}

function messageCandidates(
  error: unknown,
  record: Record<string, unknown> | undefined,
  nested: Record<string, unknown> | undefined,
  inner: Record<string, unknown> | undefined,
): string[] {
  return [
    error instanceof Error ? error.message : undefined,
    typeof error === 'string' ? error : undefined,
    typeof record?.apiMessage === 'string' ? record.apiMessage : undefined,
    typeof record?.message === 'string' ? record.message : undefined,
    typeof record?.errorMessage === 'string' ? record.errorMessage : undefined,
    typeof nested?.message === 'string' ? nested.message : undefined,
    typeof nested?.errorMessage === 'string' ? nested.errorMessage : undefined,
    typeof inner?.message === 'string' ? inner.message : undefined,
    typeof inner?.errorMessage === 'string' ? inner.errorMessage : undefined,
  ].filter((value): value is string => Boolean(value?.trim()))
}

function matchesAdapterOverflowMessage(
  adapter: ProviderContextWindowErrorAdapter,
  message: string,
): boolean {
  const normalized = message.trim()
  switch (adapter) {
    case 'openai-codex':
      return /^your input exceeds the context window of this model\.?$/iu.test(normalized)
    case 'anthropic-messages':
      return Boolean(parseAnthropicOverflowMessage(normalized))
    case 'google-openai-compatible':
    case 'google-generate-content':
      return Boolean(parseGoogleOverflowMessage(normalized))
    case 'openai-compatible':
    case 'xai-responses':
      return false
  }
}

function explicitOverflowCode(
  record: Record<string, unknown> | undefined,
  nested: Record<string, unknown> | undefined,
  inner: Record<string, unknown> | undefined,
): boolean {
  const recordDetails = isRecord(record?.details) ? record.details : undefined
  const nestedDetails = isRecord(nested?.details) ? nested.details : undefined
  const innerDetails = isRecord(inner?.details) ? inner.details : undefined
  const codes = [
    normalizedCode(record?.code),
    normalizedCode(record?.type),
    normalizedCode(record?.errorCode),
    normalizedCode(recordDetails?.error_code),
    normalizedCode(nested?.code),
    normalizedCode(nested?.type),
    normalizedCode(nestedDetails?.error_code),
    normalizedCode(inner?.code),
    normalizedCode(inner?.type),
    normalizedCode(innerDetails?.error_code),
  ]
  return codes.some((code) => code && EXPLICIT_CONTEXT_WINDOW_ERROR_CODES.has(code))
}

function statusAllowsContextOverflow(record: Record<string, unknown> | undefined): boolean {
  const status = record?.status ?? record?.statusCode
  return typeof status !== 'number' || [400, 413, 422].includes(status)
}

export function isProviderContextWindowExceeded(
  error: unknown,
  adapter?: ProviderContextWindowErrorAdapter,
): boolean {
  const { record, nested, inner } = unwrapErrorRecords(error)
  if (!statusAllowsContextOverflow(record)) return false
  if (explicitOverflowCode(record, nested, inner)) return true
  if (!adapter) return false
  return messageCandidates(error, record, nested, inner)
    .some((message) => matchesAdapterOverflowMessage(adapter, message))
}

/**
 * Extracts only a bounded maximum from an already confirmed overflow shape.
 * It never forwards the raw error, Provider message, or arbitrary fields.
 */
export function extractProviderContextWindowOverflowEvidence(
  error: unknown,
  adapter: ProviderContextWindowErrorAdapter,
): ProviderContextWindowOverflowEvidence | undefined {
  const { record, nested, inner } = unwrapErrorRecords(error)
  if (!statusAllowsContextOverflow(record)) return undefined

  const messages = messageCandidates(error, record, nested, inner)
  const codeConfirmed = explicitOverflowCode(record, nested, inner)
  const strictMessageLimit = messages
    .map((message) => (
      adapter === 'anthropic-messages'
        ? parseAnthropicOverflowMessage(message)
        : (adapter === 'google-openai-compatible' || adapter === 'google-generate-content')
          ? parseGoogleOverflowMessage(message)
          : undefined
    ))
    .find((value): value is ParsedOverflowLimit => Boolean(value))
  const strictMessageConfirmed = messages
    .some((message) => matchesAdapterOverflowMessage(adapter, message))
  if (!codeConfirmed && !strictMessageConfirmed) return undefined

  const structured = structuredOverflowLimit(evidenceRecords(record, nested, inner), messages)
  const parsed = structured
    ?? strictMessageLimit
    ?? (codeConfirmed
      ? messages
          .map(parseCodeConfirmedOverflowMessage)
          .find((value): value is ParsedOverflowLimit => Boolean(value))
      : undefined)
  if (!parsed) return undefined
  return {
    schemaVersion: 1,
    adapter,
    evidenceKind: structured ? 'structured_field' : 'strict_message',
    ...parsed,
  }
}

export const FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE = [
  'The Provider rejected the current request because its input exceeds the model context window.',
  'Reduce or compact the active context, or start a new conversation, before retrying.',
].join(' ')
