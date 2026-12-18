// SPDX-License-Identifier: MPL-2.0
/** Shared fail-closed validation for Main takeover of an incomplete assistant row. */

export type AssistantPartialTakeoverOwnerKey =
  | 'assistantMessageId'
  | 'requestId'
  | 'userMessageId'

type AssistantPartialTakeoverRouteField =
  | 'backendType'
  | 'modelId'
  | 'modelLabel'
  | 'providerLabel'
  | 'agentName'

export interface AssistantPartialTakeoverProjection {
  readonly content: string
  readonly thinking: string | null
  readonly backendType: string | null
  readonly modelId: string | null
  readonly modelLabel: string | null
  readonly providerLabel: string | null
  readonly agentName: string | null
  readonly segments: string | null
  readonly toolCalls: string | null
  readonly attachments: string | null
  readonly metadata: string | null
}

export interface AssistantPartialTakeoverValidationOptions {
  readonly ownerKeys: readonly AssistantPartialTakeoverOwnerKey[]
  readonly existingOwnerContainers: readonly string[]
  readonly candidateOwnerContainer: string
  readonly ownerMode: 'permissive_raw' | 'strict_trimmed'
  readonly attachmentsMode: 'serialized_empty_array' | 'json_empty_array'
  readonly diverged: () => never
}

const ROUTE_FIELDS = [
  'backendType',
  'modelId',
  'modelLabel',
  'providerLabel',
  'agentName',
] as const satisfies readonly AssistantPartialTakeoverRouteField[]

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseStoredJson(raw: string | null, diverged: () => never): unknown {
  if (raw === null) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return diverged()
  }
}

function parseStoredArray(raw: string | null, diverged: () => never): unknown[] {
  if (raw === null) return []
  const parsed = parseStoredJson(raw, diverged)
  return Array.isArray(parsed) ? parsed : diverged()
}

function parseStoredRecord(
  raw: string | null,
  diverged: () => never,
  allowEmptyString: boolean,
): Record<string, unknown> {
  if (raw === null || (allowEmptyString && raw === '')) return {}
  const parsed = parseStoredJson(raw, diverged)
  return isJsonRecord(parsed) ? parsed : diverged()
}

function isSemanticSubprojection(existing: unknown, candidate: unknown): boolean {
  if (Object.is(existing, candidate)) return true
  if (Array.isArray(existing)) {
    return Array.isArray(candidate)
      && existing.length <= candidate.length
      && existing.every((value, index) => isSemanticSubprojection(value, candidate[index]))
  }
  if (isJsonRecord(existing)) {
    return isJsonRecord(candidate)
      && Object.keys(existing).every((key) => (
        Object.prototype.hasOwnProperty.call(candidate, key)
        && isSemanticSubprojection(existing[key], candidate[key])
      ))
  }
  return false
}

function segmentsAreConsistentPrefix(
  existingRaw: string | null,
  candidateRaw: string | null,
  diverged: () => never,
): boolean {
  const existing = parseStoredArray(existingRaw, diverged)
  const candidate = parseStoredArray(candidateRaw, diverged)
  if (existing.length > candidate.length) return false
  return existing.every((segment, index) => {
    const next = candidate[index]
    if (!isJsonRecord(segment) || !isJsonRecord(next) || segment.type !== next.type) {
      return false
    }
    if (segment.type === 'text') {
      return typeof segment.content === 'string'
        && typeof next.content === 'string'
        && next.content.startsWith(segment.content)
    }
    if (segment.type === 'tool') {
      return typeof segment.toolCallId === 'string'
        && segment.toolCallId === next.toolCallId
        && (
          segment.providerToolCallRef === undefined
          || isSemanticSubprojection(segment.providerToolCallRef, next.providerToolCallRef)
        )
    }
    return false
  })
}

function toolStatusCanAdvance(existing: unknown, candidate: unknown): boolean {
  if (existing === 'pending') {
    return candidate === 'pending'
      || candidate === 'running'
      || candidate === 'completed'
      || candidate === 'failed'
  }
  if (existing === 'running') {
    return candidate === 'running' || candidate === 'completed' || candidate === 'failed'
  }
  return (existing === 'completed' || existing === 'failed') && candidate === existing
}

function optionalStringPrefix(existing: unknown, candidate: unknown, exact: boolean): boolean {
  if (existing === undefined) return true
  if (typeof existing !== 'string' || typeof candidate !== 'string') return false
  return exact ? candidate === existing : candidate.startsWith(existing)
}

function toolCallIsConsistentSubprojection(existing: unknown, candidate: unknown): boolean {
  if (!isJsonRecord(existing) || !isJsonRecord(candidate)) return false
  if (
    typeof existing.id !== 'string'
    || existing.id !== candidate.id
    || typeof existing.name !== 'string'
    || existing.name !== candidate.name
    || !toolStatusCanAdvance(existing.status, candidate.status)
    || !isSemanticSubprojection(existing.arguments, candidate.arguments)
  ) return false
  const existingTerminal = existing.status === 'completed' || existing.status === 'failed'
  if (
    !optionalStringPrefix(existing.argumentsJson, candidate.argumentsJson, existingTerminal)
    || !optionalStringPrefix(existing.result, candidate.result, existingTerminal)
  ) return false
  for (const key of ['providerToolCallRef', 'executionProvenance'] as const) {
    if (
      existing[key] !== undefined
      && !isSemanticSubprojection(existing[key], candidate[key])
    ) return false
  }
  return existing.providerName === undefined || existing.providerName === candidate.providerName
}

function toolCallsAreConsistentSubprojection(
  existingRaw: string | null,
  candidateRaw: string | null,
  diverged: () => never,
): boolean {
  const existing = parseStoredArray(existingRaw, diverged)
  const candidate = parseStoredArray(candidateRaw, diverged)
  return existing.length <= candidate.length
    && existing.every((toolCall, index) => (
      toolCallIsConsistentSubprojection(toolCall, candidate[index])
    ))
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function readOwner(
  record: Record<string, unknown>,
  key: AssistantPartialTakeoverOwnerKey,
  mode: AssistantPartialTakeoverValidationOptions['ownerMode'],
  diverged: () => never,
): string | undefined {
  if (mode === 'permissive_raw') return nonEmptyString(record[key])
  if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : diverged()
}

function ownerContainer(
  metadata: Record<string, unknown>,
  key: string,
  mode: AssistantPartialTakeoverValidationOptions['ownerMode'],
  diverged: () => never,
): Record<string, unknown> | undefined {
  const value = metadata[key]
  if (value === undefined) return undefined
  if (isJsonRecord(value)) return value
  return mode === 'strict_trimmed' ? diverged() : undefined
}

function assertOwnerBindingsMatch(
  existingRaw: string | null,
  candidateRaw: string | null,
  options: AssistantPartialTakeoverValidationOptions,
): void {
  const allowEmptyString = options.ownerMode === 'permissive_raw'
  const existing = parseStoredRecord(existingRaw, options.diverged, allowEmptyString)
  const candidate = parseStoredRecord(candidateRaw, options.diverged, allowEmptyString)
  const candidateContainer = ownerContainer(
    candidate,
    options.candidateOwnerContainer,
    options.ownerMode,
    options.diverged,
  )
  for (const key of options.ownerKeys) {
    const expected = candidateContainer
      ? readOwner(candidateContainer, key, options.ownerMode, options.diverged)
      : undefined
    const values = [readOwner(existing, key, options.ownerMode, options.diverged)]
    for (const containerKey of options.existingOwnerContainers) {
      const container = ownerContainer(existing, containerKey, options.ownerMode, options.diverged)
      values.push(container ? readOwner(container, key, options.ownerMode, options.diverged) : undefined)
    }
    if (values.some((value) => value !== undefined && value !== expected)) {
      options.diverged()
    }
  }
}

function attachmentsAreEmpty(
  raw: string | null,
  options: AssistantPartialTakeoverValidationOptions,
): boolean {
  if (options.attachmentsMode === 'serialized_empty_array') {
    return raw === null || raw === '[]'
  }
  return parseStoredArray(raw, options.diverged).length === 0
}

export function assertAssistantPartialTakeoverIsMonotonic(
  existing: AssistantPartialTakeoverProjection,
  candidate: AssistantPartialTakeoverProjection,
  options: AssistantPartialTakeoverValidationOptions,
): void {
  if (
    !candidate.content.startsWith(existing.content)
    || !(candidate.thinking ?? '').startsWith(existing.thinking ?? '')
  ) options.diverged()

  for (const field of ROUTE_FIELDS) {
    const existingValue = nonEmptyString(existing[field])
    if (existingValue && existingValue !== candidate[field]) options.diverged()
  }
  assertOwnerBindingsMatch(existing.metadata, candidate.metadata, options)
  if (
    !attachmentsAreEmpty(existing.attachments, options)
    || !segmentsAreConsistentPrefix(existing.segments, candidate.segments, options.diverged)
    || !toolCallsAreConsistentSubprojection(
      existing.toolCalls,
      candidate.toolCalls,
      options.diverged,
    )
  ) options.diverged()
}
